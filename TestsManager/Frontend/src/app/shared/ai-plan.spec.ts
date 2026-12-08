import { Plan } from '../models/workspace';
import { GenerateResult, applyReview, buildReview, gherkinText, planNotes, reviewCounts, setAllAccepted } from './ai-plan';

const NARRATIVE = 'A returning customer signs in. They add product 42 to the cart. Finally they pay with the saved card.';

const plan = (): Plan => ({
  id: 'plan-1',
  feature: 'Checkout',
  description: '',
  narrative: NARRATIVE,
  fragments: [{ id: 'f1', quote: 'add product 42 to the cart', prefix: '', suffix: '', start: 36, end: 62 }],
  scenarios: [{
    id: 's1', kind: 'Scenario', name: 'Pay', steps: [
      { id: 'p1', keyword: 'Given', text: 'the customer is signed in' },
      { id: 'p2', keyword: 'When', text: 'the customer adds product 42 to the cart', from: 'f1' },
      { id: 'p3', keyword: 'Then', text: 'a coupon is applied' }
    ]
  }]
});

const generated = (steps: { keyword: string; text: string; quote: string }[], name = 'Pay'): GenerateResult => ({
  model: 'test-model',
  attempts: 1,
  unmatchedQuotes: 0,
  plan: { feature: 'Checkout flow', description: 'Paying with a saved card.', scenarios: [{ name, steps }] }
});

