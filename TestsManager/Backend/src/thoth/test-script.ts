import {
    Marker,
    formatMarker,
    isScriptReference,
    normalizeKeyword,
    normalizeNotes,
    noteLines,
    parseMarker,
    parseNoteLine,
    scriptRefMarker,
    sectionBeginMarker,
    sectionEndMarker,
    snippetBeginMarker,
    snippetEndMarker
} from './markers';

// Round-trip model of a generated test script.
//
//   <head>      everything up to and including the test function's `def` line
//   <items>     the function body split at step/script/snippet markers
//   <sections>  ranges of items wrapped by `# thoth:section` / `# thoth:end-section`
//   <tail>      everything after the function body (e.g. the __main__ block)
//
// Each item keeps its raw lines (marker + code), so hand-written code inside a
// step survives re-serialization. Limitations: code written between a section
// marker and the next step marker is attached to the preceding item (or to a
// leading "code" item), and section markers are re-emitted at the body indent.
// Overlapping/nested sections in a file are flattened (later ones dropped).
// Section notes (`# thoth:note id=<section> | ..`) belong to the open section with
// that id and are re-emitted right after its opening marker; note lines for a
// section that is not open are kept as ordinary code.

export type ScriptItemKind = 'code' | 'step' | 'script' | 'snippet';

export interface ScriptItem {
    kind: ScriptItemKind;
    marker: Marker | null;
    lines: string[];
}

export interface ScriptSection {
    id: string;
    keyword: string;
    title?: string;
    planStep?: string;
    planFragment?: string;
    /** Free multi-line context for people and the AI. */
    notes?: string;
    /** Inclusive item indices. */
    from: number;
    to: number;
}

export interface ParsedTest {
    header: Record<string, string> | null;
    headerIndex: number;
    head: string[];
    items: ScriptItem[];
    sections: ScriptSection[];
    tail: string[];
    indent: string;
    eol: string;
}

const HEADER_ATTR_ORDER = ['id', 'name', 'description', 'recorded', 'plan'];
const BODY_MARKERS = new Set(['step', 'script', 'snippet', 'section', 'end-section']);

function itemKindOf(marker: Marker | null): ScriptItemKind | null {
    if (!marker) return null;
    if (marker.kind === 'step') return 'step';
    if (isScriptReference(marker)) return 'script';
    if (marker.kind === 'snippet' && marker.args[0] === 'begin') return 'snippet';
    return null;
}

