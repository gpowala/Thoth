import { changedLines } from './line-diff';
import { highlightPython } from './python-highlight';

describe('changedLines', () => {
  const lines = (s: string) => s.split('\n');

  it('reports inserted and modified lines of the new text', () => {
    expect(changedLines(lines('a\nb\nc'), lines('a\nx\nb\nc\nd'))).toEqual([1, 4]);
    expect(changedLines(lines('a\nb\nc'), lines('a\nB\nc'))).toEqual([1]);
  });

  it('ignores pure deletions and identical text', () => {
    expect(changedLines(lines('a\nb\nc'), lines('a\nc'))).toEqual([]);
    expect(changedLines(lines('a\nb'), lines('a\nb'))).toEqual([]);
  });

  it('treats everything as new when there was nothing before', () => {
    expect(changedLines([], lines('a\nb'))).toEqual([0, 1]);
  });

  it('falls back to positional comparison for very large inputs', () => {
    expect(changedLines(lines('a\nb\nc'), lines('a\nx\nc\nd'), 1)).toEqual([1, 3]);
  });
});

describe('highlightPython', () => {
  const kinds = (src: string) => highlightPython(src).map(line => line.filter(t => t.t !== 'text').map(t => `${t.t}:${t.v}`));

  it('classifies keywords, calls, strings, numbers and comments', () => {
    expect(kinds('def run(page, n=3):  # go')[0]).toEqual(['kw:def', 'fn:run', 'op:(', 'op:,', 'op:=', 'num:3', 'op:):', 'comment:# go']);
    expect(kinds('page.goto("https://x.test")')[0]).toEqual(['op:.', 'fn:goto', 'op:(', 'str:"https://x.test"', 'op:)']);
  });

  it('highlights thoth markers separately from ordinary comments', () => {
    expect(kinds('    # thoth:step n=1 type=click')[0]).toEqual(['marker:# thoth:step n=1 type=click']);
  });

  it('keeps triple-quoted strings open across lines', () => {
    const result = kinds('x = """first\nsecond # not a comment\nend""" + 1');
    expect(result[1]).toEqual(['str:second # not a comment']);
    expect(result[2]).toEqual(['str:end"""', 'op:+', 'num:1']);
  });

  it('round-trips the source text exactly', () => {
    const src = 'if True:\n    s = f\'{a}\'  # c\n    pass';
    expect(highlightPython(src).map(l => l.map(t => t.v).join('')).join('\n')).toBe(src);
  });
});
