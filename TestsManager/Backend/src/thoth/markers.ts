// Thoth structured comments ("markers").
//
// Every `# thoth:...` comment Thoth reads or writes goes through this module so
// the grammar lives in one place (Phase 3 formalizes/extends it).
//
//   # thoth:<kind> [positional ...] [key=value ...]
//
// - <kind>: lower-case word, e.g. test, script, step, snippet, lib.
// - positional args: bare words before/among the attributes (e.g. `begin`).
// - values: bare tokens ([A-Za-z0-9_./:@+-]) or JSON double-quoted strings.
//
// Markers in use:
//   test        file header of a recorded test   id name description recorded plan
//   script      header of a script file           id name description
//   script      reference inside a test body      ref id label
//   step        one recorded step                 n type [span]
//   snippet     inline Python (begin/end args)    id label
//   section     opens a Gherkin-like section      id keyword title plan-step plan-fragment
//   note        one line of a section's notes     id=<section id> | <free text>   (see noteLine)
//   end-section closes the section with that id   id
//   plan        header line of a .plan file       id source model generated
//   fragment    a narrative span in a .plan file  id quote prefix suffix   (see fragments.ts)
//   lib         generated shared library file     name version

export const MARKER_PREFIX = '# thoth:';

/** How many leading lines are searched for a file header marker. */
const HEADER_SEARCH_LINES = 8;

export interface Marker {
    kind: string;
    args: string[];
    attrs: Record<string, string>;
}

export type AttrValue = string | number | boolean | null | undefined;

const MARKER_RE = /^\s*#\s*thoth:([a-z][a-z0-9-]*)(?:\s+(.*))?$/i;
const BARE_VALUE_RE = /^[A-Za-z0-9_.\/:@+-]+$/;

export function formatValue(value: string | number | boolean): string {
    const text = String(value);
    return text.length > 0 && BARE_VALUE_RE.test(text) ? text : JSON.stringify(text);
}

export function formatMarker(kind: string, attrs: Record<string, AttrValue> = {}, args: string[] = []): string {
    const parts = [`${MARKER_PREFIX}${kind}`, ...args];
    for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === '') continue;
        parts.push(`${key}=${formatValue(value)}`);
    }
    return parts.join(' ');
}

/** Parses a single line; returns null when it is not a thoth marker. */
export function parseMarker(line: string): Marker | null {
    const match = MARKER_RE.exec(line);
    if (!match) return null;

    const marker: Marker = { kind: match[1].toLowerCase(), args: [], attrs: {} };
    const rest = match[2] ?? '';
    let i = 0;

    while (i < rest.length) {
        while (i < rest.length && /\s/.test(rest[i])) i++;
        if (i >= rest.length) break;

        const keyMatch = /^([A-Za-z_][A-Za-z0-9_-]*)=/.exec(rest.slice(i));
        if (keyMatch) {
            const key = keyMatch[1];
            i += keyMatch[0].length;
            if (rest[i] === '"') {
                const end = findStringEnd(rest, i);
                const raw = rest.slice(i, end + 1);
                try {
                    marker.attrs[key] = JSON.parse(raw);
                } catch {
                    marker.attrs[key] = raw.slice(1, -1);
                }
                i = end + 1;
            } else {
                const start = i;
                while (i < rest.length && !/\s/.test(rest[i])) i++;
                marker.attrs[key] = rest.slice(start, i);
            }
        } else {
            const start = i;
            while (i < rest.length && !/\s/.test(rest[i])) i++;
            marker.args.push(rest.slice(start, i));
        }
    }
    return marker;
}

function findStringEnd(text: string, quoteIndex: number): number {
    for (let i = quoteIndex + 1; i < text.length; i++) {
        if (text[i] === '\\') {
            i++;
        } else if (text[i] === '"') {
            return i;
        }
    }
    return text.length - 1;
}

/** All markers in a file, with 0-based line numbers. */
export function findMarkers(content: string): Array<Marker & { line: number }> {
    const result: Array<Marker & { line: number }> = [];
    content.split(/\r?\n/).forEach((line, index) => {
        const marker = parseMarker(line);
        if (marker) result.push({ ...marker, line: index });
    });
    return result;
}

/**
 * The file header: the first marker of one of `kinds` within the leading lines,
 * allowing only blank lines, comments, shebang and encoding lines before it.
 */
