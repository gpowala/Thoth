import { Injectable, NgZone } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Observable, catchError, map, of, shareReplay } from 'rxjs';
import { ConfigurationProviderService } from './configuration-provider-service';
import {
  AiAvailability,
  AiConnectionResult,
  AiErrorBody,
  AiModelInfo,
  AiStatus,
  GeneratePlanRequest,
  GenerateStage,
  availabilityOf
} from '../models/ai';
import type { GenerateResult } from '../shared/ai-plan';

export type GenerateEvent = { type: 'progress'; stage: GenerateStage } | { type: 'result'; result: GenerateResult };

const AVAILABILITY_TTL = 30_000;

/** AI service (GitHub Copilot) through the backend's /ai proxy. */
@Injectable({
  providedIn: 'root'
})
export class AiHttpService {
  private availabilityCache?: { at: number; value$: Observable<AiAvailability> };

  constructor(private configurationProviderService: ConfigurationProviderService, private http: HttpClient, private zone: NgZone) {}

  private get baseUrl(): string {
    return `${this.configurationProviderService.backendApiBaseUrl}/ai`;
  }

  status(refresh = false): Observable<AiStatus> {
    return this.http.get<AiStatus>(`${this.baseUrl}/status${refresh ? '?refresh=1' : ''}`);
  }

  /** Whether AI actions can run (cached for a short while; `force` re-checks). */
  availability(force = false): Observable<AiAvailability> {
    const cached = this.availabilityCache;
    if (!force && cached && Date.now() - cached.at < AVAILABILITY_TTL) return cached.value$;
    const value$ = this.status().pipe(
      map(status => availabilityOf(status, null)),
      catchError(err => of(availabilityOf(null, aiError(err)))),
      shareReplay(1)
    );
    this.availabilityCache = { at: Date.now(), value$ };
    return value$;
  }

  models(): Observable<{ current: string; models: AiModelInfo[] }> {
    return this.http.get<{ current: string; models: AiModelInfo[] }>(`${this.baseUrl}/models`);
  }

  /** `token: null` removes the stored token; omitted fields stay unchanged. */
  saveConfig(config: { token?: string | null; model?: string | null }): Observable<AiStatus> {
    this.availabilityCache = undefined;
    return this.http.put<AiStatus>(`${this.baseUrl}/config`, config);
  }

  /** Tests `token` without saving it, or the stored token when omitted. */
  testConnection(token?: string): Observable<AiConnectionResult> {
    this.availabilityCache = undefined;
    return this.http.post<AiConnectionResult>(`${this.baseUrl}/test-connection`, token ? { token } : {});
  }

  /**
   * Generates a Gherkin plan from the narrative. Streams `progress` events, then one `result`;
   * failures arrive as an `AiErrorBody` error. Unsubscribing cancels the request.
   */
  generatePlan(request: GeneratePlanRequest): Observable<GenerateEvent> {
    return new Observable<GenerateEvent>(subscriber => {
      const controller = new AbortController();
      const emit = (event: GenerateEvent) => this.zone.run(() => subscriber.next(event));
      const fail = (err: AiErrorBody) => this.zone.run(() => subscriber.error(err));
      fetch(`${this.baseUrl}/plans/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(request),
        signal: controller.signal
      }).then(async res => {
        if (!res.ok || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
          const body = await res.json().catch(() => ({})) as Partial<AiErrorBody>;
          return fail({ code: body.code ?? `http_${res.status}`, error: body.error ?? res.statusText });
        }
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finished = false;
        const handle = (block: string) => {
          let event = 'message';
          const data: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (!data.length) return;
          const payload = JSON.parse(data.join('\n'));
          if (event === 'progress') emit({ type: 'progress', stage: payload.stage });
          else if (event === 'result') {
            finished = true;
            emit({ type: 'result', result: payload });
          } else if (event === 'error') {
            finished = true;
            fail({ code: payload.code ?? 'upstream', error: payload.error ?? 'The AI request failed.' });
          }
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let split: number;
          while ((split = buffer.indexOf('\n\n')) >= 0) {
            handle(buffer.slice(0, split));
            buffer = buffer.slice(split + 2);
          }
        }
        if (buffer.trim()) handle(buffer);
        if (finished) this.zone.run(() => subscriber.complete());
        else fail({ code: 'upstream', error: 'The AI service closed the connection without an answer.' });
      }).catch(err => {
        if (controller.signal.aborted) return;
        fail({ code: 'backend_unavailable', error: String(err?.message ?? err) });
      });
      return () => controller.abort();
    });
  }
}

/** Turns an AI endpoint failure into a code and a readable message. */
export const aiError = (err: unknown): AiErrorBody => {
  if (err instanceof HttpErrorResponse) {
    const body = err.error as Partial<AiErrorBody> | null;
    if (body && typeof body === 'object' && body.code) {
      return { code: body.code, error: body.error ?? 'The AI request failed.' };
    }
    if (err.status === 0) {
      return { code: 'backend_unavailable', error: 'The backend is not reachable.' };
    }
    return { code: 'http_' + err.status, error: err.message };
  }
  if (err && typeof err === 'object' && 'code' in err) {
    return err as AiErrorBody;
  }
  return { code: 'unknown', error: String(err) };
};
