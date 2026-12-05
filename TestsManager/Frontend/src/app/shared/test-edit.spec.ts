import { Section, StructureItem } from '../models/workspace';
import { EditItem, insertItem, moveItem, rekeyAfterSave, removeItem, toEditPayload } from './test-edit';

const item = (key: string, extra: Partial<EditItem> = {}): EditItem => ({ key, kind: 'step', code: [`step ${key}`], ...extra });
const keys = (items: EditItem[]) => items.map(i => i.key);
const sec = (id: string, fromKey: string, toKey: string): Section => ({ id, keyword: 'When', fromKey, toKey });

describe('test edit model', () => {
  const items = ['i0', 'i1', 'i2', 'i3'].map(k => item(k));

  it('moves items one position and ignores moves past the ends', () => {
    expect(keys(moveItem(items, 'i1', 1))).toEqual(['i0', 'i2', 'i1', 'i3']);
    expect(moveItem(items, 'i0', -1)).toBe(items);
  });

  it('inserts before / after an anchor', () => {
    expect(keys(insertItem(items, 'i2', 'before', item('n')))).toEqual(['i0', 'i1', 'n', 'i2', 'i3']);
    expect(keys(insertItem(items, 'i3', 'after', item('n')))).toEqual(['i0', 'i1', 'i2', 'i3', 'n']);
  });

  it('shrinks sections around a removed item and drops emptied ones', () => {
    const sections = [sec('a', 'i0', 'i1'), sec('b', 'i2', 'i2')];
    expect(removeItem(items, sections, 'i0').sections).toEqual([sec('a', 'i1', 'i1'), sec('b', 'i2', 'i2')]);
    expect(removeItem(items, sections, 'i2').sections).toEqual([sec('a', 'i0', 'i1')]);
  });

  it('sends code only for edited items and inserts as inserts', () => {
    const edited = [item('i0'), item('i1', { codeChanged: true, code: ['x'] }), item('new-1', { kind: 'snippet', insert: { kind: 'snippet', code: 'y' } })];
    expect(toEditPayload(edited)).toEqual([{ key: 'i0' }, { key: 'i1', code: ['x'] }, { key: 'new-1', insert: { kind: 'snippet', code: 'y' } }]);
  });

  it('re-keys a model edited during a save to the saved positions', () => {
    const sent = [{ key: 'i2' }, { key: 'new-1', insert: { kind: 'snippet' as const, code: 'y' } }];
    const saved: StructureItem[] = [{ key: 'i0', kind: 'step', n: 1, code: ['step i2'] }, { key: 'i1', kind: 'snippet', code: ['y'] }];
    // While saving, the user appended another insert and grouped everything.
    const current = [item('i2'), item('new-1', { kind: 'snippet', insert: { kind: 'snippet', code: 'y' } }), item('new-2')];
    const next = rekeyAfterSave(current, [sec('s', 'i2', 'new-2')], sent, saved);
    expect(keys(next.items)).toEqual(['i0', 'i1', 'new-2']);
    expect(next.items[1].insert).toBeUndefined();
    expect(next.sections).toEqual([sec('s', 'i0', 'new-2')]);
  });
});
