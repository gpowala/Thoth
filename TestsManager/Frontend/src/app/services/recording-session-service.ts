import { Injectable, OnDestroy } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, EMPTY, Observable, Subject, Subscription, interval, merge } from 'rxjs';
import { auditTime, catchError, filter, map, switchMap, tap } from 'rxjs/operators';
import { LiveCodeSnapshot, SaveState, Session, SessionSetup } from '../models/session';
import { InsertRequest, Section, StepInsert } from '../models/workspace';
import { ConfigurationProviderService } from './configuration-provider-service';

export interface GeneratedTest {
  script: string;
  bundlePath?: string;
  /** Path relative to the repository's thot/ folder (when bound to a repository). */
  testPath?: string;
  repositoryId?: number;
  save?: SaveState;
}

interface SessionUpdate {
  isActive: boolean;
  events: any[];
  inserts?: StepInsert[];
  insertsVersion?: number;
  sections?: Section[];
  planPath?: string | null;
  structureVersion?: number;
  code?: LiveCodeSnapshot;
  save?: SaveState;
}


@Injectable({
  providedIn: 'root'
})
export class RecordingSessionService implements OnDestroy {
  private sessionsSubject = new BehaviorSubject<Session[]>([]);
  /** All known recording sessions, newest first. */
  sessions$ = this.sessionsSubject.asObservable();

  private sessions = new Map<string, Session>();
  private monitors = new Map<string, Subscription>();
  private pollingInterval = 2000; // 2 seconds

  constructor(
    private configurationProviderService: ConfigurationProviderService,
    private http: HttpClient
  ) {}

  getSession(guid: string): Session | undefined {
    return this.sessions.get(guid);
  }

  /** Drops all tracked sessions (e.g. after the backend terminated them on a DB switch). */
  clearSessions(): void {
    this.monitors.forEach(sub => sub.unsubscribe());
    this.monitors.clear();
    this.sessions.clear();
    this.emit();
  }

  createRecordingSession(setup: SessionSetup): Observable<Session> {
    const params: Record<string, string> = {};
    if (setup.repositoryId) params['repositoryId'] = String(setup.repositoryId);
    if (setup.folder?.trim()) params['folder'] = encodeURIComponent(setup.folder.trim());
    if (setup.name?.trim()) params['testName'] = encodeURIComponent(setup.name.trim());
    if (setup.description?.trim()) params['description'] = encodeURIComponent(setup.description.trim());

    return this.http.get<Session>(`${this.baseUrl}/recording/session/create`, { params }).pipe(
      map(response => {
        const session = Object.assign(new Session(), { guid: response.guid, url: response.url });
        session.name = setup.name?.trim() || 'Untitled test';
        session.description = setup.description?.trim() ?? '';
        session.repositoryId = setup.repositoryId ?? null;
        session.repositoryName = setup.repositoryName ?? '';
        session.folder = setup.folder?.trim() ?? '';
        this.sessions.set(session.guid, session);
        this.emit();
        this.startBackgroundMonitoring(session);
        return session;
      })
    );
  }

  /** Inserts a repository script or inline snippet before/after a step. */
  addInsert(session: Session, request: InsertRequest): Observable<StepInsert> {
    return this.http
      .post<{ insert: StepInsert; inserts: StepInsert[]; insertsVersion: number }>(
        `${this.baseUrl}/recording/session/inserts`,
        { guid: session.guid, ...request }
      )
      .pipe(
        tap(result => this.applyInserts(session.guid, result.inserts, result.insertsVersion)),
        map(result => result.insert)
      );
  }

  removeInsert(session: Session, insertId: string): Observable<void> {
    return this.http
      .delete<{ inserts: StepInsert[]; insertsVersion: number }>(`${this.baseUrl}/recording/session/inserts`, {
        params: { guid: encodeURIComponent(session.guid), id: encodeURIComponent(insertId) }
      })
      .pipe(
        tap(result => this.applyInserts(session.guid, result.inserts, result.insertsVersion)),
        map(() => undefined)
      );
  }

