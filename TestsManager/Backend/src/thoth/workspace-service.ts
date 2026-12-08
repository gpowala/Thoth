import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { composeScriptFile, parseMarker, readHeader, splitScriptFile } from './markers';
import { RepositoryScanner, ThotLayout, TreeNode, WorkspaceRoot, toPosix, walk } from './repository-scanner';
import { Plan, createPlan, parsePlan, preparePlanForSave, serializePlan } from './plan';
import { AnchoredFragment, PlanFragment, anchorFragments } from './fragments';
import {
    StructureEditItem,
    StructureSection,
    TestStructure,
    applyStructure,
    describeStructure,
    parseTestScript,
    serializeTestScript
} from './test-script';

export class WorkspaceError extends Error {
    constructor(message: string, public readonly status: number = 400) {
        super(message);
    }
}

const ALL_ROOTS: WorkspaceRoot[] = ['tests', 'scripts', 'plans'];

/** File/folder name segment usable on Windows and as a Python module name. */
export function slugify(name: string, fallback = 'untitled'): string {
    const slug = (name ?? '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
    return slug || fallback;
}

/** Normalizes a user-supplied folder ("a\\b", "/a/b/") into safe posix segments ("a/b"). */
export function sanitizeFolder(folder: string | undefined | null): string {
    if (!folder) return '';
    const segments = folder
        .replace(/\\/g, '/')
        .split('/')
        .map(s => s.trim().replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/[. ]+$/g, ''))
        .filter(s => s.length > 0);
    if (segments.some(s => s === '..' || s === '.')) {
        throw new WorkspaceError('Folder may not contain "." or ".." segments.');
    }
    return segments.join('/');
}

interface ResolvedPath {
    root: WorkspaceRoot;
    abs: string;
    /** Normalized path relative to thot/ (posix). */
    rel: string;
    isRoot: boolean;
}

/**
 * Resolves a thot-relative path (e.g. "scripts/common/login.py") to an absolute
 * path, guaranteeing it stays inside one of the allowed workspace roots.
 */
export function resolveWorkspacePath(layout: ThotLayout, relPath: string, allowed: WorkspaceRoot[] = ALL_ROOTS): ResolvedPath {
    const raw = (relPath ?? '').replace(/\\/g, '/').trim();
    if (!raw || path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
        throw new WorkspaceError('A path relative to the thot folder is required.');
    }
    const segments = raw.split('/').filter(s => s.length > 0);
    if (segments.some(s => s === '..' || s === '.')) {
        throw new WorkspaceError('Path may not contain "." or ".." segments.');
    }
    const rel = segments.join('/');

    for (const root of allowed) {
        const rootName = layout.rootNames[root];
        if (rel === rootName || rel.startsWith(rootName + '/')) {
            const abs = path.resolve(layout.thotDir, ...rel.split('/'));
            const rootAbs = path.resolve(layout.dirs[root]);
            const inside = process.platform === 'win32'
                ? (abs + path.sep).toLowerCase().startsWith((rootAbs + path.sep).toLowerCase())
                : (abs + path.sep).startsWith(rootAbs + path.sep);
            if (!inside) break;
            return { root, abs, rel, isRoot: rel === rootName };
        }
    }
    throw new WorkspaceError(`Path must be inside ${allowed.map(r => layout.rootNames[r]).join(', ')}.`);
}

function uniqueFilePath(dir: string, stem: string, ext: string): { abs: string; stem: string } {
    let candidate = stem;
    for (let i = 2; fs.existsSync(path.join(dir, candidate + ext)); i++) {
        candidate = `${stem}_${i}`;
    }
    return { abs: path.join(dir, candidate + ext), stem: candidate };
}

const relOf = (layout: ThotLayout, abs: string) => toPosix(path.relative(layout.thotDir, abs));

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export interface WorkspaceFile {
    path: string;
    content: string;
    modifiedAt: string;
    kind: 'test' | 'script' | 'file';
    header: Record<string, string> | null;
    /** Scripts only: the Python body below the header. */
    body?: string;
}

