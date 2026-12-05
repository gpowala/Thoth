import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
    composeScriptFile,
    normalizeKeyword,
    sectionBeginMarker,
    sectionEndMarker,
    findMarkers,
    formatMarker,
    parseMarker,
    readHeader,
    splitScriptFile
} from '../src/thoth/markers';
import { RepositoryScanner, ensureThotLayout, walk, TreeNode } from '../src/thoth/repository-scanner';
import {
    WorkspaceError,
    createScript,
    deleteItem,
    moveItem,
    resolveTestTarget,
    resolveWorkspacePath,
    updateScript,
    writeTestFiles
} from '../src/thoth/workspace-service';
import { generatePlaywrightProject } from '../src/recording/playwright-codegen';
import { mergeTimeline, placeInsert, StepInsert } from '../src/recording/step-inserts';
import { createPlan, parsePlan, serializePlan } from '../src/thoth/plan';
import { applyStructure, describeStructure, parseTestScript, serializeTestScript } from '../src/thoth/test-script';
import { RecordingService } from '../src/recording/recording-service';
import { KeypressEvent } from '../src/recording/events/keypress-event';
import { HttpContext } from '../src/utils/http-context';
import { Debouncer } from '../src/utils/debouncer';
import { TestFileSaver } from '../src/thoth/test-file-saver';
import { LiveCode } from '../src/recording/live-code';

const tempDirs: string[] = [];
const tempRepo = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-test-'));
    tempDirs.push(dir);
    return dir;
};
after(() => tempDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

const find = (root: TreeNode, p: string): TreeNode | undefined => {
    let hit: TreeNode | undefined;
    walk(root, n => { if (n.path === p) hit = n; });
    return hit;
};

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

test('markers round-trip quoted values and positional args', () => {
    const line = formatMarker('snippet', { id: 'abc-1', label: 'Log in as "admin"' }, ['begin']);
    assert.equal(line, '# thoth:snippet begin id=abc-1 label="Log in as \\"admin\\""');
    assert.deepEqual(parseMarker(line), { kind: 'snippet', args: ['begin'], attrs: { id: 'abc-1', label: 'Log in as "admin"' } });
});

test('parseMarker ignores ordinary comments and tolerates indentation', () => {
    assert.equal(parseMarker('# just a comment'), null);
    assert.equal(parseMarker('x = 1  # thoth:test id=1'), null);
    assert.deepEqual(parseMarker('    #thoth:step n=3 type=click')?.attrs, { n: '3', type: 'click' });
});

test('readHeader finds the header only in the leading comment block', () => {
    assert.equal(readHeader('#!/usr/bin/env python\n# thoth:test id=t1 name="A"\nimport os')?.attrs['id'], 't1');
    assert.equal(readHeader('import os\n# thoth:test id=t1'), null);
    assert.equal(readHeader('# thoth:script id=s1 name=x', ['test']), null);
});

test('script files split into header and body', () => {
    const content = composeScriptFile({ id: 's1', name: 'Login', description: 'Signs in' }, 'def run(page):\n    pass');
    const { header, body } = splitScriptFile(content);
    assert.equal(header?.attrs['name'], 'Login');
    assert.equal(header?.attrs['description'], 'Signs in');
    assert.equal(body, 'def run(page):\n    pass\n');
});

// ---------------------------------------------------------------------------
// Layout + scanner
// ---------------------------------------------------------------------------

test('ensureThotLayout migrates an existing thot folder without losing manifest keys', () => {
    const repo = tempRepo();
    fs.mkdirSync(path.join(repo, 'thot', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'thot', 'tests.thot'), '{"scriptsDir": "scripts", "testsDir": "tests", "environmentsDir": "environments", "custom": 1}');
    fs.writeFileSync(path.join(repo, 'thot', 'tests', 'keep.py'), 'print(1)');

    const layout = ensureThotLayout(repo);
    const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'thot', 'tests.thot'), 'utf8'));
    assert.equal(manifest.custom, 1);
    assert.equal(manifest.plansDir, 'plans');
    assert.equal(manifest.libDir, 'lib');
    for (const dir of ['scripts', 'plans', 'environments', 'lib']) {
        assert.ok(fs.existsSync(path.join(repo, 'thot', dir)), dir);
    }
    assert.ok(fs.existsSync(path.join(repo, 'thot', 'requirements.txt')));
    assert.equal(fs.readFileSync(path.join(repo, 'thot', 'tests', 'keep.py'), 'utf8'), 'print(1)');
    assert.equal(layout.rootNames.tests, 'tests');
});

