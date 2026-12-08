export type JobKind = 'run' | 'install';
export type JobStatus = 'running' | 'passed' | 'failed' | 'error';

export interface JobSummary {
  id: string;
  kind: JobKind;
  title: string;
  status: JobStatus;
  exitCode: number | null;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  result?: { path?: string; artifacts?: string[]; report?: RunReport } & Record<string, unknown>;
}

/** One test of a Playwright HTML report run (thoth-run.json). */
export interface RunReportTest {
  nodeid: string;
  title: string;
  file: string;
  status: 'passed' | 'failed' | 'error' | 'skipped' | string;
  duration: number | null;
  error: string | null;
  /** Trace zip relative to the report folder. */
  trace: string | null;
  checks: { name: string; kind: string; passed: boolean; score: number | null; threshold: number }[];
}

/** A Playwright HTML report written by a test run (thot/reports/<dir>/). */
export interface RunReport {
  dir: string;
  title?: string;
  target?: string;
  startedAt?: string;
  durationMs?: number;
  status?: string;
  /** index.html exists. */
  report: boolean;
  tests: RunReportTest[];
}

export type JobEvent =
  | { type: 'start'; summary: JobSummary }
  | { type: 'line'; line: string }
  | { type: 'done'; summary: JobSummary };

export interface PythonStatus {
  python: { found: boolean; command?: string; version?: string; supported: boolean };
  venv: { path: string; python: string; present: boolean; version?: string };
  packages: Record<string, string | null>;
  browser: { path: string; chromium: boolean };
  installScript: { path: string; present: boolean };
  /** Playwright HTML report runner (python/report). */
  report?: { script: string; installed: boolean; version?: string };
  ready: boolean;
  checkedAt: string;
}
