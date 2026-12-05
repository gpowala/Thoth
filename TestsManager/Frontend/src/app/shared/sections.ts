import { Plan, PlanStep, Section } from '../models/workspace';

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
