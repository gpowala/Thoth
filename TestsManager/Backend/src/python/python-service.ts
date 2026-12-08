import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { ThotLayout } from '../thoth/repository-scanner';
import { pythonResourcesDir, venvDir, venvPython } from '../thoth/python-resources';
import { resolveWorkspacePath, WorkspaceError } from '../thoth/workspace-service';
import { Job, JobManager, JobStatus } from './jobs';
import { ReportRunnerStatus, newReportDir, readReport, reportRunnerStatus } from './report-service';

export const REQUIRED_PACKAGES = ['playwright', 'opencv-python', 'numpy', 'pytest'];
export const RESULTS_DIR = 'thoth-results';

export interface PythonStatus {
    python: { found: boolean; command?: string; version?: string; supported: boolean };
    venv: { path: string; python: string; present: boolean; version?: string };
    packages: Record<string, string | null>;
    browser: { path: string; chromium: boolean };
    installScript: { path: string; present: boolean };
    /** Playwright HTML report runner (python/report, needs @playwright/test installed). */
    report: ReportRunnerStatus;
    /** Everything needed to run tests is in place. */
    ready: boolean;
    checkedAt: string;
}

const run = (command: string, args: string[], timeout = 15000): Promise<string | null> =>
    new Promise(resolve => {
        try {
            execFile(command, args, { timeout, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.toString().trim()));
        } catch {
            resolve(null);
        }
    });

/** "3.11.4" -> true when >= 3.9. */
export function isSupportedPython(version: string | undefined): boolean {
    const match = /^(\d+)\.(\d+)/.exec(version ?? '');
    if (!match) return false;
    const [major, minor] = [Number(match[1]), Number(match[2])];
    return major > 3 || (major === 3 && minor >= 9);
}

const VERSION_PROBE = 'import sys; print(".".join(map(str, sys.version_info[:3])))';
const PACKAGES_PROBE =
    'import json, importlib.metadata as m\n' +
    'out = {}\n' +
    `for n in ${JSON.stringify(REQUIRED_PACKAGES)}:\n` +
    '    try: out[n] = m.version(n)\n' +
    '    except Exception: out[n] = None\n' +
    'print(json.dumps(out))';

async function findSystemPython(): Promise<{ command: string; version: string } | null> {
    const candidates: Array<[string, string[]]> = process.platform === 'win32'
        ? [['py', ['-3']], ['python', []]]
        : [['python3', []], ['python', []]];
    for (const [command, prefix] of candidates) {
        const version = await run(command, [...prefix, '-c', VERSION_PROBE]);
        if (version && /^\d+\.\d+/.test(version)) {
            return { command: [command, ...prefix].join(' '), version };
        }
    }
    return null;
}

export function playwrightBrowsersDir(): string {
    const override = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
    if (override && override !== '0') return override;
    const base = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
    return process.platform === 'win32' ? path.join(base, 'ms-playwright') : path.join(process.env.HOME || '', '.cache', 'ms-playwright');
}

export async function pythonStatus(): Promise<PythonStatus> {
    const [system, venvVersion, packagesJson] = await Promise.all([
        findSystemPython(),
        fs.existsSync(venvPython()) ? run(venvPython(), ['-c', VERSION_PROBE]) : Promise.resolve(null),
        fs.existsSync(venvPython()) ? run(venvPython(), ['-c', PACKAGES_PROBE]) : Promise.resolve(null)
    ]);

    let packages: Record<string, string | null> = Object.fromEntries(REQUIRED_PACKAGES.map(p => [p, null]));
    try {
        if (packagesJson) packages = { ...packages, ...JSON.parse(packagesJson) };
    } catch {
        /* keep nulls */
    }

    const browsersDir = playwrightBrowsersDir();
    let chromium = false;
    try {
        chromium = fs.readdirSync(browsersDir).some(name => /^chromium/i.test(name));
    } catch {
        chromium = false;
    }

    const installScript = path.join(pythonResourcesDir(), process.platform === 'win32' ? 'install.bat' : 'install.sh');
    const venvPresent = !!venvVersion;
    return {
        python: { found: !!system, command: system?.command, version: system?.version, supported: isSupportedPython(system?.version) },
        venv: { path: venvDir(), python: venvPython(), present: venvPresent, version: venvVersion ?? undefined },
        packages,
        browser: { path: browsersDir, chromium },
        installScript: { path: installScript, present: fs.existsSync(installScript) },
        report: reportRunnerStatus(),
        ready: venvPresent && Object.values(packages).every(Boolean) && chromium,
        checkedAt: new Date().toISOString()
    };
}

/** Runs install.bat (create venv, pip install, playwright install chromium) as a streamed job. */
export function startInstall(jobs: JobManager): Job {
    const existing = jobs.running('install');
    if (existing) return existing;

    const script = path.join(pythonResourcesDir(), 'install.bat');
    const job = jobs.add(new Job('install', 'Install Python environment'));
    if (!fs.existsSync(script)) {
        return job.start(process.execPath, ['-e', `console.error(${JSON.stringify(`install script not found: ${script}`)}); process.exit(2)`], {}, () => 'error');
    }
    // cmd /s /c ""script" "venv"" keeps paths with spaces intact.
    return job.start(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', `""${script}" "${venvDir()}""`],
        { cwd: pythonResourcesDir(), windowsVerbatimArguments: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } },
        code => (code === 0 ? 'passed' : 'failed')
    );
}

