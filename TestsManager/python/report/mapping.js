// Pure helpers of the Thoth report runner (unit-tested in test/mapping.test.js):
// pytest collection output -> tests, live step events -> Playwright test.steps,
// a Python result.json -> report attachments and errors.
'use strict';

const path = require('path');

/** `tests/a/b.py::test_x[param]` lines of `pytest --collect-only -q`. */
function parseCollect(stdout) {
    const tests = [];
    for (const raw of String(stdout || '').split(/\r?\n/)) {
        const line = raw.trim();
        const match = /^(.+?\.py)::(\S.*)$/.exec(line);
        if (!match) continue;
        tests.push({ nodeid: line, file: match[1].replace(/\\/g, '/'), name: match[2] });
    }
    return tests;
}

/** Display name from a Thoth test header (`# thoth:test ... name="Checkout"`), if any. */
function headerName(source) {
    const first = String(source || '').split(/\r?\n/, 1)[0];
    if (!/^#\s*thoth:test\b/.test(first)) return null;
    const match = /\bname=("(?:[^"\\]|\\.)*"|\S+)/.exec(first);
    if (!match) return null;
    try {
        return match[1].startsWith('"') ? JSON.parse(match[1]) : match[1];
    } catch {
        return match[1].replace(/^"|"$/g, '');
    }
}

/** Collected tests grouped by file; a file's only test is titled with the Thoth test name. */
function groupByFile(tests, readSource = () => '') {
    const files = new Map();
    for (const t of tests) {
        if (!files.has(t.file)) files.set(t.file, []);
        files.get(t.file).push({ ...t });
    }
    for (const [file, list] of files) {
        const name = list.length === 1 ? headerName(readSource(file)) : null;
        list.forEach(t => (t.title = name || t.name));
    }
    return files;
}

const slug = text => String(text).replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 100) || 'test';

const MAX_TRACEBACK = 6000;

/**
 * Error carrying Python's message and traceback. The HTML report shows only an error's message
 * (and JavaScript `at` frames), so the traceback goes into the message; the stack is the same
 * text, so no runner code is shown.
 */
function pythonError(message, traceback) {
    let text = message || 'Test failed';
    const tb = String(traceback || '').trimEnd();
    if (tb) text += `\n\n${tb.length > MAX_TRACEBACK ? '…' + tb.slice(-MAX_TRACEBACK) : tb}`;
    const error = new Error(text);
    error.stack = text;
    return error;
}

/** The Error for a failed / errored Python result. */
function resultError(result) {
    const where = result.phase && result.phase !== 'call' ? ` (in ${result.phase})` : '';
    const message = ((result.error && result.error.message) || `Test ${result.status}`) + where;
    return pythonError(message, result.error && result.error.traceback);
}

const titleOfCheck = check => check.title || `${check.passed ? '✓' : '✗'} ${check.kind} · ${check.name}.png`;

/**
 * Mirrors the Python progress events as nested Playwright steps:
 * start/end -> test.step, check -> a (failing or passing) child step.
 * `next()` resolves to the next event, or null when there are no more; `step(title, body, event)`
 * is test.step. Throws (from inside the failing step) the first Python failure.
 */
async function replay(next, step) {
    async function group(endId) {
        for (;;) {
            const event = await next();
            if (!event || event.type === 'done') return event;
            if (event.type === 'start') {
                const last = await step(event.title || event.id, () => group(event.id), event);
                if (!last || last.type === 'done') return last;
            } else if (event.type === 'end') {
                if (event.status === 'failed') throw pythonError(event.error || 'Step failed');
                if (event.id === endId) return event;
            } else if (event.type === 'check') {
                await step(titleOfCheck(event), async () => {
                    if (!event.passed) throw pythonError(event.error || titleOfCheck(event));
                }, event);
            }
        }
    }
    await group(null);
}

/** Playwright's image-mismatch naming (<name>-expected/actual/diff.png) for failed visual checks. */
function checkAttachments(checks) {
    const out = [];
    const used = new Map();
    for (const check of checks || []) {
        const images = check.images || {};
        if (check.passed || !images.expected) continue;
        const base = check.name || 'visual';
        const count = (used.get(base) || 0) + 1;
        used.set(base, count);
        const name = count > 1 ? `${base}-${count}` : base;
        for (const kind of ['expected', 'actual', 'diff']) {
            if (images[kind]) out.push({ name: `${name}-${kind}.png`, contentType: 'image/png', path: images[kind] });
        }
        for (const kind of ['page', 'heatmap', 'compare']) {
            if (images[kind]) out.push({ name: `${name} · ${kind}.png`, contentType: 'image/png', path: images[kind] });
        }
    }
    return out;
}

/** All attachments of a Python result: visual mismatches, the trace and the raw result. */
function resultAttachments(result, resultDir) {
    const out = checkAttachments(result.checks);
    if (result.trace) out.push({ name: 'trace', contentType: 'application/zip', path: result.trace });
    if (resultDir) out.push({ name: 'thoth-result.json', contentType: 'application/json', path: path.join(resultDir, 'result.json') });
    return out;
}

/** Report folder name for a run started at `date` (sortable, file-system safe). */
function reportFolderName(date = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

/** Short per-test summary written to thoth-run.json (used by Thoth Tests Manager). */
function summarizeResult(entry, result, tracePath) {
    return {
        nodeid: entry.nodeid,
        title: entry.title || entry.name,
        file: entry.file,
        status: result ? result.status : 'error',
        duration: result ? result.duration : null,
        error: result && result.error ? result.error.message : result ? null : 'No result was written (the test process did not start or crashed).',
        trace: tracePath || null,
        checks: (result && result.checks ? result.checks : []).map(c => ({ name: c.name, kind: c.kind, passed: c.passed, score: c.score, threshold: c.threshold }))
    };
}

module.exports = {
    parseCollect,
    headerName,
    groupByFile,
    slug,
    pythonError,
    resultError,
    replay,
    checkAttachments,
    resultAttachments,
    reportFolderName,
    summarizeResult
};