  private applyInserts(guid: string, inserts: StepInsert[], version: number): boolean {
    const tracked = this.sessions.get(guid);
    if (!tracked || version === tracked.status.insertsVersion) {
      return false;
    }
    tracked.status.inserts = inserts ?? [];
    tracked.status.insertsVersion = version;
    this.emit();
    return true;
  }

  /** In-flight structure saves per session; polls must not overwrite optimistic edits. */
  private pendingStructure = new Map<string, number>();

  /** Saves sections + plan binding (applied optimistically, confirmed by the backend). */
  setStructure(session: Session, sections: Section[], planPath: string | null): Observable<void> {
    const tracked = this.sessions.get(session.guid);
    if (tracked) {
      tracked.status.sections = sections;
      tracked.status.planPath = planPath;
      this.emit();
    }
    this.pendingStructure.set(session.guid, (this.pendingStructure.get(session.guid) ?? 0) + 1);
    const settle = () => this.pendingStructure.set(session.guid, Math.max(0, (this.pendingStructure.get(session.guid) ?? 1) - 1));
    return this.http
      .put<{ sections: Section[]; planPath: string | null; structureVersion: number }>(
        `${this.baseUrl}/recording/session/structure`,
        { guid: session.guid, sections, planPath }
      )
      .pipe(
        tap({
          next: result => {
            settle();
            const t = this.sessions.get(session.guid);
            if (t && !this.pendingStructure.get(session.guid)) {
              t.status.sections = result.sections ?? [];
              t.status.planPath = result.planPath ?? null;
              t.status.structureVersion = result.structureVersion;
              this.emit();
            }
          },
          error: settle
        }),
        map(() => undefined)
      );
  }

  // The backend answers start/stop/destroy with a plain-text "OK"; read it as text
  // (parsing it as JSON used to surface as an HttpErrorResponse).
  startRecordingSession(session: Session): Observable<void> {
    return this.http.get(`${this.baseUrl}/recording/session/start`, {
      params: { guid: encodeURIComponent(session.guid) },
      responseType: 'text'
    }).pipe(map(() => undefined));
  }

  stopRecordingSession(session: Session): Observable<void> {
    return this.http.get(`${this.baseUrl}/recording/session/stop`, {
      params: { guid: encodeURIComponent(session.guid) },
      responseType: 'text'
    }).pipe(map(() => this.kick$.next(session.guid)));
  }

  destroyRecordingSession(session: Session): Observable<void> {
    return this.http.get(`${this.baseUrl}/recording/session/destroy`, {
      params: { guid: encodeURIComponent(session.guid) },
      responseType: 'text'
    }).pipe(
      map(() => {
        this.stopBackgroundMonitoring(session.guid);
        this.sessions.delete(session.guid);
        this.emit();
        return undefined;
      })
    );
  }

  generateScript(guid: string, force = false): Observable<GeneratedTest> {
    return this.http.get<GeneratedTest>(`${this.baseUrl}/recording/session/generate`, {
      params: { guid: encodeURIComponent(guid), ...(force ? { force: 'true' } : {}) }
    }).pipe(tap(result => result.save && this.applySave(guid, result.save)));
  }

  /** Saves the live test now; `force` overwrites a file that changed on disk. */
  saveNow(session: Session, force = false): Observable<SaveState> {
    return this.http.post<SaveState>(`${this.baseUrl}/recording/session/save`, { guid: session.guid, force })
      .pipe(tap(state => this.applySave(session.guid, state)));
  }

  getRecordingSessionUpdate(session: Session): Observable<SessionUpdate> {
    return this.http.get<SessionUpdate>(`${this.baseUrl}/recording/session/update`, {
      params: {
        guid: encodeURIComponent(session.guid),
        nextEventId: encodeURIComponent(session.status.events.length),
        codeVersion: String(session.status.code?.version ?? '')
      }
    });
  }

  ngOnDestroy(): void {
    this.monitors.forEach(sub => sub.unsubscribe());
    this.monitors.clear();
    this.streams.forEach(source => source.close());
    this.streams.clear();
  }