export function readWorkspaceFile(layout: ThotLayout, relPath: string): WorkspaceFile {
    const target = resolveWorkspacePath(layout, relPath);
    if (!fs.existsSync(target.abs) || !fs.statSync(target.abs).isFile()) {
        throw new WorkspaceError('File not found.', 404);
    }
    const content = fs.readFileSync(target.abs, 'utf8');
    const header = readHeader(content);
    const kind = header?.kind === 'test' ? 'test' : header?.kind === 'script' ? 'script' : 'file';
    const file: WorkspaceFile = {
        path: target.rel,
        content,
        modifiedAt: fs.statSync(target.abs).mtime.toISOString(),
        kind,
        header: header?.attrs ?? null
    };
    if (kind === 'script') {
        file.body = splitScriptFile(content).body;
    }
    return file;
}

// ---------------------------------------------------------------------------
// Scripts
// ---------------------------------------------------------------------------

export const DEFAULT_SCRIPT_BODY = `def run(page, **params):
    """Called with the Playwright page of the running test."""
    pass
`;

export interface ScriptInput {
    name: string;
    description?: string;
    body?: string;
}

export function createScript(layout: ThotLayout, input: ScriptInput & { folder?: string }): string {
    const name = input.name?.trim();
    if (!name) throw new WorkspaceError('Script name is required.');

    const folder = sanitizeFolder(input.folder);
    const dir = folder ? resolveWorkspacePath(layout, `${layout.rootNames.scripts}/${folder}`, ['scripts']).abs : layout.dirs.scripts;
    fs.mkdirSync(dir, { recursive: true });

    const { abs } = uniqueFilePath(dir, slugify(name, 'script'), '.py');
    const body = input.body ?? DEFAULT_SCRIPT_BODY;
    fs.writeFileSync(abs, composeScriptFile({ id: uuidv4(), name, description: input.description?.trim() }, body));
    return relOf(layout, abs);
}

export function updateScript(layout: ThotLayout, relPath: string, input: ScriptInput): string {
    const target = resolveWorkspacePath(layout, relPath, ['scripts']);
    if (!fs.existsSync(target.abs)) throw new WorkspaceError('Script not found.', 404);
    const name = input.name?.trim();
    if (!name) throw new WorkspaceError('Script name is required.');

    const existing = splitScriptFile(fs.readFileSync(target.abs, 'utf8'));
    const id = existing.header?.attrs['id'] || uuidv4();
    const body = input.body ?? existing.body;
    fs.writeFileSync(target.abs, composeScriptFile({ id, name, description: input.description?.trim() }, body));
    return target.rel;
}

// ---------------------------------------------------------------------------
// Folders, delete, move
// ---------------------------------------------------------------------------

export function createFolder(layout: ThotLayout, relPath: string): string {
    const [root, ...rest] = (relPath ?? '').replace(/\\/g, '/').split('/');
    const normalized = [root, sanitizeFolder(rest.join('/'))].filter(Boolean).join('/');
    const target = resolveWorkspacePath(layout, normalized);
    if (target.isRoot) throw new WorkspaceError('A folder name is required.');
    if (fs.existsSync(target.abs)) throw new WorkspaceError('A file or folder with that name already exists.', 409);
    fs.mkdirSync(target.abs, { recursive: true });
    return target.rel;
}

/** Test files own a sibling `<stem>/` folder holding their baselines. */
function testAssetDir(abs: string): string | null {
    if (!abs.toLowerCase().endsWith('.py')) return null;
    const dir = abs.slice(0, -3);
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : null;
}

export function deleteItem(layout: ThotLayout, relPath: string): void {
    const target = resolveWorkspacePath(layout, relPath);
    if (target.isRoot) throw new WorkspaceError('Root folders cannot be deleted.');
    if (!fs.existsSync(target.abs)) throw new WorkspaceError('Item not found.', 404);

    if (fs.statSync(target.abs).isDirectory()) {
        fs.rmSync(target.abs, { recursive: true, force: true });
        return;
    }
    const assets = target.root === 'tests' ? testAssetDir(target.abs) : null;
    fs.rmSync(target.abs, { force: true });
    if (assets) fs.rmSync(assets, { recursive: true, force: true });
}