test('scanner detects tests and scripts by header and links script usage', () => {
    const repo = tempRepo();
    const layout = ensureThotLayout(repo);
    const scriptPath = createScript(layout, { folder: 'common', name: 'Log in', body: 'page.goto("x")' });
    assert.equal(scriptPath, 'scripts/common/log_in.py');

    fs.mkdirSync(path.join(layout.dirs.tests, 'smoke', 'checkout', 'baselines'), { recursive: true });
    fs.writeFileSync(path.join(layout.dirs.tests, 'smoke', 'checkout', 'baselines', 'step_001_click.png'), '');
    fs.writeFileSync(
        path.join(layout.dirs.tests, 'smoke', 'checkout.py'),
        [
            '# thoth:test id=t-1 name="Checkout"',
            'def checkout(page):',
            '    # thoth:step n=1 type=navigation',
            '    page.goto("x")',
            `    # thoth:script ref=${scriptPath} id=i1`,
            '    # thoth:snippet begin id=i2',
            '    pass',
            '    # thoth:snippet end id=i2',
            ''
        ].join('\n')
    );
    fs.writeFileSync(path.join(layout.dirs.tests, 'smoke', 'helpers.py'), 'x = 1');

    const tree = new RepositoryScanner(repo).scan();
    const testNode = find(tree.tests, 'tests/smoke/checkout.py');
    assert.equal(testNode?.type, 'test');
    assert.equal(testNode?.title, 'Checkout');
    assert.deepEqual(testNode?.steps, ['navigation']);
    assert.deepEqual(testNode?.scriptRefs, [scriptPath]);
    assert.equal(testNode?.snippets, 1);
    assert.equal(testNode?.baselines, 1);
    // The test's asset folder is not listed as a separate folder.
    assert.equal(find(tree.tests, 'tests/smoke/checkout'), undefined);
    assert.equal(find(tree.tests, 'tests/smoke/helpers.py')?.type, 'file');

    const scriptNode = find(tree.scripts, scriptPath);
    assert.equal(scriptNode?.type, 'script');
    assert.equal(scriptNode?.title, 'Log in');
    assert.deepEqual(scriptNode?.usedBy, ['tests/smoke/checkout.py']);
});

// ---------------------------------------------------------------------------
// Workspace file operations
// ---------------------------------------------------------------------------

test('workspace paths cannot escape their root', () => {
    const layout = ensureThotLayout(tempRepo());
    assert.throws(() => resolveWorkspacePath(layout, 'scripts/../tests.thot'), WorkspaceError);
    assert.throws(() => resolveWorkspacePath(layout, 'C:\\Windows\\x.py'), WorkspaceError);
    assert.throws(() => resolveWorkspacePath(layout, 'lib/thoth_visual.py'), WorkspaceError);
    assert.throws(() => resolveWorkspacePath(layout, 'tests/a.py', ['scripts']), WorkspaceError);
    assert.equal(resolveWorkspacePath(layout, 'scripts\\a\\b.py').rel, 'scripts/a/b.py');
});

test('updating a script keeps its id; moving and deleting a test carries its baselines', () => {
    const layout = ensureThotLayout(tempRepo());
    const rel = createScript(layout, { name: 'Setup' });
    const id = readHeader(fs.readFileSync(path.join(layout.thotDir, rel), 'utf8'))?.attrs['id'];
    updateScript(layout, rel, { name: 'Setup v2', body: 'print(2)' });
    const updated = fs.readFileSync(path.join(layout.thotDir, rel), 'utf8');
    assert.equal(readHeader(updated)?.attrs['id'], id);
    assert.match(updated, /name="Setup v2"\nprint\(2\)\n$/);

    const target = resolveTestTarget(layout, 'guid-1', 'My test', 'flows');
    writeTestFiles(target, '# thoth:test id=guid-1 name="My test"\n', [{ relPath: `${target.stem}/baselines/a.png`, base64: '' }]);
    const moved = moveItem(layout, target.rel, 'tests/other/renamed.py');
    assert.ok(fs.existsSync(path.join(layout.dirs.tests, 'other', 'renamed', 'baselines', 'a.png')));
    deleteItem(layout, moved);
    assert.ok(!fs.existsSync(path.join(layout.dirs.tests, 'other', 'renamed')));
});