describe('AI plan review and merge', () => {
  it('keeps ids for same and similar steps, adds new ids and proposes removals', () => {
    const review = buildReview(plan(), generated([
      { keyword: 'Given', text: 'The customer is signed in.', quote: 'A returning customer signs in' },
      { keyword: 'When', text: 'the customer adds product 42 into the cart', quote: 'add product 42 to the cart' },
      { keyword: 'Then', text: 'the customer pays with the saved card', quote: 'they pay with the saved card' }
    ]), new Set(['p3']), '2026-12-06T10:00:00.000Z');

    const steps = review.scenarios[0].steps;
    expect(steps.map(s => [s.kind, s.id])).toEqual([['unchanged', 'p1'], ['changed', 'p2'], ['added', 'p4'], ['removed', 'p3']]);
    expect(review.scenarios[0].kind).toBe('unchanged');
    expect(review.scenarios[0].id).toBe('s1');
    // p3 is bound to a recorded test: its removal is proposed but not pre-accepted.
    expect(steps[3].accepted).toBeFalse();
    // The author's feature name is kept; an empty description is filled.
    expect(review.feature.accepted).toBeFalse();
    expect(review.description.accepted).toBeTrue();
    // Steps (changed, added, removed) + feature name + description; the feature rename is not pre-accepted.
    expect(reviewCounts(review)).toEqual({ added: 1, changed: 1, removed: 1, unchanged: 1, accepted: 3, total: 5 });
  });

  it('applies accepted changes only, anchors quotes as fragments and marks the plan as AI-generated', () => {
    const current = plan();
    const review = buildReview(current, generated([
      { keyword: 'Given', text: 'the customer is signed in', quote: 'A returning customer signs in' },
      { keyword: 'When', text: 'the customer adds product 42 into the cart', quote: 'add product 42 to the cart' },
      { keyword: 'Then', text: 'the customer pays with the saved card', quote: 'they pay with the saved card' }
    ]), new Set(), '2026-12-06T10:00:00.000Z');
    const [, changed, added, removed] = review.scenarios[0].steps;
    changed.accepted = false;
    removed.accepted = false;
    expect(added.kind).toBe('added');

    const { plan: merged, fragments, applied } = applyReview(current, review, NARRATIVE);
    expect(applied).toBe(2);
    expect(merged.narrative).toBe(NARRATIVE);
    expect(merged.scenarios[0].steps.map(s => [s.id, s.text, s.from])).toEqual([
      ['p1', 'the customer is signed in', 'f2'],
      ['p2', 'the customer adds product 42 to the cart', 'f1'],
      ['p4', 'the customer pays with the saved card', 'f3'],
      ['p3', 'a coupon is applied', undefined]
    ]);
    expect(fragments.map(f => [f.id, f.quote])).toEqual([
      ['f1', 'add product 42 to the cart'],
      ['f2', 'A returning customer signs in'],
      ['f3', 'they pay with the saved card']
    ]);
    expect([merged.source, merged.model, merged.generated]).toEqual(['ai', 'test-model', '2026-12-06T10:00:00.000Z']);
    expect(merged.description).toBe('Paying with a saved card.');
    expect(merged.feature).toBe('Checkout');
  });

  it('keeps bound step ids when regenerating after the narrative changed', () => {
    // First generation accepted as a whole.
    const first = buildReview(plan(), generated([
      { keyword: 'Given', text: 'the customer is signed in', quote: 'A returning customer signs in' },
      { keyword: 'When', text: 'the customer adds product 42 to the cart', quote: 'add product 42 to the cart' },
      { keyword: 'Then', text: 'the customer pays with the saved card', quote: 'they pay with the saved card' }
    ]));
    const accepted = applyReview(plan(), first, NARRATIVE).plan;
    const ids = accepted.scenarios[0].steps.map(s => s.id);

    // Narrative edited (new first sentence), steps reworded and one inserted.
    const narrative = 'The shop is open. ' + NARRATIVE.replace('the saved card', 'the saved Visa card');
    const second = buildReview({ ...accepted, narrative }, generated([
      { keyword: 'Given', text: 'the shop is open', quote: 'The shop is open' },
      { keyword: 'And', text: 'the customer is signed in', quote: 'A returning customer signs in' },
      { keyword: 'When', text: 'the customer adds product 42 to the cart', quote: 'add product 42 to the cart' },
      { keyword: 'Then', text: 'the customer pays with the saved Visa card', quote: 'they pay with the saved Visa card' }
    ], 'Pay with saved card'));
    setAllAccepted(second, true);
    const merged = applyReview({ ...accepted, narrative }, second, narrative).plan;

    const byText = Object.fromEntries(merged.scenarios[0].steps.map(s => [s.text, s.id]));
    expect(byText['the customer is signed in']).toBe(ids[0]);
    expect(byText['the customer adds product 42 to the cart']).toBe(ids[1]);
    expect(byText['the customer pays with the saved Visa card']).toBe(ids[2]);
    expect(byText['the shop is open']).not.toBe(ids[0]);
    expect(merged.scenarios[0].id).toBe('s1');
    expect(merged.scenarios[0].name).toBe('Pay with saved card');
    expect(merged.scenarios[0].steps.find(s => s.id === ids[1])!.keyword).toBe('When');
  });

  it('proposes removing a scenario nothing maps to and keeps it when rejected', () => {
    const current = plan();
    current.scenarios.push({ id: 's2', kind: 'Background', name: 'Shop data', steps: [{ id: 'p9', keyword: 'Given', text: 'product 42 is in stock' }] });
    const review = buildReview(current, generated([{ keyword: 'Given', text: 'the customer is signed in', quote: '' }]), new Set(['p9']));
    const removed = review.scenarios.find(s => s.kind === 'removed' && s.id === 's2')!;
    expect(removed.steps[0].accepted).toBeFalse();
    const merged = applyReview(current, review, NARRATIVE).plan;
    expect(merged.scenarios.find(s => s.id === 's2')?.kind).toBe('Background');
  });

  it('describes the current Gherkin and section notes for the prompt', () => {
    expect(gherkinText(plan())).toContain('  Scenario: Pay\n    Given the customer is signed in');
    const notes = planNotes(plan(), [{ section: 'cart', keyword: 'When', planFragmentId: 'f1', text: 'wait for\nthe badge' }],
      [{ id: 'x', keyword: 'Given', title: 'login', planStepId: 'p1', notes: 'use the saved account', fromKey: 'a', toKey: 'b' }]);
    expect(notes).toEqual([
      'Given login (step "Given the customer is signed in"): use the saved account',
      'When cart (text "add product 42 to the cart"): wait for the badge'
    ]);
  });
});