/** Renames/moves a file or folder within the same root. Returns the new path. */
export function moveItem(layout: ThotLayout, fromPath: string, toPath: string): string {
    const from = resolveWorkspacePath(layout, fromPath);
    const to = resolveWorkspacePath(layout, toPath, [from.root]);
    if (from.isRoot || to.isRoot) throw new WorkspaceError('Root folders cannot be moved.');
    if (!fs.existsSync(from.abs)) throw new WorkspaceError('Item not found.', 404);
    if (fs.existsSync(to.abs)) throw new WorkspaceError('Destination already exists.', 409);

    const isFile = fs.statSync(from.abs).isFile();
    for (const ext of ['.py', '.plan']) {
        if (isFile && from.abs.toLowerCase().endsWith(ext) && !to.abs.toLowerCase().endsWith(ext)) {
            throw new WorkspaceError(`${ext} files must keep the ${ext} extension.`);
        }
    }
    if (!isFile && (to.abs + path.sep).toLowerCase().startsWith((from.abs + path.sep).toLowerCase())) {
        throw new WorkspaceError('A folder cannot be moved into itself.');
    }

    const assets = isFile && from.root === 'tests' ? testAssetDir(from.abs) : null;
    fs.mkdirSync(path.dirname(to.abs), { recursive: true });
    fs.renameSync(from.abs, to.abs);
    if (assets) {
        const newAssets = to.abs.slice(0, -3);
        if (!fs.existsSync(newAssets)) fs.renameSync(assets, newAssets);
    }
    return to.rel;
}

// ---------------------------------------------------------------------------
// Plans (.plan files under thot/plans)
// ---------------------------------------------------------------------------

export interface PlanFile {
    path: string;
    modifiedAt: string;
    /** Fragments carry their current position in the narrative (or `orphaned`). */
    plan: Omit<Plan, 'fragments'> & { fragments: AnchoredFragment[] };
}

/** A plan with its fragments anchored against its narrative. */
export function withAnchors(plan: Plan): PlanFile['plan'] {
    return { ...plan, fragments: anchorFragments(plan.narrative, plan.fragments) };
}

/** Live anchoring for an unsaved narrative (editor highlights while typing). */
export function anchorPlanFragments(narrative: unknown, fragments: unknown): AnchoredFragment[] {
    const list: PlanFragment[] = (Array.isArray(fragments) ? fragments : [])
        .filter((f: any) => f && typeof f.quote === 'string')
        .map((f: any) => ({ id: String(f.id ?? ''), quote: f.quote, prefix: String(f.prefix ?? ''), suffix: String(f.suffix ?? '') }));
    return anchorFragments(String(narrative ?? ''), list);
}

function requirePlanPath(layout: ThotLayout, relPath: string) {
    const target = resolveWorkspacePath(layout, relPath, ['plans']);
    if (!target.abs.toLowerCase().endsWith('.plan')) throw new WorkspaceError('Plan files must end with .plan.');
    return target;
}

export function readPlanFile(layout: ThotLayout, relPath: string): PlanFile {
    const target = requirePlanPath(layout, relPath);
    if (!fs.existsSync(target.abs)) throw new WorkspaceError('Plan not found.', 404);
    return {
        path: target.rel,
        modifiedAt: fs.statSync(target.abs).mtime.toISOString(),
        plan: withAnchors(parsePlan(fs.readFileSync(target.abs, 'utf8')))
    };
}

export function createPlanFile(layout: ThotLayout, input: { name: string; description?: string; folder?: string; narrative?: string; textOnly?: boolean }): string {
    const name = input.name?.trim();
    if (!name) throw new WorkspaceError('Plan name is required.');
    const folder = sanitizeFolder(input.folder);
    const dir = folder ? resolveWorkspacePath(layout, `${layout.rootNames.plans}/${folder}`, ['plans']).abs : layout.dirs.plans;
    fs.mkdirSync(dir, { recursive: true });
    const { abs } = uniqueFilePath(dir, slugify(name, 'plan'), '.plan');
    fs.writeFileSync(abs, serializePlan(createPlan(name, input.description, input.narrative, !!input.textOnly || !!input.narrative?.trim())));
    return relOf(layout, abs);
}

/** Saves a plan; `expectedModifiedAt` guards against overwriting concurrent edits. */
export function savePlanFile(layout: ThotLayout, relPath: string, plan: unknown, expectedModifiedAt?: string): PlanFile {
    const target = requirePlanPath(layout, relPath);
    if (!fs.existsSync(target.abs)) throw new WorkspaceError('Plan not found.', 404);
    checkUnchanged(target.abs, expectedModifiedAt);
    // Fragments are re-anchored against the saved narrative (quote/context refreshed; orphans kept).
    const model = preparePlanForSave(plan);
    if (!model.feature.trim()) throw new WorkspaceError('Feature name is required.');
    fs.writeFileSync(target.abs, serializePlan(model));
    return readPlanFile(layout, target.rel);
}

