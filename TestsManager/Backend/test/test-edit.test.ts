import { test } from 'node:test';
import assert from 'node:assert/strict';

import { findMarkers } from '../src/thoth/markers';
import { applyStructure, describeStructure, parseTestScript, serializeTestScript } from '../src/thoth/test-script';

const SCRIPT = [
    '# thoth:test id=t1 name="Checkout"',
    'import os',
    '',
    'def Checkout(page):',
    '    # thoth:section id=s1 keyword=Given title="open shop"',
    '    # thoth:step n=1 type=navigation',
    '    page.goto("https://shop.test")',
    '    # thoth:step n=2 type=click',
    '    visual_click(page, os.path.join(BASE_DIR, "checkout/baselines/step_001_click.png"), threshold=0.8)',
    '    page.wait_for_timeout(250)  # hand-written',
    '    # thoth:end-section id=s1',
    '    # thoth:step n=3 type=fill span=2',
    '    page.locator("#q").fill("beans")',
    '',
    '',
    'def test_checkout(page):',
    '    Checkout(page)',
    ''
].join('\n');

test('edit mode: reorder, delete, insert and code edits keep hand-written code and renumber steps', () => {
    const parsed = parseTestScript(SCRIPT);
    const view = describeStructure(parsed, 'tests/checkout');
    assert.deepEqual(view.items[1].images, ['tests/checkout/checkout/baselines/step_001_click.png']);

    const out = serializeTestScript(applyStructure(parsed, {
        plan: null,
        items: [
            { key: 'i1' },                                                           // click (with hand-written line) first
            { key: 'new-a', insert: { kind: 'snippet', label: 'Wait', code: 'x = 1\nif x:\n    print(x)' } },
            { key: 'i2', code: ['page.locator("#q").fill("coffee")'] }              // edited fill
            // i0 (navigation) deleted
        ],
        sections: [{ id: 's1', keyword: 'When', title: 'add to cart', fromKey: 'i1', toKey: 'new-a' }]
    }));

    const kinds = findMarkers(out).map(m => `${m.kind}${m.attrs['n'] ? ':' + m.attrs['n'] : ''}${m.args[0] ? ':' + m.args[0] : ''}`);
    assert.deepEqual(kinds, ['test', 'section', 'step:1', 'snippet:begin', 'snippet:end', 'end-section', 'step:2']);
    assert.ok(out.includes('    page.wait_for_timeout(250)  # hand-written'));
    assert.ok(out.includes('# thoth:step n=2 type=fill span=2'));
    assert.ok(out.includes('page.locator("#q").fill("coffee")'));
    assert.ok(!out.includes('page.goto('));
    assert.ok(out.includes('        print(x)'));
    assert.ok(out.endsWith('def test_checkout(page):\n    Checkout(page)\n'));

    // The result parses back to the same structure.
    const again = describeStructure(parseTestScript(out));
    assert.deepEqual(again.items.map(i => i.kind), ['step', 'snippet', 'step']);
    assert.deepEqual(again.sections.map(s => [s.keyword, s.fromKey, s.toKey]), [['When', 'i0', 'i1']]);
});

test('edit mode: removing every step leaves a valid function body', () => {
    const out = serializeTestScript(applyStructure(parseTestScript(SCRIPT), { plan: null, items: [], sections: [] }));
    assert.match(out, /def Checkout\(page\):\n {4}pass\n\n\ndef test_checkout/);
});

test('edit mode: script inserts are emitted as run_script calls and bad references are rejected', () => {
    const parsed = parseTestScript(SCRIPT);
    const out = serializeTestScript(applyStructure(parsed, {
        items: [{ key: 'x', insert: { kind: 'script', ref: 'scripts/common/login.py' } }, { key: 'i0' }],
        sections: []
    }));
    assert.ok(out.includes('run_script(page, os.path.join(THOT_DIR or BASE_DIR, "scripts/common/login.py"))'));
    assert.throws(() => applyStructure(parsed, { items: [{ key: 'y', insert: { kind: 'script', ref: '../evil.py' } }], sections: [] }));
});
