import { Injectable, NgZone } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { ConfigurationProviderService } from './configuration-provider-service';
import { JobEvent, JobSummary, PythonStatus, RunReport } from '../models/python';

/** Python environment status/installation and test runs (streamed backend jobs). */
@Injectable({
  providedIn: 'root'
})
export class PythonHttpService {
  constructor(private configurationProviderService: ConfigurationProviderService, private http: HttpClient, private zone: NgZone) {}

  private get baseUrl(): string {
    return this.configurationProviderService.backendApiBaseUrl;
  }

  status(): Observable<PythonStatus> {
    return this.http.get<PythonStatus>(`${this.baseUrl}/python/status`);
  }

  install(): Observable<JobSummary> {
    return this.http.post<JobSummary>(`${this.baseUrl}/python/install`, {});
  }

  runTest(repositoryId: number, path: string, headed = false): Observable<JobSummary> {
    return this.http.post<JobSummary>(`${this.baseUrl}/tests/run`, { repositoryId, path, headed });
  }

  cancel(jobId: string): Observable<JobSummary> {
    return this.http.post<JobSummary>(`${this.baseUrl}/jobs/${jobId}/cancel`, {});
  }

  getJob(jobId: string): Observable<JobSummary & { lines: string[] }> {
    return this.http.get<JobSummary & { lines: string[] }>(`${this.baseUrl}/jobs/${jobId}`);
  }

  /**
   * SSE stream of a job; completes when done. `start` is sent on every (re)connection and is
   * followed by the full output so far, so consumers reset their line buffer on `start`.
   */
  streamJob(jobId: string): Observable<JobEvent> {
    return new Observable<JobEvent>(subscriber => {
      const source = new EventSource(`${this.baseUrl}/jobs/${jobId}/stream`);
      const parse = (event: Event) => JSON.parse((event as MessageEvent).data);
      const emit = (value: JobEvent) => this.zone.run(() => subscriber.next(value));
      let finished = false;
      source.addEventListener('start', e => emit({ type: 'start', summary: parse(e) }));
      source.addEventListener('line', e => emit({ type: 'line', line: parse(e) }));
      source.addEventListener('done', e => {
        finished = true;
        emit({ type: 'done', summary: parse(e) });
        source.close();
        this.zone.run(() => subscriber.complete());
      });
      source.onerror = () => {
        // While CONNECTING the browser reconnects by itself; the next `start` replays all output.
        if (finished || source.readyState !== EventSource.CLOSED) return;
        this.getJob(jobId).subscribe({
          next: job => {
            emit({ type: 'start', summary: job });
            job.lines.forEach(line => emit({ type: 'line', line }));
            if (job.status !== 'running') emit({ type: 'done', summary: job });
            this.zone.run(() => subscriber.complete());
          },
          error: err => this.zone.run(() => subscriber.error(err))
        });
      };
      return () => source.close();
    });
  }

  /** Reports of a repository, newest first; `target` keeps runs of that test only. */
  reports(repositoryId: number, target?: string, limit = 20): Observable<RunReport[]> {
    const params: Record<string, string> = { repositoryId: String(repositoryId), limit: String(limit) };
    if (target) params['target'] = encodeURIComponent(target);
    return this.http.get<RunReport[]>(`${this.baseUrl}/workspace/reports`, { params });
  }

  /** The Playwright HTML report of a run (served by the backend; the trace viewer needs HTTP). */
  reportUrl(repositoryId: number, dir: string): string {
    return `${this.baseUrl}/reports/${repositoryId}/${encodeURIComponent(dir)}/index.html`;
  }

  /** Playwright trace viewer (bundled with the report) opened on one test's trace. */
  traceUrl(repositoryId: number, dir: string, trace: string): string {
    const base = new URL(`${this.baseUrl}/reports/${repositoryId}/${encodeURIComponent(dir)}/`, window.location.href).toString();
    return `${base}trace/index.html?trace=${encodeURIComponent(base + trace.split('/').map(encodeURIComponent).join('/'))}`;
  }

  artifactUrl(repositoryId: number, path: string): string {
    return `${this.baseUrl}/workspace/artifact?repositoryId=${repositoryId}&path=${encodeURIComponent(path)}`;
  }
}
