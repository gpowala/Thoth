'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const m = require('../mapping');

test('parses pytest --collect-only -q output', () => {
    const out = 'tests/shop/checkout.py::test_checkout\ntests\\shop\\login.py::test_login[admin]\n\n2 tests collected in 0.03s\n';
    assert.deepEqual(m.parseCollect(out), [
        { nodeid: 'tests/shop/checkout.py::test_checkout', file: 'tests/shop/checkout.py', name: 'test_checkout' },
        { nodeid: 'tests\\shop\\login.py::test_login[admin]', file: 'tests/shop/login.py', name: 'test_login[admin]' }
    ]);
});

test('titles a file\'s only test with the Thoth test name', () => {
    assert.equal(m.headerName('# thoth:test id=t1 name="Checkout flow" plan=plans/a.plan\nimport os'), 'Checkout flow');
    assert.equal(m.headerName('# thoth:test id=t1 name=Login'), 'Login');
    assert.equal(m.headerName('import os'), null);
    const files = m.groupByFile([
        { nodeid: 'a.py::test_a', file: 'a.py', name: 'test_a' },
        { nodeid: 'b.py::test_b1', file: 'b.py', name: 'test_b1' },
        { nodeid: 'b.py::test_b2', file: 'b.py', name: 'test_b2' }
    ], file => `# thoth:test name="${file}"`);
    assert.deepEqual([...files.values()].flat().map(t => t.title), ['a.py', 'test_b1', 'test_b2']);
});

/** Records test.step calls as a tree. */
function recorder() {
    const root = { title: 'root', children: [], status: 'passed' };
    let current = root;
    const step = async (title, body, event) => {
        const node = { title, children: [], status: 'passed', line: event && event.line };
        current.children.push(node);
        const parent = current;
        current = node;
        try {
            return await body();
        } catch (error) {
            node.status = 'failed';
            node.error = error.message;
            throw error;
        } finally {
            current = parent;
        }
    };
    return { root, step };
}

const feed = events => {
    const queue = [...events];
    return async () => queue.shift() || null;
};

test('replays sections, steps and checks as nested steps', async () => {
    const { root, step } = recorder();
    await m.replay(feed([
        { type: 'test' },
        { type: 'start', id: 's1', title: 'Given signed in', line: 6 },
        { type: 'start', id: 'step-1', title: '1. Open page https://x', line: 7 },
        { type: 'end', id: 'step-1', status: 'passed' },
        { type: 'end', id: 's1', status: 'passed' },
        { type: 'start', id: 's2', title: 'When adds to cart', line: 10 },
        { type: 'start', id: 'step-2', title: '2. Visual click · add.png', line: 11 },
        { type: 'check', title: '✓ Visual match · add.png · score 0.970 ≥ 0.80', passed: true },
        { type: 'end', id: 'step-2', status: 'passed' },
        { type: 'end', id: 's2', status: 'passed' },
        { type: 'done', status: 'passed' }
    ]), step);
    const tree = n => ({ t: n.title, s: n.status, c: n.children.map(tree) });
    assert.deepEqual(root.children.map(tree), [
        { t: 'Given signed in', s: 'passed', c: [{ t: '1. Open page https://x', s: 'passed', c: [] }] },
        { t: 'When adds to cart', s: 'passed', c: [{ t: '2. Visual click · add.png', s: 'passed', c: [{ t: '✓ Visual match · add.png · score 0.970 ≥ 0.80', s: 'passed', c: [] }] }] }
    ]);
    assert.equal(root.children[0].line, 6);
});

