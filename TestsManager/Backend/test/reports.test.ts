import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensureThotLayout } from '../src/thoth/repository-scanner';
import { listReports, newReportDir, readReport, reportFolderName, resolveReportFile, reportsRoot } from '../src/python/report-service';

const temp: string[] = [];
after(() => temp.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

function repoWithReports() {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-reports-'));
    temp.push(repo);
    const layout = ensureThotLayout(repo);
    const root = reportsRoot(layout);
    const write = (dir: string, target: string, status: string) => {
        fs.mkdirSync(path.join(root, dir, 'trace'), { recursive: true });
        fs.writeFileSync(path.join(root, dir, 'index.html'), '<html></html>');
        fs.writeFileSync(path.join(root, dir, 'trace', 'index.html'), 'trace viewer');
        fs.writeFileSync(path.join(root, dir, 'thoth-run.json'), JSON.stringify({
            title: 'Thoth', target, status, startedAt: '2026-12-08T10:00:00.000Z', durationMs: 900,
            tests: [{ nodeid: `${target}::test_x`, title: 'X', file: target, status, duration: 0.9, error: null, trace: 'traces/1-x.zip', checks: [] }]
        }));
    };
    write('2026-12-08_10-00-00', 'tests/a.py', 'passed');
    write('2026-12-08_11-00-00', 'tests/b.py', 'failed');
    fs.mkdirSync(path.join(root, '.work', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(root, '.work', 'tmp', 'secret.txt'), 'x');
    return { layout, root };
}

test('report folders are listed newest first and can be filtered by target', () => {
    const { layout } = repoWithReports();
    assert.deepEqual(listReports(layout).map(r => [r.dir, r.status, r.report]), [
        ['2026-12-08_11-00-00', 'failed', true],
        ['2026-12-08_10-00-00', 'passed', true]
    ]);
    assert.deepEqual(listReports(layout, 'tests/a.py').map(r => r.dir), ['2026-12-08_10-00-00']);
    assert.equal(readReport(layout, '../etc'), null);
    assert.equal(readReport(layout, '2026-12-08_11-00-00')!.tests[0].trace, 'traces/1-x.zip');
});

test('report files resolve inside thot/reports only (folders to index.html)', () => {
    const { layout, root } = repoWithReports();
    assert.equal(resolveReportFile(layout, '2026-12-08_10-00-00'), path.join(root, '2026-12-08_10-00-00', 'index.html'));
    assert.equal(resolveReportFile(layout, '2026-12-08_10-00-00/trace/'), path.join(root, '2026-12-08_10-00-00', 'trace', 'index.html'));
    assert.equal(resolveReportFile(layout, '../thot.json'), null);
    assert.equal(resolveReportFile(layout, '2026-12-08_10-00-00/../../tests.thot'), null);
    assert.equal(resolveReportFile(layout, '.work/tmp/secret.txt'), null);
    assert.equal(resolveReportFile(layout, '2026-12-08_10-00-00/missing.js'), null);
});

test('new report folders are named by start time and never reused', () => {
    const { layout, root } = repoWithReports();
    const date = new Date(2026, 11, 8, 10, 0, 0);
    assert.equal(reportFolderName(date), '2026-12-08_10-00-00');
    assert.equal(newReportDir(layout, date), path.join(root, '2026-12-08_10-00-00-2'));
});
