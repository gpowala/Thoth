import { v4 as uuidv4 } from 'uuid';
import sharp from 'sharp';
import fs from 'fs';
import { EventEmitter } from 'events';
import { IEvent } from './events/event-interface';
import { HttpContext } from '../utils/http-context';
import { ClickEvent } from './events/click-event';
import { trimClickEventView, extractRegion } from '../utils/image-helpers';
import { KeypressEvent } from './events/keypress-event';
import { AreaSelectEvent } from './events/area-select-event';
import { ScrollEvent } from './events/scroll-event';
import { InputEvent, InputControlType, KeyStroke } from './events/input-event';
import { NavigationEvent, NavigationType } from './events/navigation-event';
import { TargetMeta } from './events/target-meta';
import { StepInsert } from './step-inserts';
import { SessionSection } from './playwright-codegen';

// How long to wait after the last keystroke before finalizing a typing group
// into a single step. Any non-keypress event also flushes the group immediately.
const KEYPRESS_FLUSH_MS = 1200;

export interface SessionBinding {
    repositoryId?: number;
    /** Local checkout of the bound repository (resolved when the session is created). */
    repositoryDir?: string;
    /** Target folder inside thot/tests (posix, may be empty). */
    folder?: string;
    testName?: string;
    description?: string;
}

export class RecordingSession extends EventEmitter {
    public id: string;

    public isRecording: boolean;
    public recordedEvents: IEvent[];

    public sessionDirectory: string;

    /** Repository/test this recording belongs to (chosen on the Record setup page). */
    public binding: SessionBinding = {};
    /** Scripts/snippets inserted between recorded steps (see step-inserts.ts). */
    public inserts: StepInsert[] = [];
    /** Bumped on every insert change so pollers can detect updates cheaply. */
    public insertsVersion = 0;
    /** Sections over recorded events and the bound plan (Phase 3). */
    public sections: SessionSection[] = [];
    public planPath: string | null = null;
    public structureVersion = 0;
    /** Creation time, used as the test's stable `recorded` header value. */
    public readonly createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

    private httpContext: HttpContext;

    // Buffer for the in-progress keystroke run — either typed text or a run of
    // Backspaces. Nothing is pushed to recordedEvents until the run is finalized,
    // so recordedEvents stays append-only (the frontend polls it by index).
    private pendingKeypress: { kind: 'text' | 'backspace'; text: string; count: number; timestamp: Date } | null = null;
    private keypressFlushTimer: NodeJS.Timeout | null = null;

    // Per-keystroke run streamed from an editable DOM field (target-tagged). Unlike
    // pendingKeypress (visual/iframe → a standalone text step), this is buffered and
    // attached to the field's committed-value InputEvent, so DOM typing records
    // keystroke-by-keystroke but still replays as a single fill(). Keyed by target
    // so switching fields starts a fresh run.
    private pendingInputKeys: KeyStroke[] = [];
    private pendingInputKeysTarget: string | null = null;

    constructor(
        httpContext: HttpContext
    ) {
        super();
        this.id = uuidv4();
        this.httpContext = httpContext;
        this.isRecording = false;
        this.recordedEvents = [];
        this.sessionDirectory = "";
    }

    public getConnectionString(): string {
        return `${this.httpContext.protocol}://localhost:${this.httpContext.port}/recording/session/start?guid=${this.id}`;
    }

    public start(): void {
        this.sessionDirectory = this.createSessionDirectoryIfNotExists();
        this.isRecording = true;

        console.log(`Session ${this.id} started, session directory created: ${this.sessionDirectory}.`);
        this.emit('changed');
    }

    public stop(): void {
        this.isRecording = false;
        // Finalize any typing still buffered so it is not lost on stop.
        this.flushPendingKeypress();

        console.log(`Session ${this.id} stopped.`);
        this.emit('changed');
    }

    public resume(): void {
        if (!this.isRecording) {
            this.isRecording = true;
            console.log(`Session ${this.id} resumed.`);
            this.emit('changed');
        } else {
            console.log(`Session ${this.id} already active, no resume needed.`);
        }
    }

    /** Appends a recorded event and notifies listeners (live code, SSE clients). */
    private pushEvent(event: IEvent): void {
        this.recordedEvents.push(event);
        this.emit('changed');
    }

    public isActive(): boolean {
        return this.isRecording;
    }

    // Prefer the client's capture time (true event order) over arrival time,
    // which is skewed by per-event screenshot latency.
    private tsOf(clientTime?: number): Date {
        return clientTime && !isNaN(clientTime) ? new Date(clientTime) : new Date();
    }

