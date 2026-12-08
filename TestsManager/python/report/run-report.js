#!/usr/bin/env node
// Thoth report runner: runs recorded Python tests (pytest) through Playwright Test so
// every run produces a Playwright HTML report - steps named by the test's sections,
// visual mismatches in the Expected / Actual / Diff / Slider view, and the trace.
//
//   node run-report.js <test.py | folder> [options] [extra pytest args]
//
// Options:
//   --thot <dir>        the repository's thot/ folder (default: found from the target, marked by tests.thot)
//   --report-dir <dir>  output folder (default: <thot>/reports/<yyyy-mm-dd_hh-mm-ss>)
//   --python <exe>      Python with pytest + playwright (default: THOTH_PYTHON, then the Thoth venv)
//   --headed            show the browser (THOTH_HEADED=1)
//   --keep <n>          reports kept in <thot>/reports (default 20, THOTH_REPORT_KEEP)
//
// Exit code: 0 all passed, 1 some failed, 2 could not collect/run, 5 no tests found.
// Open the report:  npx playwright show-report "<report folder>"   (or Run > Open report in Thoth)
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { groupByFile, parseCollect, reportFolderName, slug, summarizeResult } = require('./mapping');

const log = message => console.log(`[thoth] ${message}`);

function parseArgs(argv) {
    const options = { pytestArgs: [], keep: Number(process.env.THOTH_REPORT_KEEP) || 20 };
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--') {
            options.pytestArgs = argv.slice(i + 1);
            break;
        }
        if (arg === '--thot') options.thotDir = argv[++i];
        else if (arg === '--report-dir') options.reportDir = argv[++i];
        else if (arg === '--python') options.python = argv[++i];
        else if (arg === '--keep') options.keep = Number(argv[++i]) || options.keep;
        else if (arg === '--headed') options.headed = true;
        else if ((arg === '-h' || arg === '--help') && !rest.length) options.help = true;
        else rest.push(arg);
    }
    // The first plain argument is the target; anything else goes to pytest (e.g. -k checkout).
    options.target = rest.find(a => !a.startsWith('-'));
    options.pytestArgs = [...rest.filter(a => a !== options.target), ...options.pytestArgs];
    return options;
}

function findThotDir(start) {
    let current = fs.existsSync(start) && fs.statSync(start).isFile() ? path.dirname(start) : start;
    for (;;) {
        if (fs.existsSync(path.join(current, 'tests.thot'))) return current;
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
    }
}

function defaultPython() {
    if (process.env.THOTH_PYTHON) return process.env.THOTH_PYTHON;
    const venv = process.env.THOTH_VENV || (process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Thoth', 'venv')
        : path.join(os.homedir(), '.local', 'share', 'Thoth', 'venv'));
    return process.platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');
}

function uniqueDir(root, name) {
    let dir = path.join(root, name);
    for (let n = 2; fs.existsSync(dir); n++) dir = path.join(root, `${name}-${n}`);
    return dir;
}

