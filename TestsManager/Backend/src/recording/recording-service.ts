import { IEvent } from './events/event-interface';
import { HttpContext } from '../utils/http-context';
import { ClickEvent } from './events/click-event';
import { KeypressEvent } from './events/keypress-event';
import { AreaSelectEvent } from './events/area-select-event';
import { ScrollEvent } from './events/scroll-event';
import { InputEvent, InputControlType, KeyStroke } from './events/input-event';
import { NavigationEvent, NavigationType } from './events/navigation-event';
import { TargetMeta } from './events/target-meta';
import { CodegenProject, generatePlaywrightProject, SessionSection, thothVisualVersion } from './playwright-codegen';
import { LiveCode } from './live-code';
import { SaveState, TestFileSaver } from '../thoth/test-file-saver';
import { normalizeKeyword, normalizeNotes } from '../thoth/markers';
import { RecordingSession, SessionBinding } from './recording-session';
import { InsertRequest, StepInsert, placeInsert } from './step-inserts';
import { ThotLayout, ensureThotLayout } from '../thoth/repository-scanner';
import { TestTarget, resolveTestTarget } from '../thoth/workspace-service';
import { resolveDataPath } from '../utils/data-dir';
import fs from 'fs';
import path from 'path';

export interface GeneratedTest {
    script: string;
    bundlePath: string;
    /** Path relative to thot/ when written into a repository. */
    testPath?: string;
    repositoryId?: number;
    save?: SaveState;
}

export class RecordingService {
    private sessions: Map<string, RecordingSession>;
    private live = new Map<string, LiveCode>();
    private readonly httpContext: HttpContext;

    constructor(httpContext: HttpContext) {
        this.sessions = new Map();
        this.httpContext = httpContext;
    }

    public createSession(binding: SessionBinding = {}): RecordingSession {
        const session = new RecordingSession(this.httpContext);
        session.binding = binding;
        this.sessions.set(session.id, session);

        const saver = new TestFileSaver();
        const live = new LiveCode({
            generate: () => this.buildTest(session).project.script,
            persist: binding.repositoryDir ? force => this.persist(session, saver, force) : undefined
        });
        session.on('changed', () => live.changed());
        this.live.set(session.id, live);
        live.regenerate();
        return session;
    }

    public getSession(guid: string): RecordingSession | undefined {
        return this.sessions.get(guid);
    }

    public addInsert(guid: string, request: InsertRequest): StepInsert {
        const session = this.requireSession(guid);
        const insert = placeInsert(session.inserts, request);
        session.inserts.push(insert);
        session.insertsVersion++;
        session.emit('changed');
        return insert;
    }

    public removeInsert(guid: string, insertId: string): boolean {
        const session = this.requireSession(guid);
        const before = session.inserts.length;
        session.inserts = session.inserts.filter(i => i.id !== insertId);
        if (session.inserts.length !== before) {
            session.insertsVersion++;
            session.emit('changed');
            return true;
        }
        return false;
    }

    private requireSession(guid: string): RecordingSession {
        const session = this.sessions.get(guid);
        if (!session) throw new Error(`Session ${guid} not found.`);
        return session;
    }

    /** Replaces the session's sections and plan binding (validated against its events). */
    public setStructure(guid: string, sections: SessionSection[], planPath: string | null): RecordingSession {
        const session = this.requireSession(guid);
        const known = new Set(session.recordedEvents.map(e => e.id));
        const seen = new Set<string>();
        session.sections = (Array.isArray(sections) ? sections : [])
            .filter(s => s && known.has(s.fromKey) && known.has(s.toKey))
            .map(s => ({
                id: String(s.id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40),
                keyword: normalizeKeyword(s.keyword),
                title: s.title ? String(s.title).replace(/\s+/g, ' ').trim().slice(0, 300) : undefined,
                planStepId: s.planStepId ? String(s.planStepId).replace(/[^A-Za-z0-9_-]/g, '') : undefined,
                planFragmentId: s.planFragmentId ? String(s.planFragmentId).replace(/[^A-Za-z0-9_-]/g, '') : undefined,
                notes: normalizeNotes(s.notes),
                fromKey: s.fromKey,
                toKey: s.toKey
            }))
            .filter(s => s.id && !seen.has(s.id) && seen.add(s.id));
        session.planPath = planPath;
        session.structureVersion++;
        session.emit('changed');
        return session;
    }

    public destroySession(guid: string): void {
        const session = this.sessions.get(guid);
        if (session) {
            this.sessions.delete(guid);
            this.live.get(guid)?.dispose();
            this.live.delete(guid);
        }
    }

