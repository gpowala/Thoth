export type TokenType = 'kw' | 'const' | 'builtin' | 'str' | 'num' | 'comment' | 'marker' | 'fn' | 'deco' | 'op' | 'text';

export interface Token {
  t: TokenType;
  v: string;
}

const KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except',
  'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass',
  'raise', 'return', 'try', 'while', 'with', 'yield'
]);
const CONSTANTS = new Set(['True', 'False', 'None', 'self']);
const BUILTINS = new Set(['print', 'range', 'len', 'open', 'str', 'int', 'float', 'dict', 'list', 'set', 'tuple', 'isinstance', 'callable', 'compile', 'exec', 'min', 'max', 'abs']);

// One alternation per token class; order matters (triple quotes before quotes).
const TOKEN_RE = /(#.*$)|([rRbBuUfF]{0,2}"""|[rRbBuUfF]{0,2}''')|([rRbBuUfF]{0,2}"(?:[^"\\]|\\.)*"?|[rRbBuUfF]{0,2}'(?:[^'\\]|\\.)*'?)|(@[A-Za-z_][\w.]*)|(\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([A-Za-z_]\w*)|(\s+)|([^\sA-Za-z_\d#"'@]+)/y;

/**
 * Minimal line-oriented Python highlighter (no dependencies). Tracks
 * triple-quoted strings across lines; `# thoth:` comments get their own class.
 */
export function highlightPython(source: string): Token[][] {
  const lines = (source ?? '').replace(/\r\n/g, '\n').split('\n');
  let openTriple: string | null = null;

  return lines.map(line => {
    const tokens: Token[] = [];
    const push = (t: TokenType, v: string) => {
      const last = tokens[tokens.length - 1];
      if (last && last.t === t) last.v += v;
      else if (v) tokens.push({ t, v });
    };
    let pos = 0;

    if (openTriple) {
      const end = line.indexOf(openTriple);
      if (end < 0) {
        push('str', line);
        return tokens;
      }
      push('str', line.slice(0, end + 3));
      pos = end + 3;
      openTriple = null;
    }

    let expectName: 'fn' | null = null;
    while (pos < line.length) {
      TOKEN_RE.lastIndex = pos;
      const m = TOKEN_RE.exec(line);
      if (!m) {
        push('text', line.slice(pos));
        break;
      }
      const [text, comment, triple, str, deco, num, word] = m;
      if (comment !== undefined) {
        push(/^#\s*thoth:/i.test(comment) ? 'marker' : 'comment', comment);
      } else if (triple !== undefined) {
        const quote = triple.slice(-3);
        const end = line.indexOf(quote, pos + triple.length);
        if (end < 0) {
          push('str', line.slice(pos));
          openTriple = quote;
          break;
        }
        push('str', line.slice(pos, end + 3));
        TOKEN_RE.lastIndex = end + 3;
      } else if (str !== undefined) {
        push('str', str);
      } else if (deco !== undefined) {
        push('deco', deco);
      } else if (num !== undefined) {
        push('num', num);
      } else if (word !== undefined) {
        if (expectName) {
          push(expectName, word);
          expectName = null;
        } else if (KEYWORDS.has(word)) {
          push('kw', word);
          if (word === 'def' || word === 'class') expectName = 'fn';
        } else if (CONSTANTS.has(word)) {
          push('const', word);
        } else if (BUILTINS.has(word)) {
          push('builtin', word);
        } else if (line[pos + word.length] === '(') {
          push('fn', word);
        } else {
          push('text', word);
        }
      } else if (/^\s+$/.test(text)) {
        push('text', text);
      } else {
        push('op', text);
      }
      pos = TOKEN_RE.lastIndex;
    }
    return tokens;
  });
}
