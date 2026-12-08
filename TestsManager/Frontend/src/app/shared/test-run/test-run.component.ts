import { ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { Observable, Subscription, of } from 'rxjs';
import { JobStatus, JobSummary, PythonStatus, RunReport, RunReportTest } from '../../models/python';
import { PythonHttpService } from '../../services/python-http-service';
import { JobOutputComponent } from '../job-output/job-output.component';

export interface RunArtifact {
  path: string;
  name: string;
  kind: 'actual' | 'expected' | 'diff' | 'heatmap' | 'page' | 'other';
  url: string;
}

const ARTIFACT_ORDER: RunArtifact['kind'][] = ['expected', 'actual', 'diff', 'heatmap', 'page', 'other'];

export function toArtifact(path: string, url: string): RunArtifact {
  const name = path.split('/').pop() ?? path;
  const match = /-(actual|expected|diff|heatmap|page)\.png$/i.exec(name);
  return { path, name, kind: (match?.[1].toLowerCase() as RunArtifact['kind']) ?? 'other', url };
}

/** Visual checks of a report test: "2 visual checks · 1 failed". */
export function checksLabel(test: RunReportTest): string {
  const total = test.checks?.length ?? 0;
  if (!total) return '';
  const failed = test.checks.filter(c => !c.passed).length;
  return `${total} visual ${total === 1 ? 'check' : 'checks'}${failed ? ` · ${failed} failed` : ''}`;
}

/**
 * Runs a repository test with the Thoth Python environment (pytest) and streams the output.
 * Every run writes a Playwright HTML report (Open report / Open trace); failure images
 * written by thoth_visual (expected / actual / diff / heatmap) are shown below.
 */
@Component({
  selector: 'app-test-run',
  standalone: true,
  imports: [FormsModule, RouterLink, MatIconModule, JobOutputComponent],
  templateUrl: './test-run.component.html',
  styleUrl: './test-run.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class TestRunComponent implements OnInit, OnChanges, OnDestroy {
  @Input() repositoryId: number | null = null;
  /** thot-relative path of the test (tests/...). */
  @Input() path: string | null = null;
  /** Optional step before running (e.g. save the live recording); resolves to the path to run. */
  @Input() prepare?: () => Observable<string | null>;
  @Input() hint = 'Save the test into a repository to run it.';
  @Output() statusChange = new EventEmitter<JobStatus | null>();

  python: PythonStatus | null = null;
  pythonError = false;
  headed = false;

  job: JobSummary | null = null;
  lines: string[] = [];
  artifacts: RunArtifact[] = [];
  /** Playwright HTML report of the latest run of this test (this session's or an earlier one). */
  report: RunReport | null = null;
  reportFromEarlierRun = false;
  readonly checksLabel = checksLabel;
  preview: RunArtifact | null = null;
  starting = false;
  error: string | null = null;

  /** Page-level overlay: moved to <body> so transformed ancestors (route/card animations) don't clip it. */
  @ViewChild('lightbox') set lightbox(ref: ElementRef<HTMLElement> | undefined) {
    if (ref) document.body.appendChild(ref.nativeElement);
  }

  private pending: string[] = [];
  private flushHandle: number | null = null;
  private stream?: Subscription;

  constructor(private pythonService: PythonHttpService, private cdr: ChangeDetectorRef) {}

  ngOnInit(): void {
    this.refreshPython();
    this.loadLastReport();
  }

  /** Last report written for this test (so it can be opened after a reload). */
  private loadLastReport(): void {
    const repositoryId = this.repositoryId;
    const path = this.path;
    if (!repositoryId || !path) return;
    this.pythonService.reports(repositoryId, path, 1).subscribe({
      next: reports => {
        if (this.repositoryId !== repositoryId || this.path !== path || this.job) return;
        this.report = reports.find(r => r.report) ?? null;
        this.reportFromEarlierRun = !!this.report;
        this.cdr.markForCheck();
      },
      error: () => undefined
    });
  }

  get reportUrl(): string | null {
    return this.report && this.repositoryId ? this.pythonService.reportUrl(this.repositoryId, this.report.dir) : null;
  }

  traceUrl(test: RunReportTest): string | null {
    return this.report && this.repositoryId && test.trace ? this.pythonService.traceUrl(this.repositoryId, this.report.dir, test.trace) : null;
  }

  get reportUnavailable(): boolean {
    return !!this.python && !!this.python.report && !this.python.report.installed;
  }

  ngOnChanges(changes: SimpleChanges): void {
    const target = changes['path'] ?? changes['repositoryId'];
    if (target && !target.firstChange && target.previousValue !== target.currentValue) {
      // Another test: drop the previous run's output.
      this.stream?.unsubscribe();
      this.job = null;
      this.lines = [];
      this.pending = [];
      this.artifacts = [];
      this.report = null;
      this.error = null;
      this.preview = null;
      this.starting = false;
      this.loadLastReport();
    }
  }

  ngOnDestroy(): void {
    this.stream?.unsubscribe();
    if (this.flushHandle !== null) cancelAnimationFrame(this.flushHandle);
  }

  get status(): JobStatus | null {
    return this.job?.status ?? null;
  }

  get running(): boolean {
    return this.starting || this.status === 'running';
  }

  get canRun(): boolean {
    return !!this.repositoryId && (!!this.path || !!this.prepare) && !this.running;
  }

  refreshPython(): void {
    this.pythonService.status().subscribe({
      next: status => {
        this.python = status;
        this.pythonError = false;
        this.cdr.markForCheck();
      },
      error: () => {
        this.pythonError = true;
        this.cdr.markForCheck();
      }
    });
  }

  run(): void {
    if (!this.canRun || !this.repositoryId) return;
    const repositoryId = this.repositoryId;
    this.starting = true;
    this.error = null;
    this.preview = null;
    this.cdr.markForCheck();

    const target$: Observable<string | null> = this.prepare ? this.prepare() : of(this.path);
    target$.subscribe({
      next: path => {
        if (!path) {
          this.fail('The test has not been saved yet.');
          return;
        }
        this.pythonService.runTest(repositoryId, path, this.headed).subscribe({
          next: job => this.follow(job),
          error: err => this.fail(err?.error?.error || 'Could not start the test run.')
        });
      },
      error: err => this.fail(err?.error?.error || err?.message || 'Could not save the test before running.')
    });
  }

  cancel(): void {
    if (this.job && this.status === 'running') this.pythonService.cancel(this.job.id).subscribe();
  }

  @HostListener('document:keydown.escape')
  closePreview(): void {
    if (this.preview) this.open(null);
  }

  open(artifact: RunArtifact | null): void {
    this.preview = artifact;
    this.cdr.markForCheck();
  }

  private follow(job: JobSummary): void {
    this.starting = false;
    this.job = job;
    this.lines = [];
    this.artifacts = [];
    this.report = null;
    this.statusChange.emit(job.status);
    this.stream?.unsubscribe();
    this.stream = this.pythonService.streamJob(job.id).subscribe({
      next: event => {
        if (event.type === 'start') {
          this.pending = [];
          this.lines = [];
          this.job = event.summary;
        } else if (event.type === 'line') {
          this.queue(event.line);
          return;
        } else {
          this.flush();
          this.job = event.summary;
          this.artifacts = this.collectArtifacts(event.summary);
          const report = event.summary.result?.report;
          this.report = report?.report ? report : null;
          this.reportFromEarlierRun = false;
          this.statusChange.emit(event.summary.status);
          this.refreshPython();
        }
        this.cdr.markForCheck();
      },
      error: () => this.fail('Lost connection to the test run.')
    });
  }

  private collectArtifacts(summary: JobSummary): RunArtifact[] {
    const repositoryId = this.repositoryId!;
    const stamp = Date.now();
    return (summary.result?.artifacts ?? [])
      .map(p => toArtifact(p, `${this.pythonService.artifactUrl(repositoryId, p)}&t=${stamp}`))
      .sort((a, b) => a.name.replace(/-[a-z]+\.png$/i, '').localeCompare(b.name.replace(/-[a-z]+\.png$/i, '')) || ARTIFACT_ORDER.indexOf(a.kind) - ARTIFACT_ORDER.indexOf(b.kind));
  }

  /** Lines arrive in bursts; render them once per frame. */
  private queue(line: string): void {
    this.pending.push(line);
    if (this.flushHandle === null) {
      this.flushHandle = requestAnimationFrame(() => this.flush());
    }
  }

  private flush(): void {
    if (this.flushHandle !== null) cancelAnimationFrame(this.flushHandle);
    this.flushHandle = null;
    if (!this.pending.length) return;
    this.lines = [...this.lines, ...this.pending];
    this.pending = [];
    this.cdr.markForCheck();
  }

  private fail(message: string): void {
    this.starting = false;
    this.error = message;
    this.statusChange.emit(this.job?.status ?? null);
    this.cdr.markForCheck();
  }
}