test('resolveTestTarget reuses the location of the same test id and avoids clobbering others', () => {
    const layout = ensureThotLayout(tempRepo());
    const first = resolveTestTarget(layout, 'guid-a', 'Login', 'auth');
    assert.equal(first.rel, 'tests/auth/login.py');
    writeTestFiles(first, '# thoth:test id=guid-a name=Login\n', []);

    assert.equal(resolveTestTarget(layout, 'guid-a', 'Login renamed', 'elsewhere').rel, 'tests/auth/login.py');
    assert.equal(resolveTestTarget(layout, 'guid-b', 'Login', 'auth').rel, 'tests/auth/login_2.py');
});

// ---------------------------------------------------------------------------
// Inserts + codegen
// ---------------------------------------------------------------------------

const events = [
    { id: 'e1', timestamp: '2026-01-01T00:00:00Z', type: 'navigation', data: JSON.stringify({ url: 'https://x.test', navType: 'initial' }) },
    { id: 'e2', timestamp: '2026-01-01T00:00:01Z', type: 'click', data: JSON.stringify({ x: 1, y: 2, selectors: { id: 'user' } }) },
    { id: 'e3', timestamp: '2026-01-01T00:00:02Z', type: 'keypress', data: JSON.stringify({ keys: 'bob' }) }
];

test('placeInsert positions inserts directly before/after the target step', () => {
    const inserts: StepInsert[] = [];
    const add = (req: any) => { const i = placeInsert(inserts, { kind: 'snippet', code: '', ...req }); inserts.push(i); return i; };

    const a = add({ anchorEventId: 'e2', side: 'before', label: 'a' });
    const b = add({ anchorEventId: 'e2', side: 'before', label: 'b' });           // closer to e2 than a
    add({ relativeToInsertId: a.id, side: 'before', label: 'c' });                // before a
    add({ relativeToInsertId: a.id, side: 'after', label: 'd' });                 // between a and b
    add({ anchorEventId: 'e1', side: 'after', label: 'e' });
    add({ anchorEventId: 'e1', side: 'after', label: 'f' });                      // directly after e1, before e

    const order = mergeTimeline(events, inserts).map(t => (t.kind === 'event' ? t.event.id : t.insert.label));
    assert.deepEqual(order, ['e1', 'f', 'e', 'c', 'a', 'd', 'b', 'e2', 'e3']);
    assert.ok(b);
});

test('codegen emits the test header, step markers, script refs and snippets in timeline order', () => {
    const inserts: StepInsert[] = [];
    inserts.push(placeInsert(inserts, { kind: 'script', anchorEventId: 'e1', side: 'after', scriptPath: 'scripts/common/log_in.py' }));
    inserts.push(placeInsert(inserts, { kind: 'snippet', anchorEventId: 'e1', side: 'before', label: 'Setup', code: 'x = 1\nif x:\n    print(x)' }));

    const { script } = generatePlaywrightProject(events as any, { testName: 'Sign in', testId: 'guid-9', inserts, assetDir: 'sign_in/baselines' });
    const lines = script.split('\n');

    assert.equal(readHeader(script)?.attrs['id'], 'guid-9');
    assert.equal(readHeader(script)?.attrs['name'], 'Sign in');

    const kinds = findMarkers(script).map(m => `${m.kind}${m.args[0] ? ':' + m.args[0] : ''}${m.attrs['type'] ? ':' + m.attrs['type'] : ''}`);
    assert.deepEqual(kinds, ['test', 'snippet:begin', 'snippet:end', 'step:navigation', 'script', 'step:fill']);

    const snippetStart = lines.findIndex(l => l.includes('thoth:snippet begin'));
    assert.deepEqual(lines.slice(snippetStart + 1, snippetStart + 4), ['    x = 1', '    if x:', '        print(x)']);
    assert.ok(script.includes('run_script(page, os.path.join(THOT_DIR or BASE_DIR, "scripts/common/log_in.py"))'));
    assert.ok(script.includes('# thoth:step n=2 type=fill span=2'));
});

