import fs from 'fs';
import path from 'path';
import { ThotLayout } from '../thoth/repository-scanner';
import { pythonResourcesDir } from '../thoth/python-resources';

// Playwright HTML reports: test runs go through python/report/run-report.js (Playwright
// Test drives the pytest tests), which writes <thot>/reports/<yyyy-mm-dd_hh-mm-ss>/.

export const REPORTS_DIR = 'reports';

export interface ReportRunnerStatus {
    /** run-report.js */
    script: string;
    /** @playwright/test is installed next to it (python/report/node_modules). */
    installed: boolean;
    version?: string;
}

export interface ReportTest {
    nodeid: string;
    title: string;
    file: string;
    status: string;
    duration: number | null;
    error: string | null;
    /** Trace zip relative to the report folder (traces/...). */
    trace: string | null;
    checks: { name: string; kind: string; passed: boolean; score: number | null; threshold: number }[];
}

export interface ReportSummary {
    /** Folder name under thot/reports. */
    dir: string;
    title?: string;
    target?: string;
    startedAt?: string;
    durationMs?: number;
    status?: string;
    /** index.html exists. */
    report: boolean;
    tests: ReportTest[];
}

export function reportRunnerDir(): string {
    return path.join(pythonResourcesDir(), 'report');
}

export function reportRunnerStatus(): ReportRunnerStatus {
    const dir = reportRunnerDir();
    const script = path.join(dir, 'run-report.js');
    let version: string | undefined;
    try {
        version = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', '@playwright', 'test', 'package.json'), 'utf8')).version;
    } catch {
        version = undefined;
    }
    return { script, installed: fs.existsSync(script) && !!version, version };
}

export function reportsRoot(layout: ThotLayout): string {
    return path.join(layout.thotDir, REPORTS_DIR);
}

/** Sortable folder name for a run started at `date` (same format as run-report.js). */
export function reportFolderName(date = new Date()): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

export function newReportDir(layout: ThotLayout, date = new Date()): string {
    const root = reportsRoot(layout);
    let dir = path.join(root, reportFolderName(date));
    for (let n = 2; fs.existsSync(dir); n++) dir = path.join(root, `${reportFolderName(date)}-${n}`);
    return dir;
}

/** thoth-run.json of a report folder (null when the run wrote none). */
export function readReport(layout: ThotLayout, dir: string): ReportSummary | null {
    if (!/^[\w.-]+$/.test(dir)) return null;
    const folder = path.join(reportsRoot(layout), dir);
    try {
        const run = JSON.parse(fs.readFileSync(path.join(folder, 'thoth-run.json'), 'utf8'));
        return {
            dir,
            title: run.title,
            target: run.target,
            startedAt: run.startedAt,
            durationMs: run.durationMs,
            status: run.status,
            report: fs.existsSync(path.join(folder, 'index.html')),
            tests: Array.isArray(run.tests) ? run.tests : []
        };
    } catch {
        return null;
    }
}

/**
 * Absolute path of a file inside thot/reports (report pages, data, traces), or null when
 * the path escapes the folder or does not exist. Folders resolve to their index.html.
 */
export function resolveReportFile(layout: ThotLayout, relPath: string): string | null {
    const root = path.resolve(reportsRoot(layout));
    const parts = String(relPath ?? '').split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.some(p => p === '..' || p.startsWith('.'))) return null;
    let abs = path.resolve(root, ...parts);
    if (!abs.startsWith(root + path.sep)) return null;
    try {
        if (fs.statSync(abs).isDirectory()) abs = path.join(abs, 'index.html');
        return fs.statSync(abs).isFile() ? abs : null;
    } catch {
        return null;
    }
}

/** Reports of a repository, newest first; `target` keeps runs of that test (or folder) only. */
export function listReports(layout: ThotLayout, target?: string): ReportSummary[] {
    let names: string[] = [];
    try {
        names = fs.readdirSync(reportsRoot(layout), { withFileTypes: true })
            .filter(d => d.isDirectory() && /^\d{4}-\d{2}-\d{2}_/.test(d.name))
            .map(d => d.name)
            .sort()
            .reverse();
    } catch {
        return [];
    }
    return names
        .map(name => readReport(layout, name))
        .filter((r): r is ReportSummary => !!r && (!target || r.target === target));
}