    public async registerClickEvent(x: number, y: number, clickViewStream: Buffer, target?: TargetMeta, clientTime?: number): Promise<void> {
        // A click ends any in-progress typing group.
        this.flushPendingKeypress();
        try {
            const focusedImage = await trimClickEventView(clickViewStream, x, y, 100);
            const croppedImage = await trimClickEventView(clickViewStream, x, y, 300);

            const fullClickViewFilepath = `${this.sessionDirectory}/${this.recordedEvents.length}-click-event-full.png`;
            const minTrimmedClickViewFilepath = `${this.sessionDirectory}/${this.recordedEvents.length}-click-event-min-trim.png`;
            const maxTrimmedClickViewFilepath = `${this.sessionDirectory}/${this.recordedEvents.length}-click-event-max-trim.png`;

            if (!this.sessionDirectory || !fs.existsSync(this.sessionDirectory)) {
                throw new Error(`Session directory does not exist: ${this.sessionDirectory}`);
            }

            await sharp(clickViewStream).toFile(fullClickViewFilepath);
            await sharp(focusedImage).toFile(minTrimmedClickViewFilepath);
            await sharp(croppedImage).toFile(maxTrimmedClickViewFilepath);

            if (!fs.existsSync(fullClickViewFilepath) || !fs.existsSync(minTrimmedClickViewFilepath) || !fs.existsSync(maxTrimmedClickViewFilepath)) {
                throw new Error(`Failed to create click event files: ${fullClickViewFilepath}, ${minTrimmedClickViewFilepath}, ${maxTrimmedClickViewFilepath}`);
            }

            console.log(`Successfully saved click event to ${fullClickViewFilepath} and ${minTrimmedClickViewFilepath} and ${maxTrimmedClickViewFilepath}`);

            this.pushEvent(new ClickEvent(this.tsOf(clientTime), x, y, fullClickViewFilepath, minTrimmedClickViewFilepath, maxTrimmedClickViewFilepath, clickViewStream.toString('base64'), focusedImage.toString('base64'), croppedImage.toString('base64'), target));
        } catch (error) {
            console.error('Error in registerClickEvent:', error);
            throw error;
        }
    }

    public async registerAreaSelectEvent(top: number, bottom: number, left: number, right: number, areaSelectViewStream: Buffer, dpr: number = 1, clientTime?: number): Promise<void> {
        // An area selection ends any in-progress typing group.
        this.flushPendingKeypress();
        try {
            if (!this.sessionDirectory || !fs.existsSync(this.sessionDirectory)) {
                throw new Error(`Session directory does not exist: ${this.sessionDirectory}`);
            }

            // Overlay rect is in CSS px; the screenshot is in device px. Scale to
            // match the screenshot's pixel space before cropping the region.
            const regionImage = await extractRegion(
                areaSelectViewStream,
                left * dpr,
                top * dpr,
                right * dpr,
                bottom * dpr
            );

            const fullViewFilepath = `${this.sessionDirectory}/${this.recordedEvents.length}-area-select-full.png`;
            const areaSelectViewFilepath = `${this.sessionDirectory}/${this.recordedEvents.length}-area-select-region.png`;

            await sharp(areaSelectViewStream).toFile(fullViewFilepath);
            await sharp(regionImage).toFile(areaSelectViewFilepath);

            this.pushEvent(new AreaSelectEvent(
                this.tsOf(clientTime),
                top, bottom, left, right,
                areaSelectViewFilepath,
                regionImage.toString('base64'),
                fullViewFilepath,
                areaSelectViewStream.toString('base64')
            ));

            console.log(`Successfully saved area-select event to ${fullViewFilepath} and ${areaSelectViewFilepath}`);
        } catch (error) {
            console.error('Error in registerAreaSelectEvent:', error);
            throw error;
        }
    }

    public async registerScrollEvent(x: number, y: number, viewStream: Buffer, target?: TargetMeta, clientTime?: number): Promise<void> {
        this.flushPendingKeypress();
        try {
            const view = await this.saveFullView('scroll', viewStream);
            this.pushEvent(new ScrollEvent(this.tsOf(clientTime), x, y, view.filepath, view.base64, target));
        } catch (error) {
            console.error('Error in registerScrollEvent:', error);
            throw error;
        }
    }

    public async registerInputEvent(controlType: InputControlType, value: string, checked: boolean, viewStream: Buffer, target?: TargetMeta, selectedText?: string, clientTime?: number, keys?: KeyStroke[]): Promise<void> {
        this.flushPendingKeypress();
        try {
            // Attach the per-keystroke run streamed live for this field. Paste /
            // autofill leave it empty (no keystrokes) while the value still captures.
            const streamed = this.takeBufferedInputKeys(target);
            const runKeys = streamed.length ? streamed : keys;
            const view = await this.saveFullView('input', viewStream);
            this.pushEvent(new InputEvent(this.tsOf(clientTime), controlType, value, checked, view.filepath, view.base64, target, selectedText, runKeys));
        } catch (error) {
            console.error('Error in registerInputEvent:', error);
            throw error;
        }
    }

    public async registerNavigationEvent(url: string, navType: NavigationType, viewStream: Buffer, clientTime?: number): Promise<void> {
        this.flushPendingKeypress();
        try {
            const view = await this.saveFullView('navigation', viewStream);
            this.pushEvent(new NavigationEvent(this.tsOf(clientTime), url, navType, view.filepath, view.base64));
        } catch (error) {
            console.error('Error in registerNavigationEvent:', error);
            throw error;
        }
    }

