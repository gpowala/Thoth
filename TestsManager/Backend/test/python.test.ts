import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { generatePlaywrightProject } from '../src/recording/playwright-codegen';
import { ensureThotLayout } from '../src/thoth/repository-scanner';
import { libVersion, writeVersionedFile } from '../src/thoth/python-resources';
import { WorkspaceError } from '../src/thoth/workspace-service';
import { Job } from '../src/python/jobs';
import { classifyPytest, collectArtifacts, isSupportedPython, resolveArtifact, resultsDirFor } from '../src/python/python-service';

const tempDirs: string[] = [];
const tempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-py-test-'));
    tempDirs.push(dir);
    return dir;
};
after(() => tempDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

const visualClick = {
    id: 'v1',
    timestamp: '2026-01-01T00:00:01Z',
    type: 'click',
    data: JSON.stringify({ targetKind: 'visual', x: 300, y: 120, dpr: 2, minTrimmedClickViewBase64: 'iVBORw0KGgo=' })
};

test('visual clicks carry the recorded position as a search hint', () => {
    const { script, assets } = generatePlaywrightProject([visualClick] as any, { testName: 'Canvas', assetDir: 'canvas/baselines' });
    assert.ok(script.includes('visual_click(page, os.path.join(BASE_DIR, "canvas/baselines/step_000_click.png"), threshold=VISUAL_MATCH_THRESHOLD, hint={"x": 300, "y": 120, "dpr": 2})'));
    assert.equal(assets.length, 1);
});

test('generated tests are runnable standalone and collectable by pytest', () => {
    const { script, helper, conftest } = generatePlaywrightProject([visualClick] as any, { testName: 'Canvas', assetDir: 'canvas/baselines' });
    assert.ok(script.includes('set_results_dir(os.path.join(BASE_DIR, "thoth-results", "canvas"))'));
    assert.match(script, /\ndef test_canvas\(page\):\n {4}""".*"""\n {4}Canvas\(page\)\n/);
    assert.ok(script.includes('if __name__ == "__main__":'));
    assert.ok(libVersion(helper) >= 3, 'ships the hardened thoth_visual');
    assert.ok(conftest.includes('def page('));

    // Names already starting with test_ are collected as-is (no duplicate entry point).
    const own = generatePlaywrightProject([visualClick] as any, { testName: 'test login', assetDir: 'x/baselines' }).script;
    assert.equal((own.match(/^def test_/gm) ?? []).length, 1);
});

test('versioned lib files are upgraded but never downgraded or overwritten when unversioned', () => {
    const file = path.join(tempDir(), 'thoth_visual.py');
    const v = (n: number) => `# thoth:lib name=thoth_visual version=${n}\nX = ${n}\n`;
    assert.equal(writeVersionedFile(file, v(2)), true);
    assert.equal(writeVersionedFile(file, v(1)), false);
    assert.equal(fs.readFileSync(file, 'utf8'), v(2));
    assert.equal(writeVersionedFile(file, v(3)), true);
    assert.equal(fs.readFileSync(file, 'utf8'), v(3));
    fs.writeFileSync(file, '# my own helper\n');
    assert.equal(writeVersionedFile(file, v(9)), false);
});

test('repository layout includes pytest support files', () => {
    const layout = ensureThotLayout(tempDir());
    for (const name of ['conftest.py', 'pytest.ini', 'requirements.txt', '.gitignore', path.join('lib', 'thoth_visual.py')]) {
        assert.ok(fs.existsSync(path.join(layout.thotDir, name)), name);
    }
    assert.match(fs.readFileSync(path.join(layout.thotDir, 'requirements.txt'), 'utf8'), /opencv-python/);
});

test('python version and pytest exit code classification', () => {
    assert.equal(isSupportedPython('3.9.0'), true);
    assert.equal(isSupportedPython('3.14.7'), true);
    assert.equal(isSupportedPython('3.8.18'), false);
    assert.equal(isSupportedPython(undefined), false);
    assert.deepEqual([0, 1, 2, 5, null].map(classifyPytest), ['passed', 'failed', 'error', 'error', 'error']);
});

test('failure images are only served from thoth-results folders inside tests/', () => {
    const layout = ensureThotLayout(tempDir());
    const testFile = path.join(layout.dirs.tests, 'demo', 'canvas.py');
    const results = resultsDirFor(testFile);
    assert.equal(results, path.join(layout.dirs.tests, 'demo', 'thoth-results', 'canvas'));
    fs.mkdirSync(results, { recursive: true });
    fs.writeFileSync(path.join(results, 'step-diff.png'), 'png');
    fs.mkdirSync(path.join(layout.dirs.tests, 'demo', 'canvas', 'baselines'), { recursive: true });
    fs.writeFileSync(path.join(layout.dirs.tests, 'demo', 'canvas', 'baselines', 'b.png'), 'png');

    assert.deepEqual(collectArtifacts(layout, layout.dirs.tests, 0), ['tests/demo/thoth-results/canvas/step-diff.png']);
    // A single test run collects from its own results folder.
    assert.deepEqual(collectArtifacts(layout, results, 0), ['tests/demo/thoth-results/canvas/step-diff.png']);
    assert.equal(resolveArtifact(layout, 'tests/demo/thoth-results/canvas/step-diff.png'), path.join(results, 'step-diff.png'));
    assert.throws(() => resolveArtifact(layout, 'tests/demo/canvas/baselines/b.png'), WorkspaceError);
    assert.throws(() => resolveArtifact(layout, 'tests/../conftest.py'), WorkspaceError);
});

test('jobs stream output lines (stdout + stderr) and report the exit status', async () => {
    const job = new Job('run', 'demo');
    const streamed: string[] = [];
    job.on('line', line => streamed.push(line));
    const done = new Promise<any>(resolve => job.once('done', resolve));
    job.start(
        process.execPath,
        ['-e', 'process.stdout.write("one\\ntw"); setTimeout(() => { process.stdout.write("o\\n"); console.error("err"); process.exit(1); }, 20)'],
        {},
        code => (code === 0 ? 'passed' : 'failed'),
        () => ({ artifacts: [] })
    );
    const summary = await done;
    assert.equal(summary.status, 'failed');
    assert.equal(summary.exitCode, 1);
    assert.deepEqual(summary.result, { artifacts: [] });
    assert.deepEqual(streamed.slice(1).sort(), ['err', 'one', 'two']);
    assert.deepEqual(job.lines, streamed);
});