test('a failed visual check fails its step and section with the Python message', async () => {
    const { root, step } = recorder();
    await assert.rejects(m.replay(feed([
        { type: 'start', id: 's1', title: 'Then the total is shown' },
        { type: 'start', id: 'step-3', title: '3. Visual check · total.png' },
        { type: 'check', title: '✗ Visual check · total.png · score 0.410 < 0.95', passed: false, error: 'region does not match baseline (score 0.410 < 0.950)' },
        { type: 'end', id: 'step-3', status: 'failed', error: 'AssertionError: region does not match baseline' }
    ]), step), /region does not match baseline \(score 0.410/);
    const section = root.children[0];
    assert.equal(section.status, 'failed');
    assert.equal(section.children[0].status, 'failed');
    assert.equal(section.children[0].children[0].status, 'failed');
});

test('a Python exception ends the open step as failed; a missing done event ends the replay', async () => {
    const { root, step } = recorder();
    await assert.rejects(m.replay(feed([
        { type: 'start', id: 'step-1', title: '1. Click #go' },
        { type: 'end', id: 'step-1', status: 'failed', error: 'TimeoutError: locator.click: Timeout 30000ms exceeded.' }
    ]), step), /TimeoutError/);
    assert.equal(root.children[0].status, 'failed');

    const other = recorder();
    await m.replay(feed([{ type: 'start', id: 's1', title: 'Given x' }]), other.step);
    assert.equal(other.root.children.length, 1);
});

test('failed visual checks become Playwright image-mismatch attachments', () => {
    const images = kind => ({ expected: `/r/${kind}-expected.png`, actual: `/r/${kind}-actual.png`, diff: `/r/${kind}-diff.png`, page: `/r/${kind}-page.png`, compare: `/r/${kind}-compare.png` });
    const attachments = m.resultAttachments({
        checks: [
            { name: 'add_button', passed: true, images: {} },
            { name: 'total', passed: false, images: images('total') },
            { name: 'total', passed: false, images: images('total2') }
        ],
        trace: '/r/trace.zip'
    }, '/r');
    assert.deepEqual(attachments.map(a => a.name), [
        'total-expected.png', 'total-actual.png', 'total-diff.png', 'total · page.png', 'total · compare.png',
        'total-2-expected.png', 'total-2-actual.png', 'total-2-diff.png', 'total-2 · page.png', 'total-2 · compare.png',
        'trace', 'thoth-result.json'
    ]);
    assert.deepEqual(attachments.find(a => a.name === 'trace'), { name: 'trace', contentType: 'application/zip', path: '/r/trace.zip' });
    assert.equal(attachments.find(a => a.name === 'thoth-result.json').path, path.join('/r', 'result.json'));
    assert.ok(attachments.filter(a => a.name.endsWith('.png')).every(a => a.contentType === 'image/png'));
});

test('errors carry the Python traceback instead of runner frames', () => {
    const error = m.resultError({ status: 'failed', phase: 'call', error: { message: 'AssertionError: boom', traceback: 'tests/a.py:12: in test_a\n    visual_assert(...)\nE   AssertionError: boom\n' } });
    assert.equal(error.message, 'AssertionError: boom\n\ntests/a.py:12: in test_a\n    visual_assert(...)\nE   AssertionError: boom');
    assert.equal(error.stack, error.message);
    assert.doesNotMatch(error.stack, /mapping\.js/);
    assert.equal(m.resultError({ status: 'error', phase: 'setup', error: { message: 'fixture failed' } }).message, 'fixture failed (in setup)');
});

test('summaries and folder names', () => {
    assert.equal(m.reportFolderName(new Date(2026, 11, 8, 9, 5, 7)), '2026-12-08_09-05-07');
    assert.equal(m.slug('tests/a b.py::test_x[1]'), 'tests_a_b.py_test_x_1');
    const s = m.summarizeResult({ nodeid: 'a.py::t', title: 'A', file: 'a.py' }, { status: 'failed', duration: 1.2, error: { message: 'x' }, checks: [{ name: 'n', kind: 'visual assert', passed: false, score: 0.4, threshold: 0.95, images: {} }] }, 'traces/1-a.zip');
    assert.deepEqual(s, { nodeid: 'a.py::t', title: 'A', file: 'a.py', status: 'failed', duration: 1.2, error: 'x', trace: 'traces/1-a.zip', checks: [{ name: 'n', kind: 'visual assert', passed: false, score: 0.4, threshold: 0.95 }] });
    assert.equal(m.summarizeResult({ nodeid: 'b.py::t', file: 'b.py', name: 't' }, null).status, 'error');
});