export interface PlanUsage {
    path: string;
    tests: { path: string; title: string; steps: string[]; fragments: string[] }[];
    /** Plan step id -> tests whose sections bind it. */
    byStep: Record<string, string[]>;
    /** Narrative fragment id -> tests whose sections bind it. */
    byFragment: Record<string, string[]>;
    /** Notes written on sections bound to this plan's steps or fragments (extra context for the AI). */
    notes: { test: string; section: string; keyword: string; planStepId?: string; planFragmentId?: string; text: string }[];
}

/** Which recorded tests are bound to a plan, and which of its steps / fragments they use. */
export function planUsage(layout: ThotLayout, relPath: string): PlanUsage {
    const target = requirePlanPath(layout, relPath);
    if (!fs.existsSync(target.abs)) throw new WorkspaceError('Plan not found.', 404);
    const usage: PlanUsage = { path: target.rel, tests: [], byStep: {}, byFragment: {}, notes: [] };
    const add = (map: Record<string, string[]>, id: string, test: string) => {
        if (!(map[id] ??= []).includes(test)) map[id].push(test);
    };
    walk(new RepositoryScanner(layout.repoDir).scan().tests, (node: TreeNode) => {
        if (node.type !== 'test' || node.plan !== target.rel) return;
        const steps = [...new Set(node.planSteps ?? [])];
        const fragments = [...new Set(node.planFragments ?? [])];
        usage.tests.push({ path: node.path, title: node.title || node.name, steps, fragments });
        steps.forEach(id => add(usage.byStep, id, node.path));
        fragments.forEach(id => add(usage.byFragment, id, node.path));
        try {
            for (const s of readTestStructure(layout, node.path).sections) {
                if (!s.notes?.trim() || !(s.planStepId || s.planFragmentId)) continue;
                usage.notes.push({
                    test: node.path,
                    section: s.title || s.keyword,
                    keyword: s.keyword,
                    ...(s.planStepId ? { planStepId: s.planStepId } : {}),
                    ...(s.planFragmentId ? { planFragmentId: s.planFragmentId } : {}),
                    text: s.notes
                });
            }
        } catch {
            // An unreadable test still counts as bound; it just contributes no notes.
        }
    });
    return usage;
}

function checkUnchanged(abs: string, expectedModifiedAt?: string) {
    if (expectedModifiedAt && fs.statSync(abs).mtime.toISOString() !== expectedModifiedAt) {
        throw new WorkspaceError('The file changed on disk since it was opened. Reload and try again.', 409);
    }
}

// ---------------------------------------------------------------------------
// Test structure (sections + plan binding) of an existing test script
// ---------------------------------------------------------------------------

export interface TestStructureFile extends TestStructure {
    path: string;
    modifiedAt: string;
}

function requireTest(layout: ThotLayout, relPath: string) {
    const target = resolveWorkspacePath(layout, relPath, ['tests']);
    if (!fs.existsSync(target.abs) || !target.abs.toLowerCase().endsWith('.py')) throw new WorkspaceError('Test not found.', 404);
    return target;
}

export function readTestStructure(layout: ThotLayout, relPath: string): TestStructureFile {
    const target = requireTest(layout, relPath);
    const parsed = parseTestScript(fs.readFileSync(target.abs, 'utf8'));
    if (!parsed.header) throw new WorkspaceError('Not a Thoth test (no # thoth:test header).');
    const baseDir = target.rel.split('/').slice(0, -1).join('/');
    return { path: target.rel, modifiedAt: fs.statSync(target.abs).mtime.toISOString(), ...describeStructure(parsed, baseDir) };
}

export type StructureUpdate = { plan?: string | null; sections: StructureSection[]; items?: StructureEditItem[] };

const toStructureUpdate = (update: StructureUpdate, plan?: string | null): StructureUpdate => ({
    plan,
    sections: update.sections ?? [],
    items: Array.isArray(update.items) ? update.items : undefined
});

/** A PNG inside the tests folder (baseline images shown by the test editor). */
export function resolveTestImage(layout: ThotLayout, relPath: string): string {
    const target = resolveWorkspacePath(layout, relPath, ['tests']);
    if (!/\.png$/i.test(target.abs)) throw new WorkspaceError('Not an image.');
    if (!fs.existsSync(target.abs)) throw new WorkspaceError('Image not found.', 404);
    return target.abs;
}

