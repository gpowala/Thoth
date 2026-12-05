/**
 * Indices of lines in `next` that are new or modified compared to `prev`
 * (lines not part of a longest common subsequence). Large inputs fall back to a
 * positional comparison to keep the cost bounded.
 */
export function changedLines(prev: string[], next: string[], maxCells = 4_000_000): number[] {
  // Trim the common prefix/suffix first; typical edits touch a small window.
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
    endPrev--;
    endNext--;
  }
  const a = prev.slice(start, endPrev);
  const b = next.slice(start, endNext);
  if (b.length === 0) return [];
  if (a.length === 0) return b.map((_, i) => start + i);

  if (a.length * b.length > maxCells) {
    return b.map((line, i) => (a[i] === line ? -1 : start + i)).filter(i => i >= 0);
  }

  // LCS table (lengths of LCS of a[i..], b[j..]).
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = a[i] === b[j]
        ? table[(i + 1) * cols + j + 1] + 1
        : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const changed: number[] = [];
  let i = 0;
  let j = 0;
  while (j < b.length) {
    if (i < a.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (i < a.length && table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      i++;
    } else {
      changed.push(start + j);
      j++;
    }
  }
  return changed;
}