export function parseTestScript(content: string): ParsedTest {
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content.replace(/\r\n/g, '\n').split('\n');

    let headerIndex = -1;
    let header: Record<string, string> | null = null;
    for (let i = 0; i < Math.min(lines.length, 8); i++) {
        const m = parseMarker(lines[i]);
        if (m?.kind === 'test') {
            headerIndex = i;
            header = { ...m.attrs };
            break;
        }
    }

    const empty = (): ParsedTest => ({ header, headerIndex, head: lines, items: [], sections: [], tail: [], indent: '    ', eol });

    const firstMarker = lines.findIndex((l, i) => i !== headerIndex && BODY_MARKERS.has(parseMarker(l)?.kind ?? ''));
    if (firstMarker < 0) return empty();
    let defIndex = firstMarker;
    while (defIndex >= 0 && !/^def\s+\w+\s*\(/.test(lines[defIndex])) defIndex--;
    if (defIndex < 0) return empty();

    let end = defIndex + 1;
    while (end < lines.length && (lines[end].trim() === '' || /^\s/.test(lines[end]))) end++;
    while (end > defIndex + 1 && lines[end - 1].trim() === '') end--;

    const body = lines.slice(defIndex + 1, end);
    const indent = /^(\s*)/.exec(body.find(l => l.trim() !== '') ?? '    ')![1] || '    ';

    const items: ScriptItem[] = [];
    const open: { id: string; attrs: Record<string, string>; from: number; notes: string[] }[] = [];
    const sections: ScriptSection[] = [];
    let current: ScriptItem | null = null;
    let inSnippet = false;

    const close = (entry: { id: string; attrs: Record<string, string>; from: number; notes: string[] }) => {
        const to = items.length - 1;
        if (to >= entry.from) {
            sections.push({
                id: entry.id,
                keyword: normalizeKeyword(entry.attrs['keyword']),
                title: entry.attrs['title'] || undefined,
                planStep: entry.attrs['plan-step'] || undefined,
                ...(entry.attrs['plan-fragment'] ? { planFragment: entry.attrs['plan-fragment'] } : {}),
                ...(entry.notes.length ? { notes: entry.notes.join('\n') } : {}),
                from: entry.from,
                to
            });
        }
    };

    body.forEach((line, i) => {
        const marker = parseMarker(line);
        if (inSnippet) {
            current!.lines.push(line);
            if (marker?.kind === 'snippet' && marker.args[0] === 'end') inSnippet = false;
            return;
        }
        if (marker?.kind === 'section') {
            open.push({ id: marker.attrs['id'] || `section-${i}`, attrs: marker.attrs, from: items.length, notes: [] });
            return;
        }
        if (marker?.kind === 'note') {
            const note = parseNoteLine(line);
            const owner = note ? open.find(o => o.id === note.id) : undefined;
            if (note && owner) {
                owner.notes.push(note.text);
                return;
            }
        }
        if (marker?.kind === 'end-section') {
            const idx = marker.attrs['id'] ? open.findIndex(o => o.id === marker.attrs['id']) : open.length - 1;
            if (idx >= 0) close(open.splice(idx, 1)[0]);
            return;
        }
        const kind = itemKindOf(marker);
        if (kind) {
            current = { kind, marker, lines: [line] };
            items.push(current);
            if (kind === 'snippet') inSnippet = true;
            return;
        }
        if (!current) {
            current = { kind: 'code', marker: null, lines: [] };
            items.push(current);
        }
        current.lines.push(line);
    });
    open.forEach(close);

    return {
        header,
        headerIndex,
        head: lines.slice(0, defIndex + 1),
        items,
        sections: normalizeSections(sections, items.length),
        tail: lines.slice(end),
        indent,
        eol
    };
}

/** Sorted, in-range, non-overlapping sections (later overlapping ones dropped). */
export function normalizeSections(sections: ScriptSection[], itemCount: number): ScriptSection[] {
    const result: ScriptSection[] = [];
    const ids = new Set<string>();
    [...sections]
        .filter(s => Number.isInteger(s.from) && Number.isInteger(s.to) && s.from >= 0 && s.to >= s.from && s.to < itemCount)
        .sort((a, b) => a.from - b.from || a.to - b.to)
        .forEach(s => {
            const prev = result[result.length - 1];
            if (prev && s.from <= prev.to) return;
            if (!s.id || ids.has(s.id)) return;
            ids.add(s.id);
            result.push(s);
        });
    return result;
}

/** Body lines: items with section markers wrapped around their ranges. */
export function renderItems(items: Pick<ScriptItem, 'lines'>[], sections: ScriptSection[], indent: string): string[] {
    const out: string[] = [];
    const valid = normalizeSections(sections, items.length);
    items.forEach((item, i) => {
        valid.filter(s => s.from === i).forEach(s => {
            out.push(indent + sectionBeginMarker({ id: s.id, keyword: s.keyword, title: s.title, planStep: s.planStep, planFragment: s.planFragment }));
            noteLines(s.id, s.notes).forEach(l => out.push(indent + l));
        });
        out.push(...item.lines);
        valid.filter(s => s.to === i).reverse().forEach(s => out.push(indent + sectionEndMarker(s.id)));
    });
    return out;
}

export function serializeTestScript(parsed: ParsedTest): string {
    const head = [...parsed.head];
    const original = parsed.headerIndex >= 0 ? parseMarker(head[parsed.headerIndex])?.attrs ?? {} : {};
    const changed = !!parsed.header && JSON.stringify(original) !== JSON.stringify(parsed.header);
    if (parsed.header && parsed.headerIndex >= 0 && changed) {
        const ordered: Record<string, string> = {};
        HEADER_ATTR_ORDER.forEach(k => { if (parsed.header![k] !== undefined) ordered[k] = parsed.header![k]; });
        Object.keys(parsed.header).forEach(k => { if (!(k in ordered)) ordered[k] = parsed.header![k]; });
        head[parsed.headerIndex] = formatMarker('test', ordered);
    }
    const body = parsed.items.length ? renderItems(parsed.items, parsed.sections, parsed.indent) : [];
    // A test function whose steps were all removed still needs a body.
    if (!body.length && /^def\s+\w+\s*\(/.test(head[head.length - 1] ?? '')) body.push(parsed.indent + 'pass');
    return [...head, ...body, ...parsed.tail].join(parsed.eol);
}

// ---------------------------------------------------------------------------
// API view: items keyed by position, sections keyed by item keys
// ---------------------------------------------------------------------------

export interface StructureItem {
    key: string;
    kind: ScriptItemKind;
    /** Step type (navigation, click, fill, ...) for steps. */
    type?: string;
    n?: number;
    label?: string;
    ref?: string;
    /** Code lines without markers, dedented. */
    code: string[];
    /** Baseline images the code refers to (thot-relative), when the test's folder is known. */
    images?: string[];
}

export interface StructureSection {
    id: string;
    keyword: string;
    title?: string;
    planStepId?: string;
    planFragmentId?: string;
    notes?: string;
    fromKey: string;
    toKey: string;
}

export interface TestStructure {
    plan: string | null;
    items: StructureItem[];
    sections: StructureSection[];
}

const itemKey = (index: number) => `i${index}`;

/** An item's code lines without markers, dedented, trailing blank lines dropped. */
function itemCode(item: ScriptItem, indent: string): string[] {
    const dedent = (line: string) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart());
    const code = item.lines.filter(l => !parseMarker(l)).map(dedent);
    while (code.length && code[code.length - 1].trim() === '') code.pop();
    return code;
}

/** `os.path.join(BASE_DIR, "x/baselines/y.png")` references → thot-relative paths (baseDir = test folder). */
function imagesOf(code: string[], baseDir: string): string[] {
    const found: string[] = [];
    for (const line of code) {
        for (const m of line.matchAll(/BASE_DIR,\s*"([^"]+\.png)"/g)) {
            const rel = [baseDir, m[1]].filter(Boolean).join('/');
            if (!rel.split('/').includes('..') && !found.includes(rel)) found.push(rel);
        }
    }
    return found;
}

