import { StepInsert } from '../models/workspace';

export type TimelineItem<E> =
  | { kind: 'event'; event: E; n: number }
  | { kind: 'insert'; insert: StepInsert };

const groupOf = (inserts: StepInsert[], anchorEventId: string, side: 'before' | 'after') =>
  inserts.filter(i => i.anchorEventId === anchorEventId && i.side === side).sort((a, b) => a.order - b.order);

/**
 * Recorded events interleaved with inserted scripts/snippets — mirrors the
 * backend's mergeTimeline (Backend/src/recording/step-inserts.ts), which the
 * code generator uses. `n` numbers recorded steps only.
 */
export function mergeTimeline<E extends { id: string }>(events: E[], inserts: StepInsert[]): TimelineItem<E>[] {
  const timeline: TimelineItem<E>[] = [];
  const known = new Set(events.map(e => e.id));

  events.forEach((event, index) => {
    groupOf(inserts, event.id, 'before').forEach(insert => timeline.push({ kind: 'insert', insert }));
    timeline.push({ kind: 'event', event, n: index + 1 });
    groupOf(inserts, event.id, 'after').forEach(insert => timeline.push({ kind: 'insert', insert }));
  });

  inserts
    .filter(i => !known.has(i.anchorEventId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.order - b.order)
    .forEach(insert => timeline.push({ kind: 'insert', insert }));

  return timeline;
}