  private get baseUrl(): string {
    return this.configurationProviderService.backendApiBaseUrl;
  }

  /** Requests an immediate refresh of a session (e.g. after an SSE change notification). */
  private kick$ = new Subject<string>();
  private streams = new Map<string, EventSource>();

  private applyCode(guid: string, snapshot: LiveCodeSnapshot | undefined): boolean {
    const tracked = this.sessions.get(guid);
    if (!tracked || !snapshot || (tracked.status.code && snapshot.version <= tracked.status.code.version)) return false;
    tracked.status.code = snapshot;
    tracked.status.save = snapshot.save;
    return true;
  }

  private applySave(guid: string, state: SaveState | undefined): boolean {
    const tracked = this.sessions.get(guid);
    if (!tracked || !state || JSON.stringify(state) === JSON.stringify(tracked.status.save)) return false;
    tracked.status.save = state;
    this.emit();
    return true;
  }

  /** Live code over Server-Sent Events; polling keeps working if the stream is unavailable. */
  private openStream(session: Session): void {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource(`${this.baseUrl}/recording/session/live?guid=${encodeURIComponent(session.guid)}`);
    const parse = (event: MessageEvent) => {
      try { return JSON.parse(event.data); } catch { return undefined; }
    };
    source.addEventListener('code', event => {
      if (this.applyCode(session.guid, parse(event as MessageEvent))) this.emit();
    });
    source.addEventListener('save', event => this.applySave(session.guid, parse(event as MessageEvent)));
    source.addEventListener('changed', () => this.kick$.next(session.guid));
    this.streams.set(session.guid, source);
  }

  private startBackgroundMonitoring(session: Session): void {
    this.stopBackgroundMonitoring(session.guid);
    this.openStream(session);

    const kicks = this.kick$.pipe(filter(guid => guid === session.guid), auditTime(150));
    const subscription = merge(interval(this.pollingInterval), kicks)
      .pipe(
        switchMap(() => this.getRecordingSessionUpdate(session).pipe(
          catchError(error => {
            console.error('Error checking session status:', error);
            return EMPTY;
          })
        ))
      )
      .subscribe(update => {
        const tracked = this.sessions.get(session.guid);
        if (!tracked) {
          return;
        }

        const wasActive = tracked.status.isActive;
        const newEvents = update.events?.length ?? 0;

        tracked.status.isActive = update.isActive;
        if (update.isActive) {
          tracked.hasBeenActive = true;
        }
        if (newEvents > 0) {
          tracked.status.events.push(...update.events);
        }
        const insertsChanged = update.insertsVersion !== undefined
          && update.insertsVersion !== tracked.status.insertsVersion;
        if (insertsChanged) {
          tracked.status.inserts = update.inserts ?? [];
          tracked.status.insertsVersion = update.insertsVersion!;
        }
        const structureChanged = update.structureVersion !== undefined
          && update.structureVersion !== tracked.status.structureVersion
          && !this.pendingStructure.get(session.guid);
        if (structureChanged) {
          tracked.status.sections = update.sections ?? [];
          tracked.status.planPath = update.planPath ?? null;
          tracked.status.structureVersion = update.structureVersion!;
        }
        const codeChanged = this.applyCode(session.guid, update.code);
        const saveChanged = !codeChanged && !!update.save && JSON.stringify(update.save) !== JSON.stringify(tracked.status.save);
        if (saveChanged) tracked.status.save = update.save!;

        if (update.isActive !== wasActive || newEvents > 0 || insertsChanged || structureChanged || codeChanged || saveChanged) {
          this.emit();
        }
      });

    this.monitors.set(session.guid, subscription);
  }

  private stopBackgroundMonitoring(guid: string): void {
    const subscription = this.monitors.get(guid);
    if (subscription) {
      subscription.unsubscribe();
      this.monitors.delete(guid);
    }
    this.streams.get(guid)?.close();
    this.streams.delete(guid);
  }

  private emit(): void {
    // Newest first, mirroring how chat lists surface the latest item on top.
    this.sessionsSubject.next(Array.from(this.sessions.values()).reverse());
  }
}