test('an insert between a click and its typing keeps them as separate steps', () => {
    const inserts = [placeInsert([], { kind: 'snippet', anchorEventId: 'e2', side: 'after', code: 'pass' })];
    const { script } = generatePlaywrightProject(events as any, { inserts });
    assert.ok(script.includes('page.locator("#user").click()'));
    assert.ok(script.includes('page.keyboard.type("bob")'));
    assert.ok(!script.includes('.fill('));
});

// ---------------------------------------------------------------------------
// Phase 3: sections, plans, script round-trip
// ---------------------------------------------------------------------------

test('section markers round-trip keyword, title and plan step', () => {
    const begin = sectionBeginMarker({ id: 'sec1', keyword: 'Given', title: 'I am "signed in"', planStep: 'p2' });
    assert.equal(begin, '# thoth:section id=sec1 keyword=Given title="I am \\"signed in\\"" plan-step=p2');
    assert.deepEqual(parseMarker(begin)?.attrs, { id: 'sec1', keyword: 'Given', title: 'I am "signed in"', 'plan-step': 'p2' });
    assert.deepEqual(parseMarker(sectionEndMarker('sec1')), { kind: 'end-section', args: [], attrs: { id: 'sec1' } });
    assert.equal(normalizeKeyword('then'), 'Then');
    assert.equal(normalizeKeyword('*', 'And'), 'And');
});

const PLAN_TEXT = [
    '# thoth:plan id=plan-1',
    'Feature: Checkout',
    '  Returning customers pay with a saved card.',
    '',
    '  Scenario: Saved card   # id=s1',
    '    Given I am signed in       # id=p1',
    '    When I add product # 42',
    '    * I pay                    # id=p7',
    '    Then I see "Thank you"     # id=p3',
    ''
].join('\n');

test('plan parser reads features, scenarios, ids and assigns missing ids', () => {
    const plan = parsePlan(PLAN_TEXT);
    assert.equal(plan.id, 'plan-1');
    assert.equal(plan.feature, 'Checkout');
    assert.equal(plan.description, 'Returning customers pay with a saved card.');
    assert.equal(plan.scenarios[0].id, 's1');
    assert.deepEqual(plan.scenarios[0].steps.map(s => [s.id, s.keyword, s.text]), [
        ['p1', 'Given', 'I am signed in'],
        ['p8', 'When', 'I add product # 42'],
        ['p7', 'And', 'I pay'],
        ['p3', 'Then', 'I see "Thank you"']
    ]);
});

