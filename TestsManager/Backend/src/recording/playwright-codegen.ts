// Playwright (Python) code generator for recorded sessions.
//
// DOM steps become locator-based actions; visual steps (canvas/iframe) become
// image-anchored actions backed by an OpenCV helper library (thoth_visual.py).
// generatePlaywrightProject returns the script, the helper module, and the set
// of baseline PNG assets the visual steps reference. Structured `# thoth:`
// comments (test header, steps, inserted scripts/snippets) come from ../thoth/markers.

import {
    normalizeKeyword,
    scriptRefMarker,
    snippetBeginMarker,
    snippetEndMarker,
    stepMarker,
    testHeader
} from '../thoth/markers';
import { ScriptSection, renderItems } from '../thoth/test-script';
import { StepInsert } from './step-inserts';
import { conftestSource, libVersion, thothVisualSource } from '../thoth/python-resources';

/** A section over recorded events, as kept on a recording session. */
export interface SessionSection {
    id: string;
    keyword: string;
    title?: string;
    planStepId?: string;
    planFragmentId?: string;
    /** Free multi-line context for the section. */
    notes?: string;
    fromKey: string;
    toKey: string;
}

interface SerializedEvent {
    id: string;
    timestamp: Date | string;
    type: string;
    data: string; // JSON
}

interface Selectors {
    testId?: string | null;
    id?: string | null;
    css?: string | null;
    xpath?: string | null;
}

export interface CodegenAsset {
    relPath: string;   // e.g. "baselines/step_03.png"
    base64: string;
}

export interface CodegenProject {
    script: string;
    helper: string;
    /** pytest conftest.py providing the page fixture (used for standalone bundles). */
    conftest: string;
    assets: CodegenAsset[];
}

// Python string literal. JSON.stringify yields a valid double-quoted literal for
// our content (escapes ", \, control chars); Python accepts the same escapes.
function py(value: string): string {
    return JSON.stringify(value ?? '');
}

function pad(n: number): string {
    return String(n).padStart(3, '0');
}

// Build the `page.<locator>(...)` expression from the captured selector candidates,
// preferring the most stable: test-id > id > css > xpath.
function locatorExpr(selectors?: Selectors): string {
    if (selectors) {
        if (selectors.testId) {
            const idx = selectors.testId.indexOf('=');
            const attr = idx >= 0 ? selectors.testId.slice(0, idx) : selectors.testId;
            const value = idx >= 0 ? selectors.testId.slice(idx + 1) : '';
            if (attr === 'data-testid') {
                return `page.get_by_test_id(${py(value)})`;
            }
            return `page.locator(${py(`[${attr}="${value}"]`)})`;
        }
        if (selectors.id) return `page.locator(${py('#' + selectors.id)})`;
        if (selectors.css) return `page.locator(${py(selectors.css)})`;
        if (selectors.xpath) return `page.locator(${py('xpath=' + selectors.xpath)})`;
    }
    return 'page.locator("body")';
}

function isVisual(data: any): boolean {
    return data?.targetKind === 'visual';
}

interface StepOutput {
    lines: string[];
    asset?: CodegenAsset;
}