    // Persist the immutable full viewport screenshot (source of truth). Crops are
    // derived from it on demand, so new events keep only the full frame.
    private async saveFullView(kind: string, viewStream: Buffer): Promise<{ filepath: string; base64: string }> {
        if (!this.sessionDirectory || !fs.existsSync(this.sessionDirectory)) {
            throw new Error(`Session directory does not exist: ${this.sessionDirectory}`);
        }
        const filepath = `${this.sessionDirectory}/${this.recordedEvents.length}-${kind}-event-full.png`;
        await sharp(viewStream).toFile(filepath);
        return { filepath, base64: viewStream.toString('base64') };
    }

    // Stable identity for a field target, so a run of keystrokes is attributed to
    // the field it was typed into.
    private targetKeyOf(target?: TargetMeta): string {
        if (!target) return '';
        const s: any = (target as any).selectors || {};
        return s.xpath || s.css || s.id || s.testId || JSON.stringify(target);
    }

    // Buffer one streamed DOM-field keystroke. Switching fields resets the run.
    private bufferInputKey(key: string, clientTime: number | undefined, target?: TargetMeta): void {
        const tk = this.targetKeyOf(target);
        if (tk !== this.pendingInputKeysTarget) {
            this.pendingInputKeys = [];
            this.pendingInputKeysTarget = tk;
        }
        this.pendingInputKeys.push({ key, t: clientTime && !isNaN(clientTime) ? clientTime : Date.now() });
    }

    // Detach the buffered run for a committing field (only if it belongs to it).
    private takeBufferedInputKeys(target?: TargetMeta): KeyStroke[] {
        const tk = this.targetKeyOf(target);
        const keys = (tk && tk === this.pendingInputKeysTarget) ? this.pendingInputKeys : [];
        this.pendingInputKeys = [];
        this.pendingInputKeysTarget = null;
        return keys;
    }

    public async registerKeypressEvent(key: string, clientTime?: number, target?: TargetMeta): Promise<void> {
        // A target means this is a keystroke into an editable DOM field: buffer it
        // (attached to the field's InputEvent on commit) rather than emitting a
        // standalone keyboard text step.
        if (target) {
            this.bufferInputKey(key, clientTime, target);
            return;
        }
        try {
            // Backspace runs collapse into one "[Backspace ×N]" step (visual/canvas
            // text entry; DOM fields suppress these and rely on the final value).
            if (key === 'Backspace') {
                if (this.pendingKeypress && this.pendingKeypress.kind === 'backspace') {
                    this.pendingKeypress.count += 1;
                } else {
                    this.flushPendingKeypress();
                    this.pendingKeypress = { kind: 'backspace', text: '', count: 1, timestamp: this.tsOf(clientTime) };
                }
                this.scheduleKeypressFlush();
                return;
            }

            if (this.isActionKey(key)) {
                // Named action key (Enter/Tab/Escape/arrows/...) — a discrete step.
                this.flushPendingKeypress();
                this.pushEvent(new KeypressEvent(this.tsOf(clientTime), `[${key}]`));
                return;
            }

            // Printable character (including the "\n" that Enter-in-a-textarea was
            // translated to) — folded into the current typing group.
            if (this.pendingKeypress && this.pendingKeypress.kind === 'text') {
                this.pendingKeypress.text += key;
            } else {
                this.flushPendingKeypress();
                this.pendingKeypress = { kind: 'text', text: key, count: 0, timestamp: this.tsOf(clientTime) };
            }
            this.scheduleKeypressFlush();
        } catch (error) {
            console.error('Error in registerKeypressEvent:', error);
            throw error;
        }
    }

    // Single printable characters (and the newline we fold Enter into inside
    // multiline fields) are text; multi-character key names are discrete actions.
    private isActionKey(key: string): boolean {
        return typeof key === 'string' && key.length > 1;
    }

    // (Re)arm the idle timer that finalizes a typing group after a pause.
    private scheduleKeypressFlush(): void {
        if (this.keypressFlushTimer) {
            clearTimeout(this.keypressFlushTimer);
        }
        this.keypressFlushTimer = setTimeout(() => this.flushPendingKeypress(), KEYPRESS_FLUSH_MS);
    }

    // Finalize the buffered keystroke run as a single immutable KeypressEvent.
    private flushPendingKeypress(): void {
        if (this.keypressFlushTimer) {
            clearTimeout(this.keypressFlushTimer);
            this.keypressFlushTimer = null;
        }
        if (this.pendingKeypress) {
            const keys = this.pendingKeypress.kind === 'backspace'
                ? `[Backspace ×${this.pendingKeypress.count}]`
                : this.pendingKeypress.text;
            this.pushEvent(new KeypressEvent(this.pendingKeypress.timestamp, keys));
            this.pendingKeypress = null;
        }
    }

    private createSessionDirectoryIfNotExists(): string {
        const sessionDirectory = `C:/tests/recordings/${this.id}`;

        if (!fs.existsSync(sessionDirectory)) {
            fs.mkdirSync(sessionDirectory, { recursive: true });
        }

        return sessionDirectory;
    }
}