function prune(root, keep, current) {
    const runs = fs.readdirSync(root, { withFileTypes: true })
        .filter(d => d.isDirectory() && /^\d{4}-\d{2}-\d{2}_/.test(d.name) && path.join(root, d.name) !== current)
        .map(d => d.name)
        .sort();
    for (const name of runs.slice(0, Math.max(0, runs.length - (keep - 1)))) {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help || !options.target) {
        console.log('Usage: node run-report.js <test.py | folder> [--thot dir] [--report-dir dir] [--python exe] [--headed] [-- pytest args]');
        return options.help ? 0 : 64;
    }
    const target = path.resolve(options.target);
    if (!fs.existsSync(target)) {
        log(`Not found: ${target}`);
        return 2;
    }
    const thotDir = path.resolve(options.thotDir || findThotDir(target) || (fs.statSync(target).isFile() ? path.dirname(target) : target));
    const python = options.python || defaultPython();
    if (!fs.existsSync(python)) {
        log(`Python environment not found: ${python}. Run python\\install.bat first.`);
        return 2;
    }

    // 1. Collect the pytest tests.
    const collect = spawnSync(python, ['-m', 'pytest', '--collect-only', '-q', '-p', 'no:cacheprovider', '--color=no', target, ...options.pytestArgs], {
        cwd: thotDir, encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    const tests = parseCollect(collect.stdout);
    if (!tests.length) {
        process.stdout.write(collect.stdout || '');
        process.stderr.write(collect.stderr || '');
        log(collect.status === 5 || collect.status === 0 ? 'No tests found.' : `pytest could not collect the tests (exit code ${collect.status}).`);
        return collect.status === 5 || collect.status === 0 ? 5 : 2;
    }

    // 2. Report + work folders. reports/.gitignore keeps them out of git.
    const reportsRoot = path.join(thotDir, 'reports');
    fs.mkdirSync(reportsRoot, { recursive: true });
    if (!fs.existsSync(path.join(reportsRoot, '.gitignore'))) {
        fs.writeFileSync(path.join(reportsRoot, '.gitignore'), '# Playwright HTML reports written by Thoth\n*\n');
    }
    const reportDir = path.resolve(options.reportDir || uniqueDir(reportsRoot, reportFolderName()));
    const workDir = path.join(reportsRoot, '.work', path.basename(reportDir) + '-' + process.pid);
    fs.rmSync(workDir, { recursive: true, force: true });
    const specsDir = path.join(workDir, 'specs');

    // 3. One spec stub per Python test file, at the file's thot-relative path (so the report lists
    //    tests/checkout/checkout.py), each defining a Playwright test per pytest test.
    const runner = path.join(__dirname, 'runner.js');
    const files = groupByFile(tests, file => {
        try {
            return fs.readFileSync(path.join(thotDir, file), 'utf8');
        } catch {
            return '';
        }
    });
    const entries = [];
    for (const [file, list] of files) {
        list.forEach(t => (t.index = entries.push(t)));
        const stub = path.join(specsDir, ...file.split('/')) + '.js';
        fs.mkdirSync(path.dirname(stub), { recursive: true });
        const lines = [
            `// Generated by the Thoth report runner for ${file}`,
            `const { test, testBody } = require(${JSON.stringify(runner)});`,
            ...list.map(t => `test(${JSON.stringify(t.title)}, testBody(${JSON.stringify(t)}));`)
        ];
        fs.writeFileSync(stub, lines.join('\n') + '\n');
    }
    const title = `Thoth · ${path.basename(path.dirname(thotDir))} · ${path.relative(thotDir, target).replace(/\\/g, '/') || 'all tests'}`;
    const config = path.join(workDir, 'playwright.config.js');
    fs.writeFileSync(config, `// Generated by the Thoth report runner
module.exports = {
  testDir: ${JSON.stringify(specsDir)},
  testMatch: '**/*.py.js',
  outputDir: ${JSON.stringify(path.join(workDir, 'pw-results'))},
  workers: 1,
  timeout: 0,
  preserveOutput: 'never',
  reporter: [['list', { printSteps: true }], ['html', { outputFolder: ${JSON.stringify(reportDir)}, open: 'never', title: ${JSON.stringify(title)} }]]
};
`);

    // 4. Run Playwright Test (same Node; no browsers are launched by Node - Python drives them).
    log(`${entries.length} test(s) · report: ${reportDir}`);
    const started = Date.now();
    const cli = require.resolve('@playwright/test/cli');
    const env = {
        ...process.env,
        THOTH_RUNNER_OPTIONS: JSON.stringify({ workDir, thotDir, python, pytestArgs: options.pytestArgs }),
        PLAYWRIGHT_HTML_OPEN: 'never',
        FORCE_COLOR: '0'
    };
    if (options.headed) env.THOTH_HEADED = '1';
    const code = await new Promise(resolve => {
        const child = spawn(process.execPath, [cli, 'test', '--config', config], { cwd: workDir, env, stdio: 'inherit', windowsHide: true });
        child.on('error', error => {
            log(`could not start Playwright Test: ${error.message}`);
            resolve(2);
        });
        child.on('close', resolve);
    });

    // 5. Summary for Thoth Tests Manager (+ traces at stable paths for "Open trace").
    const summary = [];
    for (const entry of entries) {
        const dir = path.join(workDir, 'results', `${entry.index}-${slug(entry.nodeid)}`);
        let result = null;
        try {
            result = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
        } catch {
            /* no result */
        }
        let trace = null;
        if (result && result.trace && fs.existsSync(result.trace) && fs.existsSync(reportDir)) {
            trace = `traces/${entry.index}-${slug(entry.nodeid)}.zip`;
            fs.mkdirSync(path.join(reportDir, 'traces'), { recursive: true });
            fs.copyFileSync(result.trace, path.join(reportDir, ...trace.split('/')));
        }
        summary.push(summarizeResult(entry, result, trace));
    }
    const status = code === 0 ? 'passed' : summary.some(t => t.status === 'failed' || t.status === 'error') ? 'failed' : 'error';
    const run = {
        title,
        target: path.relative(thotDir, target).replace(/\\/g, '/'),
        startedAt: new Date(started).toISOString(),
        durationMs: Date.now() - started,
        status,
        report: fs.existsSync(path.join(reportDir, 'index.html')) ? 'index.html' : null,
        tests: summary
    };
    if (fs.existsSync(reportDir)) fs.writeFileSync(path.join(reportDir, 'thoth-run.json'), JSON.stringify(run, null, 2));
    fs.writeFileSync(path.join(reportsRoot, 'latest.json'), JSON.stringify({ dir: path.basename(reportDir), ...run }, null, 2));
    if (!process.env.THOTH_REPORT_KEEP_WORK) fs.rmSync(workDir, { recursive: true, force: true });
    try {
        fs.rmdirSync(path.join(reportsRoot, '.work'));
    } catch {
        /* other runs in progress */
    }
    try {
        prune(reportsRoot, options.keep, reportDir);
    } catch {
        /* best effort */
    }

    if (run.report) {
        log(`HTML report: ${path.join(reportDir, 'index.html')}`);
        log(`Open it with: npx playwright show-report "${reportDir}"`);
        console.log(`[thoth] report-dir=${reportDir}`);
    } else {
        log('No HTML report was written.');
    }
    return code === 0 || code === 1 ? code : 2;
}

main().then(code => process.exit(code), error => {
    log(`report run failed: ${error && error.stack ? error.stack : error}`);
    process.exit(2);
});