function stepFor(event: SerializedEvent, index: number, assetDir: string): StepOutput {
    let data: any = {};
    try {
        data = JSON.parse(event.data);
    } catch {
        data = {};
    }

    switch (event.type) {
        case 'navigation':
            if (data.navType === 'spa') {
                return { lines: [`page.wait_for_url(${py(data.url)})  # SPA navigation`] };
            }
            return { lines: [`page.goto(${py(data.url)})`] };

        case 'click':
            if (isVisual(data)) {
                const rel = `${assetDir}/step_${pad(index)}_click.png`;
                const template = data.minTrimmedClickViewBase64 || data.maxTrimmedClickViewBase64;
                if (!template) {
                    const dpr = Number(data.dpr) || 1;
                    return { lines: [`page.mouse.click(${+(data.x / dpr).toFixed(1)}, ${+(data.y / dpr).toFixed(1)})  # visual target (no template captured)`] };
                }
                // Click position (screenshot px at the recording DPR): the search starts there.
                const hint = `{"x": ${Math.round(Number(data.x) || 0)}, "y": ${Math.round(Number(data.y) || 0)}, "dpr": ${Number(data.dpr) || 1}}`;
                return {
                    lines: [`visual_click(page, os.path.join(BASE_DIR, ${py(rel)}), threshold=VISUAL_MATCH_THRESHOLD, hint=${hint})`],
                    asset: { relPath: rel, base64: template }
                };
            }
            return { lines: [`${locatorExpr(data.selectors)}.click()`] };

        case 'input': {
            if (isVisual(data)) {
                return { lines: [`page.keyboard.type(${py(data.value)})  # visual field`] };
            }
            const loc = locatorExpr(data.selectors);
            if (data.controlType === 'select') {
                return { lines: [`${loc}.select_option(${py(data.value)})`] };
            }
            if (data.controlType === 'checkbox' || data.controlType === 'radio') {
                return { lines: [`${loc}.set_checked(${data.checked ? 'True' : 'False'})`] };
            }
            return { lines: [`${loc}.fill(${py(data.value)})`] };
        }

        case 'keypress': {
            const keys: string = data.keys ?? '';
            const action = /^\[(.+?)(?: ×(\d+))?\]$/.exec(keys);
            if (action) {
                const name = action[1];
                const count = action[2] ? parseInt(action[2], 10) : 1;
                if (count > 1) {
                    return { lines: [`for _ in range(${count}): page.keyboard.press(${py(name)})`] };
                }
                return { lines: [`page.keyboard.press(${py(name)})`] };
            }
            return { lines: [`page.keyboard.type(${py(keys)})`] };
        }

        case 'scroll':
            return { lines: [`page.evaluate(${py(`window.scrollTo(${data.x || 0}, ${data.y || 0})`)})`] };

        case 'area-select': {
            const rel = `${assetDir}/step_${pad(index)}_region.png`;
            const clip = `{"x": ${data.left}, "y": ${data.top}, "width": ${data.right - data.left}, "height": ${data.bottom - data.top}}`;
            if (!data.areaSelectViewBase64) {
                return { lines: [`# visual assertion for region ${clip} (no baseline captured)`] };
            }
            return {
                lines: [`visual_assert(page, ${clip}, os.path.join(BASE_DIR, ${py(rel)}), threshold=VISUAL_STATE_THRESHOLD)`],
                asset: { relPath: rel, base64: data.areaSelectViewBase64 }
            };
        }

        default:
            return { lines: [`# unsupported event type: ${event.type}`] };
    }
}

// The OpenCV-backed runtime the generated tests import lives in
// TestsManager/python/thoth_visual.py (versioned by its `# thoth:lib` header) and
// is written into each repository's thot/lib/.
export const thothVisualVersion = (): number => libVersion(thothVisualSource());
export interface CodegenOptions {
    testName?: string;
    testId?: string;
    description?: string;
    recorded?: string;
    inserts?: StepInsert[];
    /** Sections over recorded events (fromKey/toKey are event ids). */
    sections?: SessionSection[];
    /** Bound plan, relative to thot/ (written to the test header). */
    planPath?: string;
    /** Folder (relative to the test file) holding the baseline images. */
    assetDir?: string;
}