test('plan serializer output parses back to the same plan', () => {
    const plan = parsePlan(PLAN_TEXT);
    const text = serializePlan(plan);
    assert.match(text, /^# thoth:plan id=plan-1\nFeature: Checkout\n/);
    assert.match(text, /    Given I am signed in\s+# id=p1\n/);
    assert.deepEqual(parsePlan(text), plan);

    const created = parsePlan(serializePlan(createPlan('Login')));
    assert.equal(created.feature, 'Login');
    assert.deepEqual(created.scenarios[0].steps.map(s => s.id), ['p1', 'p2', 'p3']);
});

const SCRIPT_WITH_SECTIONS = [
    '# thoth:test id=t1 name="Checkout" plan=plans/checkout.plan',
    'import os',
    '',
    'def helper(x):',
    '    return x',
    '',
    '',
    'def checkout(page):',
    '    # thoth:section id=a keyword=Given title="Signed in" plan-step=p1',
    '    # thoth:step n=1 type=navigation',
    '    page.goto("https://x.test")',
    '    # hand-written: wait for the banner',
    '    page.wait_for_timeout(100)',
    '    # thoth:script ref=scripts/login.py id=i1',
    '    run_script(page, "scripts/login.py")',
    '    # thoth:end-section id=a',
    '    # thoth:step n=2 type=click',
    '    page.locator("#buy").click()',
    '    # thoth:snippet begin id=s9 label="Wait"',
    '    if True:',
    '',
    '        pass',
    '    # thoth:snippet end id=s9',
    '',
    '',
    'if __name__ == "__main__":',
    '    pass',
    ''
].join('\n');

test('test script parser splits items and sections, and re-serializes byte-for-byte', () => {
    const parsed = parseTestScript(SCRIPT_WITH_SECTIONS);
    assert.equal(parsed.header?.['plan'], 'plans/checkout.plan');
    assert.deepEqual(parsed.items.map(i => i.kind), ['step', 'script', 'step', 'snippet']);
    assert.deepEqual(parsed.sections, [{ id: 'a', keyword: 'Given', title: 'Signed in', planStep: 'p1', from: 0, to: 1 }]);
    assert.equal(serializeTestScript(parsed), SCRIPT_WITH_SECTIONS);

    const structure = describeStructure(parsed);
    assert.deepEqual(structure.items[0].code, ['page.goto("https://x.test")', '# hand-written: wait for the banner', 'page.wait_for_timeout(100)']);
    assert.deepEqual(structure.items[3].code, ['if True:', '', '    pass']);
    assert.deepEqual(structure.sections[0], { id: 'a', keyword: 'Given', title: 'Signed in', planStepId: 'p1', fromKey: 'i0', toKey: 'i1' });
});

test('applying an edited structure moves section markers and keeps hand-written code', () => {
    const parsed = parseTestScript(SCRIPT_WITH_SECTIONS);
    const edited = serializeTestScript(applyStructure(parsed, {
        plan: null,
        sections: [
            { id: 'a', keyword: 'when', title: 'Buy', fromKey: 'i1', toKey: 'i2' },
            { id: 'b', keyword: 'Then', title: 'Overlaps a', fromKey: 'i2', toKey: 'i3' },
            { id: 'c', keyword: 'Then', title: 'Done', planStepId: 'p3', fromKey: 'i3', toKey: 'i3' }
        ]
    }));
    assert.ok(!edited.includes('plan=plans/checkout.plan'));
    assert.ok(edited.includes('    # hand-written: wait for the banner'));
    const reparsed = parseTestScript(edited);
    assert.deepEqual(reparsed.sections.map(s => [s.id, s.keyword, s.from, s.to, s.planStep]), [
        ['a', 'When', 1, 2, undefined],
        ['c', 'Then', 3, 3, 'p3']
    ]);
    assert.equal(serializeTestScript(reparsed), edited);
});

test('codegen wraps sections around recorded steps and their inserts and writes the plan binding', () => {
    const inserts = [placeInsert([], { kind: 'script', anchorEventId: 'e1', side: 'after', scriptPath: 'scripts/login.py' })];
    const { script } = generatePlaywrightProject(events as any, {
        testId: 'g1',
        planPath: 'plans/checkout.plan',
        inserts,
        sections: [
            { id: 'sa', keyword: 'Given', title: 'Signed in', planStepId: 'p1', fromKey: 'e1', toKey: 'e1' },
            { id: 'sb', keyword: 'When', title: 'Type the user', fromKey: 'e3', toKey: 'e3' }
        ]
    });
    assert.equal(readHeader(script)?.attrs['plan'], 'plans/checkout.plan');
    const parsed = parseTestScript(script);
    assert.deepEqual(parsed.items.map(i => i.kind), ['step', 'script', 'step']);
    // e3 (typing) was merged into e2's fill step, so section "sb" wraps that step.
    assert.deepEqual(parsed.sections.map(s => [s.id, s.from, s.to, s.planStep]), [['sa', 0, 1, 'p1'], ['sb', 2, 2, undefined]]);
});

test('generated steps follow capture time, not arrival order, so sections match the UI order', () => {
    process.env.THOTH_DATA_DIR = tempRepo();
    const service = new RecordingService(new HttpContext('http', 'localhost', 0));
    const session = service.createSession();
    const late = new KeypressEvent(new Date('2026-01-01T00:00:05Z'), 'late');
    const early = new KeypressEvent(new Date('2026-01-01T00:00:01Z'), 'early');
    session.recordedEvents.push(late, early);
    service.setStructure(session.id, [{ id: 'sx', keyword: 'Given', title: 'First', fromKey: early.id, toKey: early.id }], null);
    const { script } = service.generateProject(session.id, { testName: 'Order' });
    assert.ok(script.indexOf('"early"') < script.indexOf('"late"'));
    const parsed = parseTestScript(script);
    assert.deepEqual(parsed.sections.map(s => [s.id, s.from, s.to]), [['sx', 0, 0]]);
    delete process.env.THOTH_DATA_DIR;
});

// ---------------------------------------------------------------------------
// Phase 4: live code, debounced auto-save, conflict detection
// ---------------------------------------------------------------------------

test('debouncer runs once after a burst and honours max wait during a steady stream', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let runs = 0;
    const d = new Debouncer(() => runs++, 100, 250);
    d.trigger(); t.mock.timers.tick(50);
    d.trigger(); t.mock.timers.tick(50);
    d.trigger(); t.mock.timers.tick(99);
    assert.equal(runs, 0);
    t.mock.timers.tick(1);
    assert.equal(runs, 1);
    // a trigger every 80ms would postpone forever without maxWait
    for (let i = 0; i < 4; i++) { d.trigger(); t.mock.timers.tick(80); }
    assert.equal(runs, 2);
    d.trigger();
    d.flush();
    assert.equal(runs, 3);
    assert.equal(d.pending, false);
});

test('test file saver writes repeatedly but refuses to clobber external edits unless forced', () => {
    const layout = ensureThotLayout(tempRepo());
    const target = resolveTestTarget(layout, 'g-1', 'Live', 'smoke');
    const saver = new TestFileSaver();
    const files = (script: string, assets: { relPath: string; base64: string }[] = []) => ({ script, helper: '# thoth:lib name=thoth_visual version=1\n', helperVersion: 1, assets });

    assert.equal(saver.save(layout, target, files('v1\n', [{ relPath: 'live/baselines/a.png', base64: 'AAAA' }])).status, 'saved');
    const baseline = path.join(target.dir, 'live', 'baselines', 'a.png');
    const firstMtime = fs.statSync(baseline).mtimeMs;
    assert.equal(saver.save(layout, target, files('v2\n', [{ relPath: 'live/baselines/a.png', base64: 'AAAA' }])).status, 'saved');
    assert.equal(fs.readFileSync(target.abs, 'utf8'), 'v2\n');
    assert.equal(fs.statSync(baseline).mtimeMs, firstMtime, 'unchanged baselines are not rewritten');

    fs.writeFileSync(target.abs, 'edited by hand\n');
    const conflict = saver.save(layout, target, files('v3\n'));
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.path, 'tests/smoke/live.py');
    assert.equal(fs.readFileSync(target.abs, 'utf8'), 'edited by hand\n');
    assert.equal(saver.save(layout, target, files('v3\n'), true).status, 'saved');
    assert.equal(fs.readFileSync(target.abs, 'utf8'), 'v3\n');

    // A fresh saver (e.g. new session) does not overwrite an existing file it did not write.
    assert.equal(new TestFileSaver().save(layout, target, files('other\n')).status, 'conflict');
});

