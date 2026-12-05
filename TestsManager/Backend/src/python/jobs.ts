import { ChildProcess, spawn, SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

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
    /** Extra result data (e.g. failure images for test runs). */
    result?: Record<string, unknown>;
}

const MAX_LINES = 5000;
const MAX_JOBS = 50;

/**
 * A spawned process whose output is kept (for late subscribers) and streamed as
 * `line` events; `done` fires with the summary when the process exits.
 */
export class Job extends EventEmitter {
    readonly id = uuidv4();
    readonly lines: string[] = [];
    status: JobStatus = 'running';
    exitCode: number | null = null;
    readonly startedAt = new Date();
    finishedAt?: Date;
    result?: Record<string, unknown>;
    private partial = { out: '', err: '' };
    private child?: ChildProcess;

    constructor(readonly kind: JobKind, readonly title: string) {
        super();
        this.setMaxListeners(50);
    }

    start(
        command: string,
        args: string[],
        options: SpawnOptions,
        classify: (code: number | null) => JobStatus,
        onFinish?: (job: Job) => Record<string, unknown> | undefined
    ): this {
        this.push(`$ ${[command, ...args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
        try {
            this.child = spawn(command, args, { windowsHide: true, ...options });
        } catch (error) {
            this.push(`[thoth] could not start: ${(error as Error).message}`);
            this.finish('error', null);
            return this;
        }
        this.child.stdout?.on('data', chunk => this.collect('out', chunk));
        this.child.stderr?.on('data', chunk => this.collect('err', chunk));
        this.child.on('error', error => {
            this.push(`[thoth] process error: ${error.message}`);
            this.finish('error', null);
        });
        this.child.on('close', code => {
            this.flushPartial();
            let result: Record<string, unknown> | undefined;
            try {
                result = onFinish?.(this);
            } catch (error) {
                this.push(`[thoth] post-processing failed: ${(error as Error).message}`);
            }
            this.result = result;
            this.finish(classify(code), code);
        });
        return this;
    }

    cancel(): void {
        if (this.status === 'running') this.child?.kill();
    }

    summary(): JobSummary {
        return {
            id: this.id,
            kind: this.kind,
            title: this.title,
            status: this.status,
            exitCode: this.exitCode,
            startedAt: this.startedAt.toISOString(),
            finishedAt: this.finishedAt?.toISOString(),
            durationMs: this.finishedAt ? this.finishedAt.getTime() - this.startedAt.getTime() : undefined,
            result: this.result
        };
    }

    private collect(stream: 'out' | 'err', chunk: Buffer): void {
        const text = this.partial[stream] + chunk.toString('utf8').replace(/\r\n/g, '\n');
        const parts = text.split(/\n|\r(?!\n)/);
        this.partial[stream] = parts.pop() ?? '';
        parts.forEach(line => this.push(line));
    }

    private flushPartial(): void {
        (['out', 'err'] as const).forEach(stream => {
            if (this.partial[stream]) this.push(this.partial[stream]);
            this.partial[stream] = '';
        });
    }

    private push(line: string): void {
        if (this.lines.length >= MAX_LINES) {
            if (this.lines.length === MAX_LINES) this.lines.push('[thoth] output truncated');
            return;
        }
        this.lines.push(line);
        this.emit('line', line);
    }

    private finish(status: JobStatus, code: number | null): void {
        if (this.finishedAt) return;
        this.status = status;
        this.exitCode = code;
        this.finishedAt = new Date();
        this.emit('done', this.summary());
    }
}

export class JobManager {
    private jobs = new Map<string, Job>();

    add(job: Job): Job {
        this.jobs.set(job.id, job);
        if (this.jobs.size > MAX_JOBS) {
            const oldest = [...this.jobs.values()].find(j => j.status !== 'running');
            if (oldest) this.jobs.delete(oldest.id);
        }
        return job;
    }

    get(id: string): Job | undefined {
        return this.jobs.get(id);
    }

    running(kind: JobKind): Job | undefined {
        return [...this.jobs.values()].find(j => j.kind === kind && j.status === 'running');
    }
}
