import { Plan, PlanFragment, PlanScenario, PlanStep, Section } from '../models/workspace';
import { fragmentTitle, makeFragment, nextFragmentId } from './sections';

// AI-generated Gherkin: review (diff against the current plan) and merge.
//
// Step ids are what recorded tests bind to (`plan-step=p2`), so merging keeps them:
// a generated step takes the id of the existing step with the same text, or of the most
// similar one ("changed"); only genuinely new steps get new ids. Step quotes become
// narrative fragments (reusing an existing fragment for the same text) and the step's `from`.

export interface GeneratedStep {
  keyword: string;
  text: string;
  /** Verbatim narrative text the step came from ('' when none). */
  quote: string;
  start?: number;
  end?: number;
}

export interface GeneratedPlan {
  feature: string;
  description: string;
  scenarios: { name: string; steps: GeneratedStep[] }[];
}

/** Result of POST /ai/plans/generate. */
export interface GenerateResult {
  plan: GeneratedPlan;
  model: string;
  attempts: number;
  unmatchedQuotes: number;
  anchoredQuotes?: number;
}

export type ChangeKind = 'added' | 'changed' | 'unchanged' | 'removed';

export interface ReviewStep {
  key: string;
  kind: ChangeKind;
  /** Existing id (changed / unchanged / removed) or the id the new step will get. */
  id: string;
  /** Proposed step (for `removed`: the existing one). */
  keyword: string;
  text: string;
  quote: string;
  start?: number;
  end?: number;
  /** The existing step, when there is one. */
  before?: PlanStep;
  /** Similarity to `before` (1 = same text). */
  score?: number;
  accepted: boolean;
}

export interface ReviewScenario {
  key: string;
  kind: ChangeKind;
  id: string;
  name: string;
  /** Existing scenario (name, kind) when matched or removed. */
  before?: Pick<PlanScenario, 'name' | 'kind'>;
  /** Applies to the scenario name change (`changed`) or to adding / removing the scenario. */
  accepted: boolean;
  steps: ReviewStep[];
}

export interface PlanReview {
  model: string;
  generatedAt: string;
  feature: { before: string; after: string; accepted: boolean };
  description: { before: string; after: string; accepted: boolean };
  scenarios: ReviewScenario[];
}

export interface ReviewCounts {
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
  /** Changes (not `unchanged` steps) that are currently accepted. */
  accepted: number;
  /** All changes. */
  total: number;
}

const SIMILAR = 0.5;

export const normText = (s: string): string => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.!?;:,]+$/, '');

const words = (s: string): string[] => normText(s).split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1 || /\d/.test(w));

/** Dice similarity of two texts' word sets (0..1). */
export function similarity(a: string, b: string): number {
  const x = new Set(words(a));
  const y = new Set(words(b));
  if (!x.size || !y.size) return normText(a) === normText(b) ? 1 : 0;
  let common = 0;
  x.forEach(w => { if (y.has(w)) common++; });
  return (2 * common) / (x.size + y.size);
}

const nextIds = (existing: string[], prefix: string) => {
  let n = Math.max(0, ...existing.map(id => Number(new RegExp(`^${prefix}(\\d+)$`).exec(id)?.[1] ?? 0)));
  return () => `${prefix}${++n}`;
};

/**
 * Diff of a generated plan against the current one. `bound` lists step ids that recorded
 * tests use: removing those is proposed but not pre-accepted.
 */
