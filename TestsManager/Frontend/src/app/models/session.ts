import { Section, StepInsert } from './workspace';

export class Session {
    guid: string = '';
    url: string = '';

    // Client-side metadata (not persisted by the backend).
    name: string = '';
    hasBeenActive: boolean = false;

    /** Repository/folder the recording is bound to (output goes to thot/tests/<folder>/). */
    repositoryId: number | null = null;
    repositoryName: string = '';
    folder: string = '';
    description: string = '';

    status: SessionStatus = new SessionStatus();
}

export class SessionStatus {
    isActive: boolean = false;
    events: any[] = [];
    inserts: StepInsert[] = [];
    insertsVersion: number = 0;
    /** Sections over recorded events (keys = event ids) and the bound plan. */
    sections: Section[] = [];
    planPath: string | null = null;
    structureVersion: number = 0;
    /** Live generated code (pushed over SSE, polled as fallback) and auto-save state. */
    code: LiveCodeSnapshot | null = null;
    save: SaveState | null = null;
}

export type SaveStatus = 'unbound' | 'idle' | 'pending' | 'saving' | 'saved' | 'conflict' | 'error';

export interface SaveState {
    status: SaveStatus;
    path?: string;
    savedAt?: string;
    message?: string;
}

export interface LiveCodeSnapshot {
    version: number;
    script: string;
    generatedAt: string;
    save: SaveState;
}

export interface SessionSetup {
    name: string;
    description?: string;
    repositoryId?: number | null;
    repositoryName?: string;
    folder?: string;
}
