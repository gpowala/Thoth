// Plan fragments: spans of a plan's narrative (human-written text), stored as a
// quote plus some surrounding context, like a W3C TextQuoteSelector:
//
//   # thoth:fragment id=f2 quote="adds product 42 to the cart" prefix="signs in, " suffix=" and"
//
// Positions are never stored; they are recomputed ("anchored") against the
// current narrative, so a fragment survives edits elsewhere in the text:
//   1. exact   - the quote occurs verbatim (several occurrences: best context wins)
//   2. context - prefix and suffix still bound a span similar to the quote (edited quote)
//   3. fuzzy   - the closest approximate occurrence of the quote (small edits inside it)
// Whitespace differences (re-wrapped lines) are ignored throughout. A fragment
// that cannot be found is "orphaned": it keeps its stored quote until re-anchored.

export interface PlanFragment {
    id: string;
    quote: string;
    prefix?: string;
    suffix?: string;
}

export type AnchorMethod = 'exact' | 'context' | 'fuzzy';

export interface FragmentAnchor {
    start: number;
    end: number;
    method: AnchorMethod;
}

/** A fragment with its position in the current narrative (end exclusive), or orphaned. */
export interface AnchoredFragment extends PlanFragment {
    start?: number;
    end?: number;
    match?: AnchorMethod;
    orphaned: boolean;
}

/** Characters of context stored on each side of a fragment. */
export const FRAGMENT_CONTEXT = 32;
/** Minimum similarity (0..1) for context and fuzzy matches. */
const CONTEXT_SIMILARITY = 0.5;
const FUZZY_MAX_ERROR = 0.25;
const FUZZY_MAX_PATTERN = 2000;

interface Normalized {
    text: string;
    /** For each normalized char: [start, end) in the original text. */
    starts: number[];
    ends: number[];
}

/** Collapses whitespace runs to one space, remembering where each char came from. */
function normalize(text: string): Normalized {
    const out: string[] = [];
    const starts: number[] = [];
    const ends: number[] = [];
    for (let i = 0; i < text.length; i++) {
        if (/\s/.test(text[i])) {
            let j = i;
            while (j + 1 < text.length && /\s/.test(text[j + 1])) j++;
            out.push(' ');
            starts.push(i);
            ends.push(j + 1);
            i = j;
        } else {
            out.push(text[i]);
            starts.push(i);
            ends.push(i + 1);
        }
    }
    return { text: out.join(''), starts, ends };
}

const collapse = (text: string) => (text ?? '').replace(/\s+/g, ' ');

/** Builds a fragment for narrative[start, end) (whitespace at the edges is trimmed). */
export function fragmentAt(narrative: string, start: number, end: number, id: string): PlanFragment | null {
    let s = Math.max(0, Math.min(start, end));
    let e = Math.min(narrative.length, Math.max(start, end));
    while (s < e && /\s/.test(narrative[s])) s++;
    while (e > s && /\s/.test(narrative[e - 1])) e--;
    if (e <= s) return null;
    return contextFor(narrative, s, e, id);
}

function contextFor(narrative: string, start: number, end: number, id: string): PlanFragment {
    return {
        id,
        quote: narrative.slice(start, end),
        prefix: narrative.slice(Math.max(0, start - FRAGMENT_CONTEXT), start),
        suffix: narrative.slice(end, end + FRAGMENT_CONTEXT)
    };
}

/** Finds a fragment in the narrative; null when it is orphaned. */
export function anchorFragment(narrative: string, fragment: Pick<PlanFragment, 'quote' | 'prefix' | 'suffix'>): FragmentAnchor | null {
    const norm = normalize(narrative ?? '');
    const quote = collapse(fragment.quote).trim();
    if (!quote || !norm.text) return null;
    const prefix = collapse(fragment.prefix ?? '');
    const suffix = collapse(fragment.suffix ?? '');

    const hit =
        exactMatch(norm.text, quote, prefix, suffix) ??
        contextMatch(norm.text, quote, prefix, suffix) ??
        fuzzyMatch(norm.text, quote);
    if (!hit) return null;

    // Trim whitespace at the edges, then map back to the original text.
    let [s, e] = [hit.start, hit.end];
    while (s < e && norm.text[s] === ' ') s++;
    while (e > s && norm.text[e - 1] === ' ') e--;
    if (e <= s) return null;
    return { start: norm.starts[s], end: norm.ends[e - 1], method: hit.method };
}

export function anchorFragments(narrative: string, fragments: PlanFragment[]): AnchoredFragment[] {
    return (fragments ?? []).map(f => {
        const anchor = anchorFragment(narrative, f);
        return anchor
            ? { ...f, start: anchor.start, end: anchor.end, match: anchor.method, orphaned: false }
            : { ...f, orphaned: true };
    });
}