export function describeStructure(parsed: ParsedTest, baseDir?: string): TestStructure {
    const items = parsed.items.map((item, index): StructureItem => {
        const code = itemCode(item, parsed.indent);
        const attrs = item.marker?.attrs ?? {};
        return {
            key: itemKey(index),
            kind: item.kind,
            type: item.kind === 'step' ? attrs['type'] || 'step' : undefined,
            n: item.kind === 'step' && attrs['n'] ? Number(attrs['n']) : undefined,
            label: attrs['label'] || undefined,
            ref: item.kind === 'script' ? attrs['ref'] : undefined,
            code,
            images: baseDir !== undefined ? imagesOf(code, baseDir) : undefined
        };
    });
    return {
        plan: parsed.header?.['plan'] || null,
        items,
        sections: parsed.sections.map(s => ({
            id: s.id,
            keyword: s.keyword,
            title: s.title,
            planStepId: s.planStep,
            ...(s.planFragment ? { planFragmentId: s.planFragment } : {}),
            ...(s.notes ? { notes: s.notes } : {}),
            fromKey: itemKey(s.from),
            toKey: itemKey(s.to)
        }))
    };
}

/**
 * One entry of an edited item list (edit mode), in the new order. `key` is an existing
 * item key ("i3") or a new client key for an `insert`. Items not listed are deleted.
 */
export interface StructureEditItem {
    key: string;
    /** Replacement code (dedented) for step / snippet / code items; omitted = unchanged. */
    code?: string[];
    insert?: { kind: 'snippet' | 'script'; label?: string; code?: string; ref?: string };
}

const newInsertId = () => Math.random().toString(36).slice(2, 10);
const indentLines = (code: string[], indent: string) => code.map(l => (l.trim() === '' ? '' : indent + l));

