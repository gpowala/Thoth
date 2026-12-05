import { EventEmitter } from 'events';
import { Debouncer } from '../utils/debouncer';
import { SaveState } from '../thoth/test-file-saver';

export interface LiveCodeSnapshot {
    /** Increments whenever the generated script text changes. */
    version: number;
    script: string;
    generatedAt: string;
    save: SaveState;
}

export interface LiveCodeOptions {
    /** Regenerates the script from the current test model. */
    generate: () => string;
    /** Persists the latest model; absent when the session has no repository. */
    persist?: (force: boolean) => SaveState;
    previewDelay?: number;
    saveDelay?: number;
    saveMaxWait?: number;
}

/**
 * Keeps a recording session's generated code in sync with its model: every
 * change notification regenerates the script (short debounce, emits `code`) and
 * schedules a debounced auto-save (emits `save`). Errors never escape.
 */
export class LiveCode extends EventEmitter {
    private version = 0;
    private script = '';
    private generatedAt = new Date().toISOString();
    private saveState: SaveState;
    private readonly preview: Debouncer;
    private readonly saver: Debouncer;
    private dirty = false;

    constructor(private readonly options: LiveCodeOptions) {
        super();
        this.saveState = options.persist ? { status: 'idle' } : { status: 'unbound' };
        this.preview = new Debouncer(() => this.regenerate(), options.previewDelay ?? 120);
        this.saver = new Debouncer(() => this.save(false), options.saveDelay ?? 1500, options.saveMaxWait ?? 6000);
    }

    snapshot(): LiveCodeSnapshot {
        return { version: this.version, script: this.script, generatedAt: this.generatedAt, save: this.saveState };
    }

    get saveStatus(): SaveState {
        return this.saveState;
    }

    /** The test model changed. */
    changed(): void {
        this.preview.trigger();
    }

    /** Regenerates now; returns true when the script text changed. */
    regenerate(): boolean {
        this.preview.cancel();
        let script: string;
        try {
            script = this.options.generate();
        } catch (error) {
            console.error('Live code generation failed:', error);
            return false;
        }
        if (script === this.script) return false;
        this.script = script;
        this.version++;
        this.generatedAt = new Date().toISOString();
        this.emit('code', this.snapshot());
        if (this.options.persist && this.version > 0) {
            this.dirty = true;
            if (this.saveState.status !== 'conflict') this.setSave({ ...this.saveState, status: 'pending' });
            this.saver.trigger();
        }
        return true;
    }

    /** Regenerates and saves immediately (explicit save, session stop). */
    saveNow(force = false): SaveState {
        this.regenerate();
        return this.save(force);
    }

    flush(): void {
        this.preview.flush();
        this.saver.flush();
    }

    dispose(): void {
        this.preview.cancel();
        this.saver.cancel();
        this.removeAllListeners();
    }

    private save(force: boolean): SaveState {
        this.saver.cancel();
        if (!this.options.persist) return this.saveState;
        if (!this.dirty && !force && this.saveState.status === 'saved') return this.saveState;
        this.setSave({ ...this.saveState, status: 'saving' });
        let state: SaveState;
        try {
            state = this.options.persist(force);
        } catch (error) {
            state = { ...this.saveState, status: 'error', message: (error as Error).message };
        }
        if (state.status === 'saved') this.dirty = false;
        this.setSave(state);
        return state;
    }

    private setSave(state: SaveState): void {
        this.saveState = state;
        this.emit('save', state);
    }
}