test('live code regenerates on change, emits only real changes and debounces saves', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let model = 'a';
    const saves: boolean[] = [];
    const codes: number[] = [];
    const live = new LiveCode({
        generate: () => `script ${model}`,
        persist: force => { saves.push(force); return { status: 'saved', path: 'tests/x.py' }; },
        previewDelay: 50, saveDelay: 500, saveMaxWait: 2000
    });
    live.on('code', s => codes.push(s.version));
    live.regenerate();
    assert.deepEqual(codes, [1]);

    live.changed(); t.mock.timers.tick(60);           // same model -> no new version
    assert.deepEqual(codes, [1]);
    model = 'b'; live.changed(); t.mock.timers.tick(60);
    model = 'c'; live.changed(); t.mock.timers.tick(60);
    assert.deepEqual(codes, [1, 2, 3]);
    assert.equal(live.saveStatus.status, 'pending');
    assert.deepEqual(saves, []);
    t.mock.timers.tick(500);
    assert.deepEqual(saves, [false]);
    assert.equal(live.saveStatus.status, 'saved');
    assert.equal(live.snapshot().script, 'script c');

    model = 'd'; live.changed();
    live.flush();                                      // e.g. session stopped: save immediately
    assert.deepEqual(saves, [false, false]);
    live.dispose();
});