export function readHeader(content: string, kinds: string[] = ['test', 'script']): Marker | null {
    const lines = content.split(/\r?\n/, HEADER_SEARCH_LINES);
    for (const line of lines) {
        const marker = parseMarker(line);
        if (marker) {
            if (kinds.includes(marker.kind)) return marker;
            continue;
        }
        if (line.trim() === '' || line.trim().startsWith('#')) continue;
        break;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Typed builders
// ---------------------------------------------------------------------------

export interface TestHeader {
    id: string;
    name: string;
    description?: string;
    recorded?: string;
    /** Plan the test is bound to, relative to thot/ (e.g. "plans/checkout.plan"). */
    plan?: string;
}

/** Gherkin keywords usable for sections and plan steps. */
export const SECTION_KEYWORDS = ['Given', 'When', 'Then', 'And', 'But'] as const;
export type SectionKeyword = (typeof SECTION_KEYWORDS)[number];

/** Case-insensitive keyword normalization; `*` and unknown values map to `fallback`. */
export function normalizeKeyword(value: unknown, fallback: SectionKeyword = 'When'): SectionKeyword {
    const text = String(value ?? '').trim().toLowerCase();
    return SECTION_KEYWORDS.find(k => k.toLowerCase() === text) ?? fallback;
}

export interface SectionHeader {
    id: string;
    keyword: string;
    title?: string;
    /** Id of the bound plan step (see plan.ts), if any. */
    planStep?: string;
    /** Id of the bound narrative fragment of the plan, if any. */
    planFragment?: string;
}

export interface ScriptHeader {
    id: string;
    name: string;
    description?: string;
}

export const testHeader = (h: TestHeader): string =>
    formatMarker('test', { id: h.id, name: h.name, description: h.description, recorded: h.recorded, plan: h.plan });

/** Opens a section (Gherkin-like group of consecutive steps): `# thoth:section id=.. keyword=Given title=".." plan-step=p1`. */
export const sectionBeginMarker = (s: SectionHeader): string =>
    formatMarker('section', { id: s.id, keyword: s.keyword, title: s.title, 'plan-step': s.planStep, 'plan-fragment': s.planFragment });

// ---------------------------------------------------------------------------
// Section notes: free multi-line text, one `# thoth:note id=<section> | <line>` per line
// (the text after "| " is taken verbatim, so it is not parsed as attributes).
// ---------------------------------------------------------------------------

const NOTE_RE = /^\s*#\s*thoth:note\s+id=([A-Za-z0-9_-]+)\s*\|(.*)$/;
const MAX_NOTES = 8000;

/** Notes as stored: LF line breaks, no trailing spaces, no leading/trailing blank lines. */
export function normalizeNotes(value: unknown): string | undefined {
    const text = String(value ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(l => l.replace(/\s+$/, ''))
        .join('\n')
        .replace(/^\n+|\n+$/g, '')
        .slice(0, MAX_NOTES);
    return text.trim() ? text : undefined;
}

/** Marker lines for a section's notes (none when empty). */
export function noteLines(sectionId: string, notes: string | undefined): string[] {
    const text = normalizeNotes(notes);
    return text ? text.split('\n').map(line => `${MARKER_PREFIX}note id=${sectionId} |${line ? ' ' + line : ''}`) : [];
}

/** Parses a note line; null for anything else. */
export function parseNoteLine(line: string): { id: string; text: string } | null {
    const m = NOTE_RE.exec(line);
    if (!m) return null;
    return { id: m[1], text: m[2].startsWith(' ') ? m[2].slice(1) : m[2] };
}

/** Closes the section with the same id: `# thoth:end-section id=..`. */
export const sectionEndMarker = (id: string): string => formatMarker('end-section', { id });

/** First line of a `.plan` file: `# thoth:plan id=.. [source=ai model=.. generated=..]`. */
export const planHeader = (id: string, meta: { source?: string; model?: string; generated?: string } = {}): string =>
    formatMarker('plan', { id, source: meta.source, model: meta.model, generated: meta.generated });

/** A narrative fragment of a plan: `# thoth:fragment id=f1 quote=".." prefix=".." suffix=".."`. */
export const fragmentMarker = (f: { id: string; quote: string; prefix?: string; suffix?: string }): string =>
    formatMarker('fragment', { id: f.id, quote: f.quote, prefix: f.prefix, suffix: f.suffix });

export const scriptHeader = (h: ScriptHeader): string =>
    formatMarker('script', { id: h.id, name: h.name, description: h.description });

/** One recorded step; `n` is the 1-based number of its (first) recorded event. */
export const stepMarker = (n: number, type: string, span?: number): string =>
    formatMarker('step', { n, type, span: span && span > 1 ? span : undefined });

/** A repository script inserted (by reference) between recorded steps. */
export const scriptRefMarker = (ref: string, id?: string, label?: string): string =>
    formatMarker('script', { ref, id, label });

export const snippetBeginMarker = (id: string, label?: string): string =>
    formatMarker('snippet', { id, label }, ['begin']);

export const snippetEndMarker = (id: string): string => formatMarker('snippet', { id }, ['end']);

/** Version marker on generated shared library files (e.g. lib/thoth_visual.py). */
export const libMarker = (name: string, version: number): string => formatMarker('lib', { name, version });

export function isScriptReference(marker: Marker): boolean {
    return marker.kind === 'script' && typeof marker.attrs['ref'] === 'string';
}

// ---------------------------------------------------------------------------
// Script files: `<header>\n<python body>`
// ---------------------------------------------------------------------------

export function composeScriptFile(header: ScriptHeader, body: string): string {
    const normalized = (body ?? '').replace(/\r\n/g, '\n').replace(/^\n+/, '');
    return `${scriptHeader(header)}\n${normalized.endsWith('\n') || normalized === '' ? normalized : normalized + '\n'}`;
}

/** Splits a script file into its header marker and the Python body below it. */
export function splitScriptFile(content: string): { header: Marker | null; body: string } {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const index = lines.findIndex((line, i) => i < HEADER_SEARCH_LINES && parseMarker(line)?.kind === 'script');
    if (index < 0) {
        return { header: null, body: content };
    }
    return { header: parseMarker(lines[index]), body: lines.slice(index + 1).join('\n') };
}
