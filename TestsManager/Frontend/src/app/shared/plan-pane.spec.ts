import { narrativeSegments } from './narrative-editor/narrative-editor.component';
import { assignFragment, fragmentColors, makeFragment, nextFragmentId } from './sections';
import { Section } from '../models/workspace';

describe('plan pane helpers', () => {
  const text = 'A customer signs in, adds product 42 and pays.';

  it('splits the narrative into highlighted runs, with the pending selection on top', () => {
    const f1 = { id: 'f1', quote: 'A customer signs in', start: 0, end: 19 };
    const orphan = { id: 'f2', quote: 'gone', orphaned: true };
    const segs = narrativeSegments(text, [f1, orphan], { f1: '#3ecf8e' }, { start: 15, end: 25 });
    expect(segs.map(s => [s.text, s.fragment ?? '', !!s.pending])).toEqual([
      ['A customer sign', 'f1', false],
      ['s in', 'f1', true],
      [', adds', '', true],
      [' product 42 and pays.', '', false]
    ]);
    expect(segs[0].color).toBe('#3ecf8e');
    expect(segs.map(s => s.text).join('')).toBe(text);
  });

  it('builds fragments with trimmed edges and 32 chars of context, and next ids', () => {
    const f = makeFragment(text, 20, 37, 'f3')!;
    expect(f.quote).toBe('adds product 42');
    expect(f.prefix).toBe('A customer signs in, ');
    expect(f.suffix).toBe(' and pays.');
    expect(makeFragment(text, 5, 5, 'x')).toBeNull();
    expect(nextFragmentId([{ id: 'f1' }, { id: 'f7' }, { id: 'zz' }])).toBe('f8');
  });

  it('binds a fragment to a step range (moving it off other sections) and colors it like its section', () => {
    const order = ['a', 'b', 'c', 'd'];
    const sections: Section[] = [{ id: 's1', keyword: 'Given', fromKey: 'a', toKey: 'a', planFragmentId: 'f1' }];
    const next = assignFragment(order, sections, { id: 'f1', quote: 'adds product 42 to the cart' }, [1, 2], 'When');
    expect(next.map(s => [s.id === 's1' ? 's1' : 'new', s.keyword, s.fromKey, s.toKey, s.planFragmentId ?? '', s.title ?? ''])).toEqual([
      ['s1', 'Given', 'a', 'a', '', ''],
      ['new', 'When', 'b', 'c', 'f1', 'adds product 42 to the cart']
    ]);
    const colors = fragmentColors(order, next);
    expect(Object.keys(colors)).toEqual(['f1']);
  });
});
