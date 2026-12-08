import { Plan, PlanFragment, PlanStep, Section } from '../models/workspace';

// Pure helpers for editing sections over an ordered list of step keys.
// A section covers the inclusive key range [fromKey, toKey]; sections never overlap.

export type Range = [number, number];

export const newSectionId = (): string => `sec-${Math.random().toString(36).slice(2, 8)}`;

export function rangeOf(order: string[], s: Pick<Section, 'fromKey' | 'toKey'>): Range | null {
  const a = order.indexOf(s.fromKey);
  const b = order.indexOf(s.toKey);
  if (a < 0 || b < 0) return null;
  return a <= b ? [a, b] : [b, a];
}

/** Valid sections only, sorted by position, overlaps dropped. */
export function normalizeSections(order: string[], sections: Section[]): Section[] {
  const withRange = sections
    .map(s => ({ s, r: rangeOf(order, s) }))
    .filter((x): x is { s: Section; r: Range } => !!x.r)
    .sort((a, b) => a.r[0] - b.r[0]);
  const result: Section[] = [];
  let lastEnd = -1;
  for (const { s, r } of withRange) {
    if (r[0] <= lastEnd) continue;
    result.push({ ...s, fromKey: order[r[0]], toKey: order[r[1]] });
    lastEnd = r[1];
  }
  return result;
}

/**
 * Places `section` over `range`; other sections overlapping it are trimmed (or
 * split in two when the new range sits strictly inside them).
 */
export function placeSection(order: string[], sections: Section[], section: Omit<Section, 'fromKey' | 'toKey'>, range: Range): Section[] {
  const [from, to] = range[0] <= range[1] ? range : [range[1], range[0]];
  const out: Section[] = [];
  for (const s of normalizeSections(order, sections)) {
    if (s.id === section.id) continue;
    const [a, b] = rangeOf(order, s)!;
    if (b < from || a > to) {
      out.push(s);
      continue;
    }
    if (a < from) out.push({ ...s, fromKey: order[a], toKey: order[from - 1] });
    if (b > to) out.push({ ...s, id: a < from ? newSectionId() : s.id, fromKey: order[to + 1], toKey: order[b] });
  }
  out.push({ ...section, fromKey: order[from], toKey: order[to] });
  return normalizeSections(order, out);
}

export function updateSection(sections: Section[], id: string, patch: Partial<Section>): Section[] {
  return sections.map(s => (s.id === id ? { ...s, ...patch } : s));
}

export function removeSection(sections: Section[], id: string): Section[] {
  return sections.filter(s => s.id !== id);
}

/** Moves one edge of a section by `delta` steps (neighbours are trimmed). */
export function resizeSection(order: string[], sections: Section[], id: string, edge: 'start' | 'end', delta: number): Section[] {
  const s = sections.find(x => x.id === id);
  const r = s && rangeOf(order, s);
  if (!s || !r) return sections;
  let [a, b] = r;
  if (edge === 'start') a = Math.min(b, Math.max(0, a + delta));
  else b = Math.max(a, Math.min(order.length - 1, b + delta));
  return placeSection(order, sections, s, [a, b]);
}

/** Binds a plan step to `range`: reuses a section with exactly that range, unbinds the step elsewhere. */
export function assignPlanStep(order: string[], sections: Section[], step: PlanStep, range: Range): Section[] {
  const unbound = sections.map(s => (s.planStepId === step.id ? { ...s, planStepId: undefined } : s));
  const [from, to] = range[0] <= range[1] ? range : [range[1], range[0]];
  const exact = unbound.find(s => {
    const r = rangeOf(order, s);
    return r && r[0] === from && r[1] === to;
  });
  const base = exact ?? { id: newSectionId() };
  return placeSection(order, unbound, { ...base, keyword: step.keyword, title: step.text, planStepId: step.id }, [from, to]);
}

export function flattenPlan(plan: Plan | null): (PlanStep & { scenario: string })[] {
  return plan ? plan.scenarios.flatMap(sc => sc.steps.map(st => ({ ...st, scenario: sc.name }))) : [];
}

/** Drag payload types: a Gherkin step id / a narrative fragment id dropped onto recorded steps. */
export const PLAN_STEP_MIME = 'application/x-thoth-plan-step';
export const PLAN_FRAGMENT_MIME = 'application/x-thoth-plan-fragment';

/** Section title derived from a fragment's quote (one line, shortened). */
export function fragmentTitle(quote: string, max = 80): string {
  const text = (quote ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '\u2026' : text;
}

/** Binds a narrative fragment to `range`: reuses a section with exactly that range, unbinds the fragment elsewhere. */
export function assignFragment(
  order: string[],
  sections: Section[],
  fragment: Pick<PlanFragment, 'id' | 'quote'>,
  range: Range,
  keyword = 'When'
): Section[] {
  const unbound = sections.map(s => (s.planFragmentId === fragment.id ? { ...s, planFragmentId: undefined } : s));
  const [from, to] = range[0] <= range[1] ? range : [range[1], range[0]];
  const exact = unbound.find(s => {
    const r = rangeOf(order, s);
    return r && r[0] === from && r[1] === to;
  });
  const base = exact ?? { id: newSectionId(), keyword };
  return placeSection(order, unbound, { ...base, title: exact?.title || fragmentTitle(fragment.quote), planFragmentId: fragment.id }, [from, to]);
}

/** Colors that tell sections apart (fragment highlights use the color of the section bound to them). */
export const SECTION_PALETTE = ['#7c8bff', '#3ecf8e', '#e5b454', '#f2555a', '#4cc3e0', '#c879ff', '#ff8f5a', '#9ad14b'];

export function sectionColors(order: string[], sections: Section[]): Map<string, string> {
  return new Map(normalizeSections(order, sections).map((s, i) => [s.id, SECTION_PALETTE[i % SECTION_PALETTE.length]]));
}

/** Fragment id -> color of the first section bound to it. */
export function fragmentColors(order: string[], sections: Section[]): Record<string, string> {
  const colors = sectionColors(order, sections);
  const out: Record<string, string> = {};
  for (const s of normalizeSections(order, sections)) {
    if (s.planFragmentId && !out[s.planFragmentId]) out[s.planFragmentId] = colors.get(s.id)!;
  }
  return out;
}

/** Fragment quote/context for narrative[start, end), as the backend stores it (32 chars of context). */
export function makeFragment(narrative: string, start: number, end: number, id: string): PlanFragment | null {
  let s = Math.max(0, Math.min(start, end));
  let e = Math.min(narrative.length, Math.max(start, end));
  while (s < e && /\s/.test(narrative[s])) s++;
  while (e > s && /\s/.test(narrative[e - 1])) e--;
  if (e <= s) return null;
  return { id, quote: narrative.slice(s, e), prefix: narrative.slice(Math.max(0, s - 32), s), suffix: narrative.slice(e, e + 32), start: s, end: e, match: 'exact', orphaned: false };
}

export function nextFragmentId(fragments: { id: string }[]): string {
  const max = Math.max(0, ...fragments.map(f => Number(/^f(\d+)$/.exec(f.id)?.[1] ?? 0)));
  return `f${max + 1}`;
}
