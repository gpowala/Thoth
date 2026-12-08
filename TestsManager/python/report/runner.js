// Defines one Playwright test per Python (pytest) test. Loaded by the generated spec
// stubs of run-report.js; each test runs its pytest node with THOTH_REPORT_DIR set,
// mirrors the live section/step events as test.steps, then attaches the visual
// mismatch images and the Playwright trace recorded by the Python side.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { test } = require('@playwright/test');
const { replay, resultAttachments, resultError, slug } = require('./mapping');

const POLL_MS = 25;

/** Reads JSON lines appended to `file` while the producer runs. */
class EventTail {
    constructor(file) {
        this.file = file;
        this.offset = 0;
        this.buffer = '';
        this.queue = [];
        this.waiters = [];
        this.closed = false;
        this.timer = setInterval(() => this.poll(), POLL_MS);
        try {
            // Wake up immediately on writes (polling remains the fallback).
            this.watcher = fs.watch(path.dirname(file), () => this.poll());
        } catch {
            this.watcher = null;
        }
    }

    poll() {
        let fd;
        try {
            fd = fs.openSync(this.file, 'r');
        } catch {
            return;
        }
        try {
            const size = fs.fstatSync(fd).size;
            if (size > this.offset) {
                const chunk = Buffer.alloc(size - this.offset);
                fs.readSync(fd, chunk, 0, chunk.length, this.offset);
                this.offset = size;
                this.buffer += chunk.toString('utf8');
                const lines = this.buffer.split('\n');
                this.buffer = lines.pop();
                for (const line of lines) {
                    if (!line.trim()) continue;
                    try {
                        this.push(JSON.parse(line));
                    } catch {
                        /* partial or foreign line */
                    }
                }
            }
        } finally {
            fs.closeSync(fd);
        }
    }

    push(event) {
        const waiter = this.waiters.shift();
        if (waiter) waiter(event);
        else this.queue.push(event);
    }

    /** No more events will come (the process ended): drain what is left. */
    close() {
        this.poll();
        clearInterval(this.timer);
        if (this.watcher) this.watcher.close();
        this.closed = true;
        while (this.waiters.length) this.waiters.shift()(null);
    }

    next() {
        if (this.queue.length) return Promise.resolve(this.queue.shift());
        if (this.closed) return Promise.resolve(null);
        return new Promise(resolve => this.waiters.push(resolve));
    }
}

function runPytest(entry, resultDir, options) {
    const args = ['-m', 'pytest', entry.nodeid, '-q', '--no-header', '-p', 'no:cacheprovider', '--color=no', '-rN', '--tb=short', ...(options.pytestArgs || [])];
    const child = spawn(options.python, args, {
        cwd: options.thotDir,
        windowsHide: true,
        env: {
            ...process.env,
            THOTH_REPORT_DIR: resultDir,
            THOTH_REPORT_SINGLE: '1',
            PYTHONUNBUFFERED: '1',
            PYTHONIOENCODING: 'utf-8'
        }
    });
    child.stdout.on('data', chunk => process.stdout.write(chunk));
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    return new Promise(resolve => {
        child.on('error', error => {
            process.stderr.write(`[thoth] could not start Python (${options.python}): ${error.message}\n`);
            resolve(-1);
        });
        child.on('close', code => resolve(code));
    });
}

function readResult(resultDir) {
    try {
        return JSON.parse(fs.readFileSync(path.join(resultDir, 'result.json'), 'utf8'));
    } catch {
        return null;
    }
}

/**
 * Body of the Playwright test for one pytest test. The generated stub calls
 * `test(title, testBody(entry))` itself, so the report points at the stub file.
 */
function testBody(entry) {
    const options = JSON.parse(process.env.THOTH_RUNNER_OPTIONS || '{}');
    return async ({}, testInfo) => {
        testInfo.annotations.push({ type: 'pytest', description: entry.nodeid });
        const resultDir = path.join(options.workDir, 'results', `${entry.index}-${slug(entry.nodeid)}`);
        fs.mkdirSync(resultDir, { recursive: true });
        const tail = new EventTail(path.join(resultDir, 'events.jsonl'));
        const exited = runPytest(entry, resultDir, options).finally(() => tail.close());

        let failure = null;
        try {
            await replay(() => tail.next(), (title, body, event) =>
                test.step(title, body, event && event.file && event.line ? { location: { file: event.file, line: event.line, column: 1 } } : undefined));
        } catch (error) {
            failure = error;
        }
        const code = await exited;
        const result = readResult(resultDir);

        if (result) {
            // Pushed directly (not testInfo.attach) so they don't show up as "Attach ..." steps.
            for (const attachment of resultAttachments(result, resultDir)) {
                if (fs.existsSync(attachment.path)) testInfo.attachments.push(attachment);
            }
        }
        if (!result) {
            throw failure || new Error(`pytest exited with code ${code} without a result for ${entry.nodeid}.`);
        }
        if (result.status === 'skipped') {
            testInfo.skip(true, result.skipReason || 'skipped by pytest');
            return;
        }
        if (result.status !== 'passed') {
            const error = resultError(result);
            if (failure) {
                // Same object as the failed step's error, now with Python's traceback.
                failure.message = error.message;
                failure.stack = error.stack;
                throw failure;
            }
            throw error;
        }
    };
}

module.exports = { testBody, EventTail, test };