/** The script as it would be saved with the given structure (nothing is written). */
export function previewTestStructure(layout: ThotLayout, relPath: string, update: StructureUpdate): string {
    const target = requireTest(layout, relPath);
    const parsed = parseTestScript(fs.readFileSync(target.abs, 'utf8'));
    if (!parsed.header) throw new WorkspaceError('Not a Thoth test (no # thoth:test header).');
    return serializeTestScript(applyStructure(parsed, toStructureUpdate(update, update.plan)));
}

export function saveTestStructure(
    layout: ThotLayout,
    relPath: string,
    update: StructureUpdate & { modifiedAt?: string }
): TestStructureFile {
    const target = requireTest(layout, relPath);
    checkUnchanged(target.abs, update.modifiedAt);
    let plan = update.plan;
    if (plan) {
        plan = requirePlanPath(layout, plan).rel;
    }
    const parsed = parseTestScript(fs.readFileSync(target.abs, 'utf8'));
    if (!parsed.header) throw new WorkspaceError('Not a Thoth test (no # thoth:test header).');
    fs.writeFileSync(target.abs, serializeTestScript(applyStructure(parsed, toStructureUpdate(update, plan))));
    return readTestStructure(layout, target.rel);
}

// ---------------------------------------------------------------------------
// Generated tests
// ---------------------------------------------------------------------------

export interface TestTarget {
    abs: string;
    rel: string;
    stem: string;
    dir: string;
}

function findTestById(dir: string, testId: string): string | null {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return null;
    }
    for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const found = findTestById(abs, testId);
            if (found) return found;
        } else if (entry.name.toLowerCase().endsWith('.py')) {
            try {
                const header = readHeader(fs.readFileSync(abs, 'utf8'), ['test']);
                if (header?.attrs['id'] === testId) return abs;
            } catch {
                // unreadable file — ignore
            }
        }
    }
    return null;
}

/**
 * Where a generated test goes. Regenerating the same test (same id) overwrites it
 * wherever it currently lives, even if the user moved it; otherwise a fresh
 * `tests/<folder>/<slug>.py` is chosen without clobbering other tests.
 */
export function resolveTestTarget(layout: ThotLayout, testId: string, testName: string, folder?: string): TestTarget {
    const existing = findTestById(layout.dirs.tests, testId);
    if (existing) {
        return { abs: existing, rel: relOf(layout, existing), stem: path.basename(existing, '.py'), dir: path.dirname(existing) };
    }
    const cleanFolder = sanitizeFolder(folder);
    const dir = cleanFolder
        ? resolveWorkspacePath(layout, `${layout.rootNames.tests}/${cleanFolder}`, ['tests']).abs
        : layout.dirs.tests;
    const stem = slugify(testName, 'recorded_test');
    let candidate = stem;
    for (let i = 2; fs.existsSync(path.join(dir, candidate + '.py')) || fs.existsSync(path.join(dir, candidate)); i++) {
        candidate = `${stem}_${i}`;
    }
    const abs = path.join(dir, candidate + '.py');
    return { abs, rel: relOf(layout, abs), stem: candidate, dir };
}

export function writeTestFiles(target: TestTarget, script: string, assets: { relPath: string; base64: string }[]): void {
    fs.mkdirSync(target.dir, { recursive: true });
    // Fresh baselines on every generation so stale images do not linger.
    const baselinesDir = path.join(target.dir, target.stem, 'baselines');
    fs.rmSync(baselinesDir, { recursive: true, force: true });
    fs.writeFileSync(target.abs, script);
    for (const asset of assets) {
        const assetPath = path.join(target.dir, ...asset.relPath.split('/'));
        fs.mkdirSync(path.dirname(assetPath), { recursive: true });
        fs.writeFileSync(assetPath, Buffer.from(asset.base64, 'base64'));
    }
}

/**
 * Writes the shared helper into thot/lib when missing or when an older
 * Thoth-generated version is present. Files without the lib marker are treated
 * as user-owned and left alone.
 */
export function ensureLibFile(layout: ThotLayout, fileName: string, content: string, version: number): string {
    const abs = path.join(layout.dirs.lib, fileName);
    if (fs.existsSync(abs)) {
        const firstLine = fs.readFileSync(abs, 'utf8').split(/\r?\n/, 1)[0];
        const marker = parseMarker(firstLine);
        const current = marker?.kind === 'lib' ? Number(marker.attrs['version']) || 0 : Infinity;
        if (current >= version) return abs;
    }
    fs.writeFileSync(abs, content);
    return abs;
}