export function buildReview(current: Plan, result: GenerateResult, bound: Set<string> = new Set(), generatedAt = new Date().toISOString()): PlanReview {
  const fragments = current.fragments ?? [];
  const existing = current.scenarios.flatMap(sc => sc.steps.map(step => ({ step, scenario: sc })));
  const generated = result.plan.scenarios.flatMap((sc, si) => sc.steps.map((step, i) => ({ step, si, key: `g${si}-${i}` })));
  const match = new Map<string, { step: PlanStep; scenario: PlanScenario; score: number }>();
  const used = new Set<PlanStep>();

  // 1. Same text (keyword aside).
  for (const g of generated) {
    const hit = existing.find(e => !used.has(e.step) && normText(e.step.text) === normText(g.step.text));
    if (hit) {
      match.set(g.key, { ...hit, score: 1 });
      used.add(hit.step);
    }
  }
  // 2. Most similar remaining pairs (text, or the same narrative quote as the step's source).
  const pairs: { key: string; e: (typeof existing)[number]; score: number }[] = [];
  for (const g of generated) {
    if (match.has(g.key)) continue;
    for (const e of existing) {
      if (used.has(e.step)) continue;
      const source = e.step.from ? fragments.find(f => f.id === e.step.from)?.quote : undefined;
      const sameQuote = !!source && !!g.step.quote && normText(source) === normText(g.step.quote);
      const score = Math.max(similarity(g.step.text, e.step.text), sameQuote ? 0.75 : 0);
      if (score >= SIMILAR) pairs.push({ key: g.key, e, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  for (const p of pairs) {
    if (match.has(p.key) || used.has(p.e.step)) continue;
    match.set(p.key, { ...p.e, score: p.score });
    used.add(p.e.step);
  }

  // Scenarios: a generated scenario takes the existing one most of its steps came from,
  // else the one with the same name, else the one at the same position.
  const newStepId = nextIds(existing.map(e => e.step.id), 'p');
  const newScenarioId = nextIds(current.scenarios.map(s => s.id), 's');
  const takenScenarios = new Set<PlanScenario>();
  const reviewScenarios: ReviewScenario[] = result.plan.scenarios.map((sc, si) => {
    const votes = new Map<PlanScenario, number>();
    generated.filter(g => g.si === si).forEach(g => {
      const m = match.get(g.key);
      if (m) votes.set(m.scenario, (votes.get(m.scenario) ?? 0) + 1);
    });
    const byVotes = [...votes.entries()].filter(([s]) => !takenScenarios.has(s)).sort((a, b) => b[1] - a[1])[0]?.[0];
    const byName = current.scenarios.find(s => !takenScenarios.has(s) && normText(s.name) === normText(sc.name));
    const byIndex = current.scenarios[si] && !takenScenarios.has(current.scenarios[si]) && !votes.size ? current.scenarios[si] : undefined;
    const old = byVotes ?? byName ?? byIndex;
    if (old) takenScenarios.add(old);
    const steps: ReviewStep[] = generated.filter(g => g.si === si).map(g => {
      const m = match.get(g.key);
      const kind: ChangeKind = !m ? 'added'
        : normText(m.step.text) === normText(g.step.text) && m.step.keyword === g.step.keyword ? 'unchanged' : 'changed';
      return {
        key: g.key,
        kind,
        id: m ? m.step.id : newStepId(),
        keyword: g.step.keyword,
        text: g.step.text.trim(),
        quote: g.step.quote ?? '',
        ...(g.step.start !== undefined && g.step.end !== undefined ? { start: g.step.start, end: g.step.end } : {}),
        ...(m ? { before: m.step, score: Math.round(m.score * 100) / 100 } : {}),
        accepted: true
      };
    });
    const kind: ChangeKind = !old ? 'added' : normText(old.name) === normText(sc.name) ? 'unchanged' : 'changed';
    return { key: `gs${si}`, kind, id: old?.id ?? newScenarioId(), name: sc.name.trim(), ...(old ? { before: { name: old.name, kind: old.kind } } : {}), accepted: true, steps };
  });

  // Existing steps nothing maps to are proposed for removal, inside their (matched) scenario.
  const removedStep = (step: PlanStep): ReviewStep => ({
    key: `r-${step.id}`, kind: 'removed', id: step.id, keyword: step.keyword, text: step.text, quote: '', before: step, accepted: !bound.has(step.id)
  });
  current.scenarios.forEach(sc => {
    const leftovers = sc.steps.filter(s => !used.has(s));
    const target = reviewScenarios.find(r => r.kind !== 'added' && r.id === sc.id);
    if (target) {
      target.steps.push(...leftovers.map(removedStep));
    } else {
      const steps = sc.steps.map(removedStep);
      reviewScenarios.push({
        key: `rs-${sc.id}`, kind: 'removed', id: sc.id, name: sc.name, before: { name: sc.name, kind: sc.kind },
        accepted: steps.every(s => s.accepted), steps
      });
    }
  });

  const feature = result.plan.feature.trim();
  const description = (result.plan.description ?? '').trim();
  return {
    model: result.model,
    generatedAt,
    // The feature name and description are the author's; only fill them when empty.
    feature: { before: current.feature, after: feature || current.feature, accepted: !current.feature.trim() && !!feature },
    description: { before: current.description, after: description || current.description, accepted: !current.description.trim() && !!description },
    scenarios: reviewScenarios
  };
}

export function reviewCounts(review: PlanReview): ReviewCounts {
  const counts: ReviewCounts = { added: 0, changed: 0, removed: 0, unchanged: 0, accepted: 0, total: 0 };
  for (const sc of review.scenarios) {
    for (const st of sc.steps) {
      counts[st.kind]++;
      if (st.kind !== 'unchanged') {
        counts.total++;
        if (st.accepted) counts.accepted++;
      }
    }
    if (sc.kind === 'changed' && !sc.steps.some(s => s.kind !== 'unchanged')) {
      counts.changed++;
      counts.total++;
      if (sc.accepted) counts.accepted++;
    }
  }
  for (const part of [review.feature, review.description]) {
    if (part.after !== part.before) {
      counts.total++;
      if (part.accepted) counts.accepted++;
    }
  }
  return counts;
}

/** Accept or reject every change. */
export function setAllAccepted(review: PlanReview, accepted: boolean): void {
  review.scenarios.forEach(sc => {
    sc.accepted = accepted;
    sc.steps.forEach(st => (st.accepted = st.kind === 'unchanged' ? true : accepted));
  });
  if (review.feature.after !== review.feature.before) review.feature.accepted = accepted;
  if (review.description.after !== review.description.before) review.description.accepted = accepted;
}

/** Span of `quote` in `narrative`, ignoring case and whitespace differences; prefers matches after `from`. */
export function locateQuote(narrative: string, quote: string, from = 0): { start: number; end: number } | null {
  const wanted = (quote ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!wanted) return null;
  let flat = '';
  const map: number[] = [];
  for (let i = 0; i < narrative.length; i++) {
    const ch = narrative[i];
    if (/\s/.test(ch)) {
      if (!flat || flat.endsWith(' ')) continue;
      flat += ' ';
    } else {
      flat += ch.toLowerCase();
    }
    map.push(i);
  }
  const fromFlat = map.findIndex(i => i >= from);
  let at = fromFlat >= 0 ? flat.indexOf(wanted, fromFlat) : -1;
  if (at < 0) at = flat.indexOf(wanted);
  return at < 0 ? null : { start: map[at], end: map[at + wanted.length - 1] + 1 };
}

export interface MergeResult {
  plan: Plan;
  fragments: PlanFragment[];
  /** Number of accepted changes that were applied. */
  applied: number;
}

/**
 * The current plan with the accepted changes of `review` applied. The narrative is not
 * changed; step quotes become fragments of it (existing fragments for the same text are reused).
 */
export function applyReview(current: Plan, review: PlanReview, narrative: string, fragmentsIn: PlanFragment[] = current.fragments ?? []): MergeResult {
  const fragments = fragmentsIn.map(f => ({ ...f }));
  let cursor = 0;
  const fragmentFor = (st: ReviewStep): string | undefined => {
    if (!st.quote?.trim()) return undefined;
    const span = st.start !== undefined && st.end !== undefined && narrative.slice(st.start, st.end) === st.quote
      ? { start: st.start, end: st.end }
      : locateQuote(narrative, st.quote, cursor);
    if (!span) return undefined;
    cursor = span.end;
    const same = fragments.find(f => !f.orphaned && ((f.start === span.start && f.end === span.end) || normText(f.quote) === normText(narrative.slice(span.start, span.end))));
    if (same) return same.id;
    const made = makeFragment(narrative, span.start, span.end, nextFragmentId(fragments));
    if (!made) return undefined;
    fragments.push(made);
    return made.id;
  };

  let applied = 0;
  const keep = (step: PlanStep): PlanStep => ({ ...step });
  const scenarios: PlanScenario[] = [];
  for (const sc of review.scenarios) {
    const steps: PlanStep[] = [];
    for (const st of sc.steps) {
      if (st.kind === 'removed') {
        if (st.accepted) applied++;
        else steps.push(keep(st.before!));
        continue;
      }
      if (!st.accepted) {
        if (st.before) steps.push(keep(st.before));
        continue;
      }
      if (st.kind !== 'unchanged') applied++;
      const from = fragmentFor(st) ?? st.before?.from;
      steps.push({ id: st.id, keyword: st.keyword, text: st.text, ...(from ? { from } : {}) });
    }
    if (sc.kind === 'removed') {
      if (steps.length) scenarios.push({ id: sc.id, kind: sc.before!.kind, name: sc.before!.name, steps });
      continue;
    }
    if (sc.kind === 'added' && !steps.length) continue;
    const renamed = sc.kind === 'changed' && sc.accepted;
    if (renamed && !sc.steps.some(s => s.kind !== 'unchanged')) applied++;
    scenarios.push({
      id: sc.id,
      kind: sc.before?.kind ?? 'Scenario',
      name: sc.kind === 'changed' && !sc.accepted ? sc.before!.name : sc.name,
      steps
    });
  }

  const feature = review.feature.accepted ? review.feature.after : review.feature.before;
  const description = review.description.accepted ? review.description.after : review.description.before;
  if (feature !== review.feature.before) applied++;
  if (description !== review.description.before) applied++;
  const plan: Plan = { ...current, feature, description, narrative, fragments, scenarios };
  if (applied) {
    plan.source = 'ai';
    plan.model = review.model;
    plan.generated = review.generatedAt;
  }
  return { plan, fragments, applied };
}

/** The plan's current Gherkin as text (sent to the AI to revise rather than start over). */
export function gherkinText(plan: Plan | null): string {
  if (!plan?.scenarios.length) return '';
  const lines = [`Feature: ${plan.feature}`];
  for (const sc of plan.scenarios) {
    lines.push('', `  ${sc.kind}: ${sc.name}`);
    sc.steps.forEach(st => lines.push(`    ${st.keyword} ${st.text}`));
  }
  return lines.join('\n');
}

/** Notes of sections bound to this plan (saved tests + the sections being edited), as AI context. */
export function planNotes(
  plan: Plan | null,
  saved: { section: string; keyword: string; planStepId?: string; planFragmentId?: string; text: string }[] = [],
  sections: Section[] = []
): string[] {
  const steps = new Map((plan?.scenarios ?? []).flatMap(s => s.steps).map(s => [s.id, s] as const));
  const fragments = new Map((plan?.fragments ?? []).map(f => [f.id, f] as const));
  const describe = (n: { section: string; keyword: string; planStepId?: string; planFragmentId?: string; text: string }) => {
    const step = n.planStepId ? steps.get(n.planStepId) : undefined;
    const fragment = n.planFragmentId ? fragments.get(n.planFragmentId) : undefined;
    const target = step ? ` (step "${step.keyword} ${step.text}")` : fragment ? ` (text "${fragmentTitle(fragment.quote, 120)}")` : '';
    return `${n.keyword} ${n.section}${target}: ${n.text.replace(/\s*\n\s*/g, ' ').trim()}`;
  };
  const local = sections
    .filter(s => s.notes?.trim() && (s.planStepId || s.planFragmentId))
    .map(s => ({ section: s.title || s.keyword, keyword: s.keyword, planStepId: s.planStepId, planFragmentId: s.planFragmentId, text: s.notes! }));
  return [...new Set([...local, ...saved].map(describe))].slice(0, 50);
}