function insertItem(insert: NonNullable<StructureEditItem['insert']>, indent: string): ScriptItem {
    const id = newInsertId();
    const label = insert.label?.replace(/\s+/g, ' ').trim() || undefined;
    if (insert.kind === 'script') {
        const ref = String(insert.ref ?? '').replace(/\\/g, '/').trim();
        if (!/^[\w./ -]+\.py$/.test(ref) || ref.split('/').includes('..')) throw new Error(`Invalid script reference: ${ref}`);
        const markerLine = scriptRefMarker(ref, id, label);
        return {
            kind: 'script',
            marker: parseMarker(markerLine),
            lines: [indent + markerLine, `${indent}run_script(page, os.path.join(THOT_DIR or BASE_DIR, ${JSON.stringify(ref)}))`]
        };
    }
    const code = (insert.code ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
    const markerLine = snippetBeginMarker(id, label);
    return {
        kind: 'snippet',
        marker: parseMarker(markerLine),
        lines: [indent + markerLine, ...indentLines(code ? code.split('\n') : ['pass'], indent), indent + snippetEndMarker(id)]
    };
}

function withCode(item: ScriptItem, code: string[], indent: string): ScriptItem {
    const body = indentLines(code.length ? code : ['pass'], indent);
    switch (item.kind) {
        case 'step':
            return { ...item, lines: [item.lines[0], ...body] };
        case 'snippet': {
            const end = item.lines.length - 1;
            const closes = parseMarker(item.lines[end])?.kind === 'snippet';
            return { ...item, lines: [item.lines[0], ...body, ...(closes ? [item.lines[end]] : [])] };
        }
        case 'code':
            return { ...item, lines: indentLines(code, indent) };
        default:
            return item; // script references are not edited as code
    }
}

/**
 * Rebuilds the item list from an edited order (reorder / delete / insert / code changes)
 * and renumbers step markers. Returns the new items and each listed key's new index.
 */
export function applyItemEdits(parsed: ParsedTest, edits: StructureEditItem[]): { items: ScriptItem[]; indexOf: Map<string, number> } {
    const byKey = new Map(parsed.items.map((item, i) => [itemKey(i), item]));
    const used = new Set<string>();
    const items: ScriptItem[] = [];
    const indexOf = new Map<string, number>();
    for (const edit of edits ?? []) {
        const key = String(edit?.key ?? '');
        if (!key || indexOf.has(key)) continue;
        let item: ScriptItem | undefined;
        if (edit.insert) {
            item = insertItem(edit.insert, parsed.indent);
        } else if (byKey.has(key) && !used.has(key)) {
            used.add(key);
            item = byKey.get(key)!;
            if (Array.isArray(edit.code)) {
                const code = edit.code.map(l => String(l).replace(/\s+$/, ''));
                if (JSON.stringify(code) !== JSON.stringify(itemCode(item, parsed.indent))) item = withCode(item, code, parsed.indent);
            }
        }
        if (!item) continue;
        indexOf.set(key, items.length);
        items.push(item);
    }

    // Steps are numbered in file order.
    let n = 0;
    const renumbered = items.map(item => {
        if (item.kind !== 'step' || !item.marker) return item;
        n++;
        if (Number(item.marker.attrs['n']) === n) return item;
        const lead = /^(\s*)/.exec(item.lines[0])![1];
        const marker = { ...item.marker, attrs: { ...item.marker.attrs, n: String(n) } };
        return { ...item, marker, lines: [lead + formatMarker('step', marker.attrs, marker.args), ...item.lines.slice(1)] };
    });
    return { items: renumbered, indexOf };
}

/**
 * Applies an edited plan binding + sections (keyed by item keys) to a parsed test.
 * With `items` (edit mode) the item list is rebuilt first; section keys then refer to the edit keys.
 */
export function applyStructure(
    parsed: ParsedTest,
    update: { plan?: string | null; sections: StructureSection[]; items?: StructureEditItem[] }
): ParsedTest {
    let items = parsed.items;
    let indexOf = (key: string) => (/^i(\d+)$/.test(key ?? '') ? Number(key.slice(1)) : -1);
    if (Array.isArray(update.items)) {
        const edited = applyItemEdits(parsed, update.items);
        items = edited.items;
        indexOf = (key: string) => edited.indexOf.get(key) ?? -1;
    }
    const sections: ScriptSection[] = (update.sections ?? []).map(s => {
        const [a, b] = [indexOf(s.fromKey), indexOf(s.toKey)];
        return {
            id: String(s.id ?? '').replace(/[^A-Za-z0-9_-]/g, '') || Math.random().toString(36).slice(2, 10),
            keyword: normalizeKeyword(s.keyword),
            title: s.title?.toString().replace(/\s+/g, ' ').trim() || undefined,
            planStep: s.planStepId?.toString().replace(/[^A-Za-z0-9_-]/g, '') || undefined,
            planFragment: s.planFragmentId?.toString().replace(/[^A-Za-z0-9_-]/g, '') || undefined,
            notes: normalizeNotes(s.notes),
            from: Math.min(a, b) < 0 ? -1 : Math.min(a, b),
            to: Math.max(a, b)
        };
    });

    const header = parsed.header ? { ...parsed.header } : null;
    if (header && update.plan !== undefined) {
        if (update.plan) header['plan'] = update.plan;
        else delete header['plan'];
    }
    return { ...parsed, header, items, sections: normalizeSections(sections, items.length) };
}