/** pytest exit codes: 0 all passed, 1 some failed, anything else = could not run. */
export const classifyPytest = (code: number | null): JobStatus => (code === 0 ? 'passed' : code === 1 ? 'failed' : 'error');

/** thoth-results folder a test file writes to (mirrors the generated set_results_dir call). */
export function resultsDirFor(testAbs: string): string {
    return path.join(path.dirname(testAbs), RESULTS_DIR, path.basename(testAbs, path.extname(testAbs)));
}

/** Images written under any thoth-results folder below `root` since `since`. */
export function collectArtifacts(layout: ThotLayout, root: string, since: number): string[] {
    const found: string[] = [];
    const walk = (dir: string, inResults: boolean) => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (['__pycache__', 'baselines', '.pytest_cache'].includes(entry.name)) continue;
                walk(abs, inResults || entry.name === RESULTS_DIR);
            } else if (inResults && /\.png$/i.test(entry.name)) {
                try {
                    if (fs.statSync(abs).mtimeMs >= since - 1000) found.push(abs);
                } catch {
                    /* vanished */
                }
            }
        }
    };
    walk(root, root.split(/[\\/]/).includes(RESULTS_DIR));
    return found.sort().map(abs => path.relative(layout.thotDir, abs).split(path.sep).join('/'));
}

export interface RunOptions {
    headed?: boolean;
    /** Write a Playwright HTML report (default: when the report runner is installed). */
    report?: boolean;
}

/** run-report.js exit codes: 0 passed, 1 failed, 5 no tests, anything else = could not run. */
export const classifyReportRun = (code: number | null): JobStatus => (code === 0 ? 'passed' : code === 1 ? 'failed' : 'error');

/**
 * Runs a test file (or a tests folder) as a streamed job: through the Playwright report
 * runner (HTML report + traces) when it is installed, otherwise with plain pytest.
 */
export function startTestRun(jobs: JobManager, layout: ThotLayout, relPath: string, options: RunOptions = {}): Job {
    const target = resolveWorkspacePath(layout, relPath, ['tests']);
    if (!fs.existsSync(target.abs)) {
        throw new WorkspaceError(`Test not found: ${target.rel}`, 404);
    }
    const isFile = fs.statSync(target.abs).isFile();
    if (isFile && !/\.py$/i.test(target.abs)) {
        throw new WorkspaceError('Only Python test files can be run.');
    }
    const python = venvPython();
    if (!fs.existsSync(python)) {
        throw new WorkspaceError(`Python environment not found at ${venvDir()}. Install it from the Configuration page (or run python\\install.bat).`, 409);
    }

    if (isFile) {
        // Fresh failure images for this run only.
        fs.rmSync(resultsDirFor(target.abs), { recursive: true, force: true });
    }

    const job = jobs.add(new Job('run', target.rel));
    const startedAt = job.startedAt.getTime();
    const env = {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
        THOTH_HEADED: options.headed ? '1' : '0'
    };
    const runner = reportRunnerStatus();
    if (options.report !== false && runner.installed) {
        const reportDir = newReportDir(layout, job.startedAt);
        const dir = path.basename(reportDir);
        // process.execPath: the backend's own Node (the bundled node.exe in the desktop app).
        return job.start(
            process.execPath,
            [runner.script, target.abs, '--thot', layout.thotDir, '--report-dir', reportDir, '--python', python],
            { cwd: layout.thotDir, env },
            classifyReportRun,
            () => ({
                path: target.rel,
                artifacts: collectArtifacts(layout, isFile ? resultsDirFor(target.abs) : target.abs, startedAt),
                report: readReport(layout, dir) ?? undefined
            })
        );
    }
    if (options.report !== false) {
        job.lines.push(`[thoth] HTML report unavailable: the report runner is not installed (${runner.script}). Run python\\install.bat (needs Node.js/npm).`);
    }
    return job.start(
        python,
        ['-m', 'pytest', target.abs, '-v', '-rA', '-p', 'no:cacheprovider', '--color=no'],
        { cwd: layout.thotDir, env },
        classifyPytest,
        () => ({
            path: target.rel,
            artifacts: collectArtifacts(layout, isFile ? resultsDirFor(target.abs) : target.abs, startedAt)
        })
    );
}

/** Absolute path of a run artifact image, restricted to thoth-results folders under tests/. */
export function resolveArtifact(layout: ThotLayout, relPath: string): string {
    const target = resolveWorkspacePath(layout, relPath, ['tests']);
    if (!target.rel.split('/').includes(RESULTS_DIR) || !/\.png$/i.test(target.abs)) {
        throw new WorkspaceError('Not a test result image.');
    }
    if (!fs.existsSync(target.abs)) {
        throw new WorkspaceError('Result image not found.', 404);
    }
    return target.abs;
}
