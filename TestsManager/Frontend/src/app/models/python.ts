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
  result?: { path?: string; artifacts?: string[] } & Record<string, unknown>;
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
  ready: boolean;
  checkedAt: string;
}
