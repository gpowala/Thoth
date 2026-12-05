import { v4 as uuidv4 } from 'uuid';

// Items the user inserts between recorded steps with the "+" buttons. Recorded
// events stay append-only; inserts are kept separately and anchored to an event,
// so the merged order is stable while recording continues.

export type InsertKind = 'script' | 'snippet';
export type InsertSide = 'before' | 'after';

export interface StepInsert {
    id: string;
    kind: InsertKind;
    anchorEventId: string;
    side: InsertSide;
    /** Ordering within the (anchor, side) group, ascending in timeline order. */
    order: number;
    label?: string;
    /** kind=script: path relative to thot/ (e.g. "scripts/common/login.py"). */
    scriptPath?: string;
    /** kind=snippet: inline Python. */
    code?: string;
    createdAt: string;
}

export interface InsertRequest {
    kind: InsertKind;
    /** Place next to this recorded event ... */
    anchorEventId?: string;
    /** ... or next to this existing insert. */
    relativeToInsertId?: string;
    side: InsertSide;
    label?: string;
    scriptPath?: string;
    code?: string;
}

export type TimelineItem<E> =
    | { kind: 'event'; event: E; index: number }
    | { kind: 'insert'; insert: StepInsert };

const groupOf = (inserts: StepInsert[], anchorEventId: string, side: InsertSide) =>
    inserts.filter(i => i.anchorEventId === anchorEventId && i.side === side).sort((a, b) => a.order - b.order);

/** Creates an insert positioned immediately before/after the requested step. */
export function placeInsert(existing: StepInsert[], request: InsertRequest): StepInsert {
    let anchorEventId: string;
    let side: InsertSide;
    let order: number;

    if (request.relativeToInsertId) {
        const ref = existing.find(i => i.id === request.relativeToInsertId);
        if (!ref) throw new Error('Referenced insert not found.');
        anchorEventId = ref.anchorEventId;
        side = ref.side;
        const group = groupOf(existing, anchorEventId, side);
        const pos = group.findIndex(i => i.id === ref.id);
        if (request.side === 'before') {
            const prev = group[pos - 1];
            order = prev ? (prev.order + ref.order) / 2 : ref.order - 1;
        } else {
            const next = group[pos + 1];
            order = next ? (ref.order + next.order) / 2 : ref.order + 1;
        }
    } else {
        if (!request.anchorEventId) throw new Error('anchorEventId or relativeToInsertId is required.');
        anchorEventId = request.anchorEventId;
        side = request.side;
        const group = groupOf(existing, anchorEventId, side);
        // Directly adjacent to the event: last of the "before" group, first of the "after" group.
        order = side === 'before'
            ? (group.length ? group[group.length - 1].order + 1 : 0)
            : (group.length ? group[0].order - 1 : 0);
    }

    const insert: StepInsert = {
        id: uuidv4(),
        kind: request.kind,
        anchorEventId,
        side,
        order,
        label: request.label?.trim() || undefined,
        createdAt: new Date().toISOString()
    };
    if (request.kind === 'script') {
        if (!request.scriptPath) throw new Error('scriptPath is required for script inserts.');
        insert.scriptPath = request.scriptPath.replace(/\\/g, '/');
    } else {
        insert.code = (request.code ?? '').replace(/\r\n/g, '\n');
    }
    return insert;
}

/**
 * Merges recorded events and inserts into one ordered timeline. Inserts whose
 * anchor event is unknown are appended at the end, so nothing is silently lost.
 */
export function mergeTimeline<E extends { id: string }>(events: E[], inserts: StepInsert[]): TimelineItem<E>[] {
    const timeline: TimelineItem<E>[] = [];
    const known = new Set(events.map(e => e.id));

    events.forEach((event, index) => {
        groupOf(inserts, event.id, 'before').forEach(insert => timeline.push({ kind: 'insert', insert }));
        timeline.push({ kind: 'event', event, index });
        groupOf(inserts, event.id, 'after').forEach(insert => timeline.push({ kind: 'insert', insert }));
    });

    inserts
        .filter(i => !known.has(i.anchorEventId))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.order - b.order)
        .forEach(insert => timeline.push({ kind: 'insert', insert }));

    return timeline;
}