/**
 * Re-anchors fragments and rewrites the quote/context of the ones still found from
 * the current narrative, so later edits anchor against fresh data. Orphans are kept as-is.
 */
export function refreshFragments(narrative: string, fragments: PlanFragment[]): PlanFragment[] {
    return (fragments ?? []).map(f => {
        const anchor = anchorFragment(narrative, f);
        return anchor ? contextFor(narrative, anchor.start, anchor.end, f.id) : { id: f.id, quote: f.quote, prefix: f.prefix ?? '', suffix: f.suffix ?? '' };
    });
}

// ---------------------------------------------------------------------------
// Matching stages (on normalized text)
// ---------------------------------------------------------------------------

type Hit = { start: number; end: number; method: AnchorMethod };

/** Length of the common suffix of a and b. */
function commonSuffix(a: string, b: string): number {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
}

function commonPrefix(a: string, b: string): number {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
}

function occurrences(text: string, needle: string): number[] {
    const found: number[] = [];
    if (!needle) return found;
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) found.push(i);
    return found;
}

function exactMatch(text: string, quote: string, prefix: string, suffix: string): Hit | null {
    const found = occurrences(text, quote);
    if (!found.length) return null;
    let best = found[0];
    let bestScore = -1;
    for (const i of found) {
        const score = commonSuffix(text.slice(0, i), prefix) + commonPrefix(text.slice(i + quote.length), suffix);
        if (score > bestScore) [best, bestScore] = [i, score];
    }
    return { start: best, end: best + quote.length, method: 'exact' };
}

/** The quote itself was edited: take the span still bounded by the stored prefix and suffix. */
function contextMatch(text: string, quote: string, prefix: string, suffix: string): Hit | null {
    const p = prefix.trim().length >= 3 ? prefix : '';
    const s = suffix.trim().length >= 3 ? suffix : '';
    if (!p && !s) return null;
    const startsAt = p ? occurrences(text, p).map(i => i + p.length) : [0];
    const endsAt = s ? occurrences(text, s) : [text.length];
    const maxLen = Math.max(quote.length * 2, quote.length + 40);

    let best: Hit | null = null;
    let bestSim = CONTEXT_SIMILARITY;
    for (const a of startsAt) {
        for (const b of endsAt) {
            if (b <= a || b - a > maxLen) continue;
            const sim = similarity(text.slice(a, b).toLowerCase(), quote.toLowerCase());
            if (sim >= bestSim) [best, bestSim] = [{ start: a, end: b, method: 'context' }, sim];
        }
    }
    return best;
}

/** Approximate substring search (Sellers): minimal edit distance of the quote to any span. */
function fuzzyMatch(text: string, quote: string): Hit | null {
    const m = quote.length;
    const n = text.length;
    if (m < 4 || m > FUZZY_MAX_PATTERN) return null;
    const p = quote.toLowerCase();
    const t = text.toLowerCase();

    let prev = new Int32Array(n + 1);          // cost row i-1 (row 0: free start anywhere)
    let prevStart = Int32Array.from({ length: n + 1 }, (_, j) => j);
    let cur = new Int32Array(n + 1);
    let curStart = new Int32Array(n + 1);
    for (let i = 1; i <= m; i++) {
        cur[0] = i;
        curStart[0] = 0;
        for (let j = 1; j <= n; j++) {
            const diag = prev[j - 1] + (p[i - 1] === t[j - 1] ? 0 : 1);
            const up = prev[j] + 1;      // pattern char missing in text
            const left = cur[j - 1] + 1; // extra char in text
            if (diag <= up && diag <= left) {
                cur[j] = diag;
                curStart[j] = prevStart[j - 1];
            } else if (up <= left) {
                cur[j] = up;
                curStart[j] = prevStart[j];
            } else {
                cur[j] = left;
                curStart[j] = curStart[j - 1];
            }
        }
        [prev, cur] = [cur, prev];
        [prevStart, curStart] = [curStart, prevStart];
    }

    let bestEnd = -1;
    let bestCost = Infinity;
    for (let j = 1; j <= n; j++) {
        const cost = prev[j];
        const lenDiff = Math.abs(j - prevStart[j] - m);
        const bestDiff = bestEnd < 0 ? Infinity : Math.abs(bestEnd - prevStart[bestEnd] - m);
        if (cost < bestCost || (cost === bestCost && lenDiff < bestDiff)) [bestEnd, bestCost] = [j, cost];
    }
    if (bestEnd < 0 || bestCost > Math.floor(m * FUZZY_MAX_ERROR)) return null;
    return { start: prevStart[bestEnd], end: bestEnd, method: 'fuzzy' };
}

/** 1 - normalized Levenshtein distance. */
export function similarity(a: string, b: string): number {
    if (a === b) return 1;
    const longest = Math.max(a.length, b.length);
    if (!longest) return 1;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return 1 - prev[b.length] / longest;
}
