/** Vertical span [top, bottom] in which a horizontal connector segment must not run. */
export type Span = [number, number];

/**
 * Y for the horizontal part of a wrapping flow connector between `from` (bottom of the
 * previous card) and `to` (top of the next card). Blocked spans (section band borders and
 * headers) are avoided; among the free gaps the one nearest the next card wins if it is at
 * least `minGap` tall (so connectors between sections run in the gap between the bands),
 * otherwise the largest. Falls back to the plain midpoint when nothing is free.
 */
export function pickConnectorY(from: number, to: number, blocked: Span[], minGap = 6): number {
  const mid = (from + to) / 2;
  if (to <= from) return mid;
  const spans = blocked
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as Span)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  if (!spans.length) return mid;

  const gaps: Span[] = [];
  let cursor = from;
  for (const [a, b] of spans) {
    if (a > cursor) gaps.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (to > cursor) gaps.push([cursor, to]);
  if (!gaps.length) return mid;

  const size = ([a, b]: Span) => b - a;
  const nearest = [...gaps].reverse().find(g => size(g) >= minGap);
  const best = nearest ?? gaps.reduce((x, y) => (size(y) > size(x) ? y : x));
  return (best[0] + best[1]) / 2;
}

/** Spans to avoid for a section band: its top border + header, and its bottom border. */
export function bandSpans(top: number, headBottom: number, bottom: number, clearance = 5): Span[] {
  return [
    [top - clearance, headBottom + clearance],
    [bottom - clearance, bottom + clearance]
  ];
}