    public destroyAllSessions(): number {
        const count = this.sessions.size;
        this.sessions.forEach(session => {
            try {
                session.stop();
            } catch (error) {
                console.error('Error stopping session during shutdown:', error);
            }
        });
        this.sessions.clear();
        this.live.forEach(live => live.dispose());
        this.live.clear();
        return count;
    }

    public startSession(guid: string): void {
        this.sessions.get(guid)?.start();
    }

    public stopSession(guid: string): void {
        this.sessions.get(guid)?.stop();
        // Regenerate and save right away instead of waiting for the debounce.
        this.live.get(guid)?.flush();
    }

    public resumeSession(guid: string): boolean {
        const session = this.sessions.get(guid);
        if (session) {
            session.resume();
            return true;
        }
        return false;
    }

    public isActive(guid: string): boolean {
        return this.sessions.get(guid)?.isActive() || false;
    }

    public registerClickEvent(guid: string, x: number, y: number, clickViewStream: Buffer, target?: TargetMeta, clientTime?: number): void {
        this.sessions.get(guid)?.registerClickEvent(x, y, clickViewStream, target, clientTime);
    }

    public registerKeypressEvent(guid: string, key: string, clientTime?: number, target?: TargetMeta): void {
        this.sessions.get(guid)?.registerKeypressEvent(key, clientTime, target);
    }

    public registerAreaSelectEvent(guid: string, top: number, bottom: number, left: number, right: number, areaSelectViewStream: Buffer, dpr: number = 1, clientTime?: number): void {
        this.sessions.get(guid)?.registerAreaSelectEvent(top, bottom, left, right, areaSelectViewStream, dpr, clientTime);
    }

    public registerScrollEvent(guid: string, x: number, y: number, viewStream: Buffer, target?: TargetMeta, clientTime?: number): void {
        this.sessions.get(guid)?.registerScrollEvent(x, y, viewStream, target, clientTime);
    }

    public registerInputEvent(guid: string, controlType: InputControlType, value: string, checked: boolean, viewStream: Buffer, target?: TargetMeta, selectedText?: string, clientTime?: number, keys?: KeyStroke[]): void {
        this.sessions.get(guid)?.registerInputEvent(controlType, value, checked, viewStream, target, selectedText, clientTime, keys);
    }

    public registerNavigationEvent(guid: string, url: string, navType: NavigationType, viewStream: Buffer, clientTime?: number): void {
        this.sessions.get(guid)?.registerNavigationEvent(url, navType, viewStream, clientTime);
    }

    /** Builds the test from the session model (events in capture order + inserts + sections + plan). */
    private buildTest(session: RecordingSession): { project: CodegenProject; layout?: ThotLayout; target?: TestTarget } {
        // getRecordedEvents is annotated IEvent[] but yields serialized {type,data}
        // objects, which is exactly what the generator consumes. Events are ordered
        // by capture time (arrival order is skewed by async screenshot processing),
        // matching the order the UI shows and that sections refer to.
        const events = (this.getRecordedEvents(session.id) as any[])
            .slice()
            .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
        const testName = session.binding.testName?.trim() || 'recorded_test';
        const repositoryDir = session.binding.repositoryDir;
        const codegen = {
            testName,
            testId: session.id,
            description: session.binding.description,
            // Stable per session so regenerating unchanged models yields identical text.
            recorded: session.createdAt,
            inserts: session.inserts,
            sections: session.sections,
            planPath: repositoryDir ? session.planPath ?? undefined : undefined
        };
        if (repositoryDir) {
            const layout = ensureThotLayout(repositoryDir);
            const target = resolveTestTarget(layout, session.id, testName, session.binding.folder);
            return { project: generatePlaywrightProject(events, { ...codegen, assetDir: `${target.stem}/baselines` }), layout, target };
        }
        return { project: generatePlaywrightProject(events, codegen) };
    }

    private persist(session: RecordingSession, saver: TestFileSaver, force: boolean): SaveState {
        const { project, layout, target } = this.buildTest(session);
        if (!layout || !target) return { status: 'unbound' };
        return saver.save(layout, target, { ...project, helperVersion: thothVisualVersion() }, force);
    }

    public getLiveCode(guid: string): LiveCode | undefined {
        return this.live.get(guid);
    }

