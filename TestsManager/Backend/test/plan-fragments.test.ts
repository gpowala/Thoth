import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { anchorFragment, anchorFragments, fragmentAt, refreshFragments } from '../src/thoth/fragments';
import { clonePlan, createPlan, parsePlan, serializePlan } from '../src/thoth/plan';
import { noteLines, parseNoteLine } from '../src/thoth/markers';
import { applyStructure, describeStructure, parseTestScript, serializeTestScript } from '../src/thoth/test-script';
import { generatePlaywrightProject } from '../src/recording/playwright-codegen';
import { ensureThotLayout } from '../src/thoth/repository-scanner';
import { planUsage, readPlanFile, savePlanFile } from '../src/thoth/workspace-service';

const tempDirs: string[] = [];
after(() => tempDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

// ---------------------------------------------------------------------------
// Plan files
// ---------------------------------------------------------------------------

const OLD_PLAN = [
    '# thoth:plan id=0d6c',
    'Feature: Checkout',
    '  Returning customers can pay with a saved card.',
    '',
    '  Scenario: Pay with saved card           # id=s1',
    '    Given I am signed in as admin         # id=p1',
    '    When I add product 42 to the cart     # id=p2',
    '    Then the order confirmation is shown  # id=p3',
    ''
].join('\n');

test('plans without a narrative (old format) load and save unchanged', () => {
    assert.deepEqual(createPlan('Text only', '', 'Just words.', true).scenarios, []);
    assert.equal(createPlan('Template').scenarios[0].steps.length, 3);
    const plan = parsePlan(OLD_PLAN);
    assert.equal(plan.narrative, '');
    assert.deepEqual(plan.fragments, []);
    assert.equal(plan.source, undefined);
    assert.equal(serializePlan(plan), OLD_PLAN);
});

const NARRATIVE = [
    'A returning customer signs in, adds product 42 to the cart and',
    'pays with the saved Visa card.',
    '',
    'Given this line is narrative, not a step.  Quotes: """ stay.'
].join('\n');

test('plans with a narrative, fragments, from= and AI provenance round-trip', () => {
    const plan = clonePlan({
        id: 'pl1',
        feature: 'Checkout',
        description: 'Saved cards.',
        narrative: NARRATIVE,
        source: 'ai',
        model: 'gpt-5',
        generated: '2026-12-06T10:00:00Z',
        fragments: [
            { id: 'f1', start: 0, end: 29 },                                    // "A returning customer signs in"
            { id: 'f2', quote: 'adds product 42 to the cart', prefix: 'signs in, ', suffix: ' and\npays' }
        ],
        scenarios: [{
            id: 's1', kind: 'Scenario', name: 'Pay', steps: [
                { id: 'p1', keyword: 'Given', text: 'I am signed in', from: 'f1' },
                { id: 'p2', keyword: 'When', text: 'I add product 42', from: 'f2' },
                { id: 'p3', keyword: 'Then', text: 'it is paid', from: 'gone' }    // unknown fragment: dropped
            ]
        }]
    });
    assert.equal(plan.fragments[0].quote, 'A returning customer signs in');

    const text = serializePlan(plan);
    assert.match(text, /^# thoth:plan id=pl1 source=ai model=gpt-5 generated=2026-12-06T10:00:00Z\n/);
    assert.ok(text.includes('  Narrative:\n    """\n    A returning customer'));
    assert.ok(text.includes('\n\n    Given this line is narrative'), 'blank narrative line kept');
    assert.ok(text.includes('Quotes: \\"\\"\\" stay.'), 'doc string delimiter escaped');
    assert.match(text, /# id=p1 from=f1\n/);
    assert.match(text, /# id=p3\n/);
    assert.ok(text.includes('# thoth:fragment id=f2 quote="adds product 42 to the cart" prefix="signs in, " suffix=" and\\npays"'));

    const back = parsePlan(text);
    assert.equal(back.narrative, NARRATIVE);
    assert.deepEqual(back.scenarios[0].steps.map(s => [s.id, s.text, s.from]), [['p1', 'I am signed in', 'f1'], ['p2', 'I add product 42', 'f2'], ['p3', 'it is paid', undefined]]);
    assert.equal(back.scenarios[0].steps.length, 3, 'narrative lines are not parsed as steps');
    assert.deepEqual([back.source, back.model, back.generated], ['ai', 'gpt-5', '2026-12-06T10:00:00Z']);
    assert.deepEqual(back.fragments.map(f => f.id), ['f1', 'f2']);
    assert.equal(serializePlan(back), text, 'stable on re-save');
});

// ---------------------------------------------------------------------------
// Fragment anchoring
// ---------------------------------------------------------------------------

const TEXT = 'A returning customer signs in, adds product 42 to the cart and pays with the saved Visa card. The confirmation page shows the order number.';
const frag = (quote: string) => fragmentAt(TEXT, TEXT.indexOf(quote), TEXT.indexOf(quote) + quote.length, 'f')!;

test('fragments re-anchor after edits: exact, context, fuzzy, orphaned', () => {
    const f = frag('adds product 42 to the cart');

    // Text added elsewhere and lines re-wrapped: still an exact match (whitespace-insensitive).
    const edited = 'Precondition: stock exists.\n' + TEXT.replace('signs in, adds', 'signs in,\n  adds');
    const a = anchorFragment(edited, f)!;
    assert.equal(a.method, 'exact');
    assert.equal(edited.slice(a.start, a.end), 'adds product 42 to the cart');

    // The quote itself was reworded but its context survived.
    const reworded = TEXT.replace('adds product 42 to the cart', 'puts two units of product 43 in the basket');
    const b = anchorFragment(reworded, f);
    assert.equal(b, null, 'too different to claim');
    const tweaked = TEXT.replace('adds product 42 to the cart', 'adds product 43 into the cart');
    const c = anchorFragment(tweaked, f)!;
    assert.equal(c.method, 'context');
    assert.equal(tweaked.slice(c.start, c.end), 'adds product 43 into the cart');

    // Context destroyed too, but the quote only has a typo: fuzzy.
    const typo = 'Steps: the user adds prodcut 42 to the cart, then checks out.';
    const d = anchorFragment(typo, f)!;
    assert.equal(d.method, 'fuzzy');
    assert.equal(typo.slice(d.start, d.end), 'adds prodcut 42 to the cart');

    // Removed from the text: orphaned (and kept as-is by refresh).
    const removed = TEXT.replace(' adds product 42 to the cart and', '');
    const [anchored] = anchorFragments(removed, [f]);
    assert.equal(anchored.orphaned, true);
    assert.deepEqual(refreshFragments(removed, [f])[0].quote, f.quote);
});

test('repeated quotes are told apart by their context; refresh rewrites quote and context', () => {
    const text = 'Click Save. Then edit the name. Click Save. Then close the dialog.';
    const second = fragmentAt(text, text.lastIndexOf('Click Save'), text.lastIndexOf('Click Save') + 10, 'f2')!;
    assert.equal(anchorFragment(text, second)!.start, text.lastIndexOf('Click Save'));

    const tweaked = text.replace('adds', '').replace('Click Save. Then close', 'Click Save! Then close');
    const [fresh] = refreshFragments(tweaked, [second]);
    assert.equal(fresh.quote, 'Click Save');
    assert.equal(fresh.suffix, '! Then close the dialog.');
});

// ---------------------------------------------------------------------------
// Test files: plan-fragment sections and notes
// ---------------------------------------------------------------------------

const TEST_FILE = [
    '# thoth:test id=t1 name="Checkout" plan=plans/checkout.plan',
    'import os',
    '',
    'def Checkout(page):',
    '    # thoth:section id=s1 keyword=Given title="signed in" plan-step=p1',
    '    # thoth:step n=1 type=navigation',
    '    page.goto("https://shop.test")',
    '    # thoth:end-section id=s1',
    '    # thoth:section id=s2 keyword=When title="adds product to cart" plan-fragment=f2',
    '    # thoth:note id=s2 | Product 42 must be in stock; the cart badge animates',
    '    # thoth:note id=s2 |',
    '    # thoth:note id=s2 |   indented: wait for the badge text.',
    '    # thoth:step n=2 type=click',
    '    page.locator("#add").click()',
    '    # thoth:note id=zz | not a section of this file: kept as code',
    '    # thoth:end-section id=s2',
    ''
].join('\n');

test('note lines keep their text verbatim', () => {
    assert.deepEqual(noteLines('s2', 'a | b=c "x"\n\n  d  '), ['# thoth:note id=s2 | a | b=c "x"', '# thoth:note id=s2 |', '# thoth:note id=s2 |   d']);
    assert.deepEqual(parseNoteLine('    # thoth:note id=s2 |   d'), { id: 's2', text: '  d' });
    assert.equal(parseNoteLine('# thoth:section id=s2'), null);
});

test('test files with notes and fragment-bound sections read and rewrite losslessly', () => {
    const parsed = parseTestScript(TEST_FILE);
    assert.equal(serializeTestScript(parsed), TEST_FILE);

    const view = describeStructure(parsed);
    const s2 = view.sections.find(s => s.id === 's2')!;
    assert.equal(s2.planFragmentId, 'f2');
    assert.equal(s2.notes, 'Product 42 must be in stock; the cart badge animates\n\n  indented: wait for the badge text.');
    assert.ok(parsed.items[1].lines.some(l => l.includes('thoth:note id=zz')), 'stray note kept with the code');

    // Edit notes / binding through the API shape and re-read.
    const out = serializeTestScript(applyStructure(parsed, {
        sections: view.sections.map(s => s.id === 's2'
            ? { ...s, notes: 'Only one line now.', planFragmentId: 'f3' }
            : { ...s, notes: 'New note\r\nwith two lines   ' })
    }));
    assert.ok(out.includes('# thoth:section id=s1 keyword=Given title="signed in" plan-step=p1\n    # thoth:note id=s1 | New note\n    # thoth:note id=s1 | with two lines\n'));
    assert.ok(out.includes('plan-fragment=f3\n    # thoth:note id=s2 | Only one line now.\n    # thoth:step n=2'));
    assert.deepEqual(describeStructure(parseTestScript(out)).sections.map(s => s.notes), ['New note\nwith two lines', 'Only one line now.']);
});

test('recorded sections carry notes and fragment bindings into the generated script', () => {
    const events = [
        { id: 'e1', timestamp: '2026-01-01T00:00:00Z', type: 'navigation', data: JSON.stringify({ url: 'https://x.test', navType: 'initial' }) },
        { id: 'e2', timestamp: '2026-01-01T00:00:01Z', type: 'click', data: JSON.stringify({ x: 1, y: 2, selectors: { id: 'go' } }) }
    ];
    const { script } = generatePlaywrightProject(events as any, {
        testName: 'Go',
        sections: [{ id: 'sx', keyword: 'When', title: 'go', planFragmentId: 'f1', notes: 'wait for it\nthen click', fromKey: 'e1', toKey: 'e2' }]
    });
    assert.ok(script.includes('# thoth:section id=sx keyword=When title=go plan-fragment=f1\n    # thoth:note id=sx | wait for it\n    # thoth:note id=sx | then click\n'));
    assert.equal(describeStructure(parseTestScript(script)).sections[0].notes, 'wait for it\nthen click');
});

// ---------------------------------------------------------------------------
// Workspace: saving re-anchors fragments; usage by step and by fragment
// ---------------------------------------------------------------------------

test('saving a plan re-anchors fragments and usage reports steps and fragments per test', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-plan-'));
    tempDirs.push(repo);
    const layout = ensureThotLayout(repo);
    fs.writeFileSync(path.join(layout.dirs.plans, 'checkout.plan'), OLD_PLAN);
    fs.mkdirSync(path.join(layout.dirs.tests, 'shop'), { recursive: true });
    fs.writeFileSync(path.join(layout.dirs.tests, 'shop', 'checkout.py'), TEST_FILE);

    const file = readPlanFile(layout, 'plans/checkout.plan');
    const saved = savePlanFile(layout, file.path, {
        ...file.plan,
        narrative: TEXT,
        fragments: [{ id: 'f2', start: TEXT.indexOf('adds'), end: TEXT.indexOf(' and pays') }]
    });
    assert.deepEqual(saved.plan.fragments.map(f => [f.id, f.quote, f.orphaned]), [['f2', 'adds product 42 to the cart', false]]);

    // Narrative edited: fragment follows; then removed: orphaned but kept in the file.
    const moved = savePlanFile(layout, file.path, { ...saved.plan, narrative: 'Intro.\n' + TEXT });
    assert.equal(moved.plan.fragments[0].start, 'Intro.\n'.length + TEXT.indexOf('adds'));
    const orphan = savePlanFile(layout, file.path, { ...moved.plan, narrative: 'Completely different text.' });
    assert.equal(orphan.plan.fragments[0].orphaned, true);
    assert.equal(orphan.plan.fragments[0].quote, 'adds product 42 to the cart');

    const usage = planUsage(layout, 'plans/checkout.plan');
    assert.deepEqual(usage.byStep, { p1: ['tests/shop/checkout.py'] });
    assert.deepEqual(usage.byFragment, { f2: ['tests/shop/checkout.py'] });
    assert.deepEqual(usage.tests.map(t => [t.path, t.steps, t.fragments]), [['tests/shop/checkout.py', ['p1'], ['f2']]]);
    assert.deepEqual(usage.notes, [{
        test: 'tests/shop/checkout.py', section: 'adds product to cart', keyword: 'When', planFragmentId: 'f2',
        text: 'Product 42 must be in stock; the cart badge animates\n\n  indented: wait for the badge text.'
    }]);
});
