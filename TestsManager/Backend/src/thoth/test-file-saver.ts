import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ThotLayout } from './repository-scanner';
import { TestTarget, ensureLibFile } from './workspace-service';

export type SaveStatus = 'unbound' | 'idle' | 'pending' | 'saving' | 'saved' | 'conflict' | 'error';

export interface SaveState {
    status: SaveStatus;
    /** Test path relative to thot/ (when bound to a repository). */
    path?: string;
    savedAt?: string;
    message?: string;
}

export interface TestFiles {
    script: string;
    helper: string;
    helperVersion: number;
    assets: { relPath: string; base64: string }[];
}

const hash = (text: string) => crypto.createHash('sha1').update(text).digest('hex');

/**
 * Writes one generated test into a repository, repeatedly (auto-save), while
 * refusing to clobber edits made outside this saver: if the file on disk no
 * longer matches what was last written here, the save is reported as a conflict
 * until `force` is used. Baseline images are only rewritten when they change.
 */
export class TestFileSaver {
    private last: { abs: string; hash: string; assets: string } | null = null;

    save(layout: ThotLayout, target: TestTarget, files: TestFiles, force = false): SaveState {
        const rel = path.relative(layout.thotDir, target.abs).split(path.sep).join('/');
        const exists = fs.existsSync(target.abs);
        const current = exists ? fs.readFileSync(target.abs, 'utf8') : null;

        if (!force && current !== null && current !== files.script) {
            const ours = this.last && this.last.hash === hash(current);
            if (!ours) {
                return {
                    status: 'conflict',
                    path: rel,
                    message: this.last
                        ? `${rel} was changed on disk after Thoth last saved it.`
                        : `${rel} already exists and was not written by this session.`
                };
            }
        }

        const assetsSig = hash(files.assets.map(a => `${a.relPath}:${a.base64.length}:${a.base64.slice(0, 64)}`).join('|'));
        const assetsChanged = !this.last || this.last.abs !== target.abs || this.last.assets !== assetsSig;

        fs.mkdirSync(target.dir, { recursive: true });
        if (assetsChanged) {
            fs.rmSync(path.join(target.dir, target.stem, 'baselines'), { recursive: true, force: true });
            for (const asset of files.assets) {
                const assetPath = path.join(target.dir, ...asset.relPath.split('/'));
                fs.mkdirSync(path.dirname(assetPath), { recursive: true });
                fs.writeFileSync(assetPath, Buffer.from(asset.base64, 'base64'));
            }
        }
        if (current !== files.script) {
            fs.writeFileSync(target.abs, files.script);
        }
        ensureLibFile(layout, 'thoth_visual.py', files.helper, files.helperVersion);

        this.last = { abs: target.abs, hash: hash(files.script), assets: assetsSig };
        return { status: 'saved', path: rel, savedAt: new Date().toISOString() };
    }
}