    // Repository-bound sessions save to thot/tests/<folder>/<name>.py through the
    // live-code saver (conflict-aware; `force` overwrites external edits). Unbound
    // sessions get a standalone bundle in the app data folder.
    public generateProject(guid: string, options: { force?: boolean } = {}): GeneratedTest {
        const session = this.requireSession(guid);
        const live = this.live.get(guid);
        if (session.binding.repositoryDir && live) {
            const save = live.saveNow(!!options.force);
            const { target } = this.buildTest(session);
            return { script: live.snapshot().script, bundlePath: target?.abs ?? '', testPath: save.path, repositoryId: session.binding.repositoryId, save };
        }

        const { script, helper, conftest, assets } = this.buildTest(session).project;
        const bundlePath = resolveDataPath(path.join('generated', guid), path.join(__dirname, '..', '..', 'generated', guid));
        fs.mkdirSync(bundlePath, { recursive: true });
        fs.writeFileSync(path.join(bundlePath, 'thoth_visual.py'), helper);
        fs.writeFileSync(path.join(bundlePath, 'test.py'), script);
        fs.writeFileSync(path.join(bundlePath, 'conftest.py'), conftest);
        for (const asset of assets) {
            const assetPath = path.join(bundlePath, asset.relPath);
            fs.mkdirSync(path.dirname(assetPath), { recursive: true });
            fs.writeFileSync(assetPath, Buffer.from(asset.base64, 'base64'));
        }

        return { script, bundlePath };
    }
    public getRecordedEvents(guid: string): IEvent[] {
        return (this.sessions.get(guid)?.recordedEvents || []).map(event => {
            if (event instanceof ClickEvent) {
                return {
                    id: event.id,
                    timestamp: event.timestamp,
                    type: 'click',
                    data: JSON.stringify({
                        x: event.x,
                        y: event.y,
                        fullClickViewFilepath: event.fullClickViewFilepath,
                        minTrimmedClickViewFilepath: event.minTrimmedClickViewFilepath,
                        maxTrimmedClickViewFilepath: event.maxTrimmedClickViewFilepath,
                        fullClickViewBase64: event.fullClickViewBase64,
                        minTrimmedClickViewBase64: event.minTrimmedClickViewBase64,
                        maxTrimmedClickViewBase64: event.maxTrimmedClickViewBase64,
                        // Additive DOM/visual metadata (undefined when not captured).
                        targetKind: event.target?.targetKind,
                        selectors: event.target?.selectors,
                        boundingRect: event.target?.boundingRect,
                        dpr: event.target?.dpr,
                        tag: event.target?.tag,
                        attrs: event.target?.attrs
                    })
                };
            } else if (event instanceof KeypressEvent) {
                return {
                    id: event.id, 
                    timestamp: event.timestamp,
                    type: 'keypress',
                    data: JSON.stringify({
                        keys: event.keys
                    })
                };
            } else if (event instanceof AreaSelectEvent) {
                return {
                    id: event.id,
                    timestamp: event.timestamp,
                    type: 'area-select',
                    data: JSON.stringify({
                        top: event.top,
                        bottom: event.bottom,
                        left: event.left,
                        right: event.right,
                        targetKind: event.targetKind,
                        areaSelectViewFilepath: event.areaSelectViewFilepath,
                        areaSelectViewBase64: event.areaSelectViewBase64,
                        fullViewFilepath: event.fullViewFilepath,
                        fullViewBase64: event.fullViewBase64
                    })
                };
            } else if (event instanceof ScrollEvent) {
                return {
                    id: event.id,
                    timestamp: event.timestamp,
                    type: 'scroll',
                    data: JSON.stringify({
                        x: event.x,
                        y: event.y,
                        targetKind: event.target?.targetKind,
                        fullViewFilepath: event.fullViewFilepath,
                        fullViewBase64: event.fullViewBase64
                    })
                };
            } else if (event instanceof InputEvent) {
                return {
                    id: event.id,
                    timestamp: event.timestamp,
                    type: 'input',
                    data: JSON.stringify({
                        controlType: event.controlType,
                        value: event.value,
                        checked: event.checked,
                        selectedText: event.selectedText,
                        targetKind: event.target?.targetKind,
                        selectors: event.target?.selectors,
                        tag: event.target?.tag,
                        fullViewFilepath: event.fullViewFilepath,
                        fullViewBase64: event.fullViewBase64
                    })
                };
            } else if (event instanceof NavigationEvent) {
                return {
                    id: event.id,
                    timestamp: event.timestamp,
                    type: 'navigation',
                    data: JSON.stringify({
                        url: event.url,
                        navType: event.navType,
                        fullViewFilepath: event.fullViewFilepath,
                        fullViewBase64: event.fullViewBase64
                    })
                };
            } else {
                return {
                    id: event.id, 
                    timestamp: event.timestamp,
                    type: 'unknown',
                    data: JSON.stringify({
                        id: event.id,
                        timestamp: event.timestamp,
                        type: 'unknown'
                    })
                };
            }
        });
    }
}