function insertLines(insert: StepInsert): string[] {
    if (insert.kind === 'script') {
        const ref = insert.scriptPath ?? '';
        return [
            scriptRefMarker(ref, insert.id, insert.label),
            `run_script(page, os.path.join(THOT_DIR or BASE_DIR, ${py(ref)}))`
        ];
    }
    const code = (insert.code ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
    const body = code ? code.split('\n') : ['pass'];
    return [snippetBeginMarker(insert.id, insert.label), ...body, snippetEndMarker(insert.id)];
}

export function generatePlaywrightProject(events: SerializedEvent[], options: CodegenOptions | string = {}): CodegenProject {
    const opts: CodegenOptions = typeof options === 'string' ? { testName: options } : options;
    const testName = opts.testName?.trim() || 'recorded_test';
    const assetDir = (opts.assetDir || 'baselines').replace(/\\/g, '/').replace(/\/+$/, '');
    const inserts = opts.inserts ?? [];

    const INDENT = '    ';
    // Body items (one per step/insert) with the range of recorded events they
    // stand for, so sections (keyed by event ids) can be wrapped around them.
    const items: { lines: string[]; ownerFrom: number; ownerTo: number }[] = [];
    const assets: CodegenAsset[] = [];
    const pushItem = (lines: string[], ownerFrom: number, ownerTo = ownerFrom) =>
        items.push({ lines: lines.map(line => (line ? INDENT + line : '')), ownerFrom, ownerTo });
    const insertsAt = (event: SerializedEvent, side: 'before' | 'after') =>
        inserts.filter(i => i.anchorEventId === event.id && i.side === side).sort((a, b) => a.order - b.order);

    // Derive a fill from order of operations: a click on a DOM (non-visual) field
    // immediately followed by a typed text run IS a fill, so collapse the two into a
    // single `locator.fill(text)`. Visual (canvas/iframe) clicks and action-key runs
    // (e.g. [Enter]) are left as-is, as are pairs separated by an inserted step.
    const consumed = new Set<number>();
    const parseData = (e: SerializedEvent): any => { try { return JSON.parse(e.data); } catch { return {}; } };

    events.forEach((event, index) => {
        if (consumed.has(index)) {
            insertsAt(event, 'after').forEach(i => pushItem(insertLines(i), index));
            return;
        }
        insertsAt(event, 'before').forEach(i => pushItem(insertLines(i), index));

        let step: StepOutput | null = null;
        let type = event.type;
        let span = 1;
        if (event.type === 'click') {
            const clickData = parseData(event);
            const next = events[index + 1];
            const separated = next && (insertsAt(event, 'after').length > 0 || insertsAt(next, 'before').length > 0);
            if (!isVisual(clickData) && next && next.type === 'keypress' && !separated) {
                const keys: string = parseData(next).keys ?? '';
                const isActionRun = /^\[.+\]$/.test(keys);
                if (!isActionRun && keys.length > 0) {
                    step = { lines: [`${locatorExpr(clickData.selectors)}.fill(${py(keys)})`] };
                    consumed.add(index + 1);
                    type = 'fill';
                    span = 2;
                }
            }
        }
        if (!step) step = stepFor(event, index, assetDir);

        if (step.asset) {
            assets.push(step.asset);
        }
        pushItem([stepMarker(index + 1, type, span), ...step.lines], index, index + span - 1);
        insertsAt(event, 'after').forEach(i => pushItem(insertLines(i), index));
    });

    // Inserts anchored to unknown events are appended rather than dropped.
    const known = new Set(events.map(e => e.id));
    inserts
        .filter(i => !known.has(i.anchorEventId))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.order - b.order)
        .forEach(i => pushItem(insertLines(i), Infinity));

    // Sections: an item belongs to a section when any event it stands for is in range.
    const eventIndex = new Map(events.map((e, i) => [e.id, i]));
    const sections: ScriptSection[] = (opts.sections ?? []).flatMap(s => {
        const a = eventIndex.get(s.fromKey);
        const b = eventIndex.get(s.toKey);
        if (a === undefined || b === undefined) return [];
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const inside = items.map((it, i) => (it.ownerTo >= lo && it.ownerFrom <= hi ? i : -1)).filter(i => i >= 0);
        if (!inside.length) return [];
        return [{ id: s.id, keyword: normalizeKeyword(s.keyword), title: s.title?.trim() || undefined, planStep: s.planStepId || undefined, planFragment: s.planFragmentId || undefined, notes: s.notes || undefined, from: inside[0], to: inside[inside.length - 1] }];
    });

    const body = renderItems(items, sections, INDENT);
    if (body.length === 0) {
        body.push(`${INDENT}pass  # no steps recorded`);
    }

    const safeName = testName.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^(\d)/, '_$1') || 'recorded_test';
    // pytest collects test_* functions; generated names keep their readable form and get an entry point.
    const pytestEntry = /^test_/i.test(safeName)
        ? ''
        : `\n\ndef test_${safeName.toLowerCase()}(page):\n    """pytest entry point (the page fixture comes from thot/conftest.py)."""\n    ${safeName}(page)\n`;
    // Failure images go to <test dir>/thoth-results/<test stem>/ (stem = owner of the baselines folder).
    const stem = assetDir.includes('/') ? assetDir.split('/')[0] : '';
    const resultsDir = stem ? `os.path.join(BASE_DIR, "thoth-results", ${py(stem)})` : 'os.path.join(BASE_DIR, "thoth-results")';
    const header = testHeader({
        id: opts.testId || safeName,
        name: testName,
        description: opts.description?.trim() || undefined,
        recorded: opts.recorded,
        plan: opts.planPath || undefined
    });

    const script = `${header}
import os
import sys

from playwright.sync_api import sync_playwright, expect

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _find_thot_dir(start):
    """The repository's thot/ folder (marked by tests.thot), or None for standalone bundles."""
    current = start
    while True:
        if os.path.isfile(os.path.join(current, "tests.thot")):
            return current
        parent = os.path.dirname(current)
        if parent == current:
            return None
        current = parent


THOT_DIR = _find_thot_dir(BASE_DIR)
sys.path.insert(0, os.path.join(THOT_DIR, "lib") if THOT_DIR else BASE_DIR)

from thoth_visual import visual_click, wait_for_visual_state, visual_assert, run_script, set_results_dir  # noqa: E402

# Visual match tolerances (0..1). Tune per project; higher = stricter.
VISUAL_MATCH_THRESHOLD = 0.8
VISUAL_STATE_THRESHOLD = 0.95

# Failure images (actual / expected / heatmap / diff) are written here.
set_results_dir(${resultsDir})


def ${safeName}(page):
${body.join('\n')}
${pytestEntry}

if __name__ == "__main__":
    # Standalone run: python <this file>  (or: pytest <this file>)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=os.environ.get("THOTH_HEADLESS") == "1")
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        ${safeName}(page)
        browser.close()
`;

    return { script, helper: thothVisualSource(), conftest: conftestSource(), assets };
}

// Backwards-compatible: the script text only (used for the review-UI preview).
export function generatePlaywrightScript(events: SerializedEvent[], options: CodegenOptions | string = {}): string {
    return generatePlaywrightProject(events, options).script;
}
