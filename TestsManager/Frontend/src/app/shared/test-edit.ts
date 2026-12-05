import { InsertSide, Section, StructureEditItem, StructureItem } from '../models/workspace';
import { normalizeSections } from './sections';

/** An item in the test editor: a parsed item, or a new insert not yet saved. */
export interface EditItem extends StructureItem {
  /** Code was edited and must be sent with the next save. */
  codeChanged?: boolean;
  /** New script/snippet (key is a client key until the first save). */
  insert?: StructureEditItem['insert'];
}

let seq = 0;
export const newEditKey = (): string => `new-${Date.now().toString(36)}-${++seq}`;

export const keysOf = (items: EditItem[]): string[] => items.map(i => i.key);

/** Moves an item one position (delta -1 / +1); sections keep their keys (ranges follow). */
export function moveItem(items: EditItem[], key: string, delta: number): EditItem[] {
  const from = items.findIndex(i => i.key === key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= items.length) return items;
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** Inserts `item` before/after `anchorKey` (or at the end when the anchor is unknown). */
export function insertItem(items: EditItem[], anchorKey: string | null, side: InsertSide, item: EditItem): EditItem[] {
  const at = items.findIndex(i => i.key === anchorKey);
  const next = [...items];
  next.splice(at < 0 ? next.length : side === 'before' ? at : at + 1, 0, item);
  return next;
}

/** Removes an item; sections starting/ending on it shrink, sections left empty disappear. */
export function removeItem(items: EditItem[], sections: Section[], key: string): { items: EditItem[]; sections: Section[] } {
  const order = keysOf(items);
  const index = order.indexOf(key);
  if (index < 0) return { items, sections };
  const nextSections: Section[] = [];
  for (const s of normalizeSections(order, sections)) {
    let from = order.indexOf(s.fromKey);
    let to = order.indexOf(s.toKey);
    if (index < from || index > to) {
      nextSections.push(s);
      continue;
    }
    if (from === to) continue;
    if (index === from) from++;
    if (index === to) to--;
    nextSections.push({ ...s, fromKey: order[from], toKey: order[to] });
  }
  return { items: items.filter(i => i.key !== key), sections: nextSections };
}

/** Item list sent to the backend (only changed code is sent). */
export function toEditPayload(items: EditItem[]): StructureEditItem[] {
  return items.map(i => {
    if (i.insert) return { key: i.key, insert: i.insert };
    return i.codeChanged ? { key: i.key, code: i.code } : { key: i.key };
  });
}

/**
 * After a save, the backend numbers items by position ("i0", "i1", ...) in the order that
 * was sent. Re-keys the current (possibly further edited) model accordingly: saved inserts
 * become regular items, code that is unchanged since the save is no longer "changed".
 */
export function rekeyAfterSave(
  items: EditItem[],
  sections: Section[],
  sent: StructureEditItem[],
  saved: StructureItem[]
): { items: EditItem[]; sections: Section[] } {
  const map = new Map<string, string>();
  sent.forEach((s, i) => map.set(s.key, `i${i}`));
  const sentCode = new Map(sent.filter(s => s.code).map(s => [s.key, JSON.stringify(s.code)]));
  const savedByKey = new Map(saved.map(s => [s.key, s]));
  const key = (k: string) => map.get(k) ?? k;

  const nextItems = items.map(item => {
    const newKey = map.get(item.key);
    if (!newKey) return item;
    const fresh = savedByKey.get(newKey);
    const stillSame = !item.codeChanged || sentCode.get(item.key) === JSON.stringify(item.code);
    if (fresh && stillSame) return { ...fresh };
    // Edited again while saving: keep the local code, now relative to the saved item.
    return { ...item, key: newKey, insert: undefined, n: fresh?.n ?? item.n };
  });
  return {
    items: nextItems,
    sections: sections.map(s => ({ ...s, fromKey: key(s.fromKey), toKey: key(s.toKey) }))
  };
}
