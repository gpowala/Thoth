import fs from 'fs';
import path from 'path';
import { findMarkers, isScriptReference, readHeader } from './markers';
import { ensurePythonSupport, requirementsSource } from './python-resources';
import { parsePlan, planSteps } from './plan';

// Layout of the `<repo>/thot/` folder. Files there are the source of truth; the
// database only keeps repository registrations.
//
//   thot/tests.thot             manifest (JSON)
//   thot/tests/<folder>/<name>.py  (+ <name>/baselines/*.png)
//   thot/scripts/<folder>/<name>.py
//   thot/plans/  thot/environments/  thot/lib/  thot/requirements.txt

export const THOT_DIR_NAME = 'thot';
export const MANIFEST_FILE = 'tests.thot';
export const MANIFEST_VERSION = 2;

export interface ThotManifest {
    version?: number;
    testsDir: string;
    scriptsDir: string;
    plansDir: string;
    environmentsDir: string;
    libDir: string;
    [key: string]: unknown;
}

const DEFAULT_MANIFEST: ThotManifest = {
    version: MANIFEST_VERSION,
    testsDir: 'tests',
    scriptsDir: 'scripts',
    plansDir: 'plans',
    environmentsDir: 'environments',
    libDir: 'lib'
};

export const DEFAULT_REQUIREMENTS = `# Python dependencies for running Thoth tests (pip install -r requirements.txt)
playwright
opencv-python
numpy
pytest
`;

/** The shipped requirements.txt (TestsManager/python), falling back to the built-in list. */
function defaultRequirements(): string {
    try {
        return requirementsSource();
    } catch {
        return DEFAULT_REQUIREMENTS;
    }
}

export type WorkspaceRoot = 'tests' | 'scripts' | 'plans';

export interface ThotLayout {
    repoDir: string;
    thotDir: string;
    manifest: ThotManifest;
    /** Absolute directories per root. */
    dirs: Record<WorkspaceRoot | 'environments' | 'lib', string>;
    /** Root folder names relative to thotDir (as API path prefixes). */
    rootNames: Record<WorkspaceRoot, string>;
}

/** Keeps manifest dir values as simple relative folder names inside thot/. */
function safeDirName(value: unknown, fallback: string): string {
    if (typeof value !== 'string') return fallback;
    const cleaned = value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned.split('/').some(part => part === '..' || part === '')) return fallback;
    return cleaned;
}

/**
 * Resolves the thot/ layout for a repository and lazily migrates it: creates
 * missing folders, the manifest and requirements.txt, and adds missing manifest
 * keys while preserving existing ones. Never deletes or rewrites user content.
 */
export function ensureThotLayout(repoDir: string): ThotLayout {
    const thotDir = path.join(repoDir, THOT_DIR_NAME);
    fs.mkdirSync(thotDir, { recursive: true });

    const manifestPath = path.join(thotDir, MANIFEST_FILE);
    let existing: Record<string, unknown> = {};
    let manifestReadable = true;
    if (fs.existsSync(manifestPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            existing = parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            // Leave a manifest we cannot parse untouched; fall back to defaults.
            manifestReadable = false;
        }
    }

    const manifest: ThotManifest = {
        ...existing,
        version: typeof existing['version'] === 'number' ? (existing['version'] as number) : MANIFEST_VERSION,
        testsDir: safeDirName(existing['testsDir'], DEFAULT_MANIFEST.testsDir),
        scriptsDir: safeDirName(existing['scriptsDir'], DEFAULT_MANIFEST.scriptsDir),
        plansDir: safeDirName(existing['plansDir'], DEFAULT_MANIFEST.plansDir),
        environmentsDir: safeDirName(existing['environmentsDir'], DEFAULT_MANIFEST.environmentsDir),
        libDir: safeDirName(existing['libDir'], DEFAULT_MANIFEST.libDir)
    };

    const missingKeys = Object.keys(DEFAULT_MANIFEST).some(key => !(key in existing));
    if (manifestReadable && (missingKeys || !fs.existsSync(manifestPath))) {
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    }

    const dirs = {
        tests: path.join(thotDir, manifest.testsDir),
        scripts: path.join(thotDir, manifest.scriptsDir),
        plans: path.join(thotDir, manifest.plansDir),
        environments: path.join(thotDir, manifest.environmentsDir),
        lib: path.join(thotDir, manifest.libDir)
    };
    Object.values(dirs).forEach(dir => fs.mkdirSync(dir, { recursive: true }));

    const requirementsPath = path.join(thotDir, 'requirements.txt');
    if (!fs.existsSync(requirementsPath)) {
        fs.writeFileSync(requirementsPath, defaultRequirements());
    }
    // lib/thoth_visual.py, conftest.py (page fixture), pytest.ini, .gitignore.
    ensurePythonSupport(thotDir, dirs.lib);

    return {
        repoDir,
        thotDir,
        manifest,
        dirs,
        rootNames: { tests: manifest.testsDir, scripts: manifest.scriptsDir, plans: manifest.plansDir }
    };
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

export type NodeType = 'folder' | 'test' | 'script' | 'plan' | 'file';

export interface TreeNode {
    type: NodeType;
    name: string;
    /** Path relative to thot/, always with forward slashes (e.g. "tests/smoke/login.py"). */
    path: string;
    children?: TreeNode[];
    id?: string;
    title?: string;
    description?: string;
    recorded?: string;
    modifiedAt?: string;
    /** Tests: recorded step types in order, plus inserted script/snippet counts. */
    steps?: string[];
    scriptRefs?: string[];
    snippets?: number;
    baselines?: number;
    /** Scripts/plans: tests (paths) that reference this script or plan. */
    usedBy?: string[];
    /** Tests: bound plan path, number of sections and the plan step ids bound by sections. */
    plan?: string;
    sections?: number;
    planSteps?: string[];
    /** Tests: the plan narrative fragment ids bound by sections. */
    planFragments?: string[];
    /** Plans: whether the plan has narrative text, its fragment count, and its provenance. */
    narrative?: boolean;
    fragments?: number;
    source?: string;
    /** Plans: number of scenarios / steps. */
    scenarios?: number;
    stepCount?: number;
}

export interface WorkspaceTree {
    thotDir: string;
    tests: TreeNode;
    scripts: TreeNode;
    plans: TreeNode;
}

const IGNORED_DIRS = new Set(['__pycache__', '.pytest_cache', 'node_modules', '.git', 'baselines', 'thoth-results']);

export const toPosix = (p: string): string => p.split(path.sep).join('/');

export class RepositoryScanner {
    readonly layout: ThotLayout;

    constructor(repoDir: string) {
        this.layout = ensureThotLayout(repoDir);
    }

    scan(): WorkspaceTree {
        const tests = this.scanRoot('tests');
        const scripts = this.scanRoot('scripts');
        const plans = this.scanRoot('plans');

        // Cross-reference: which tests use which scripts.
        const usage = new Map<string, string[]>();
        walk(tests, node => {
            node.scriptRefs?.forEach(ref => {
                const list = usage.get(ref) ?? [];
                if (!list.includes(node.path)) list.push(node.path);
                usage.set(ref, list);
            });
        });
        walk(scripts, node => {
            if (node.type === 'script') node.usedBy = usage.get(node.path) ?? [];
        });
        const planUsage = new Map<string, string[]>();
        walk(tests, node => {
            if (node.plan) planUsage.set(node.plan, [...(planUsage.get(node.plan) ?? []), node.path]);
        });
        walk(plans, node => {
            if (node.type === 'plan') node.usedBy = planUsage.get(node.path) ?? [];
        });

        return { thotDir: this.layout.thotDir, tests, scripts, plans };
    }

    private scanRoot(root: WorkspaceRoot): TreeNode {
        const rootName = this.layout.rootNames[root];
        const node: TreeNode = { type: 'folder', name: rootName, path: rootName, children: [] };
        node.children = this.scanDir(this.layout.dirs[root], rootName, root);
        return node;
    }

    private scanDir(absDir: string, relDir: string, root: WorkspaceRoot): TreeNode[] {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
            return [];
        }

        // A test `<name>.py` owns the sibling `<name>/` folder (its baselines).
        const pyStems = new Set(
            entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.py')).map(e => e.name.slice(0, -3))
        );

        const folders: TreeNode[] = [];
        const files: TreeNode[] = [];

        for (const entry of entries) {
            const abs = path.join(absDir, entry.name);
            const rel = `${relDir}/${entry.name}`;

            if (entry.isDirectory()) {
                if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
                if (root === 'tests' && pyStems.has(entry.name)) continue;
                folders.push({ type: 'folder', name: entry.name, path: rel, children: this.scanDir(abs, rel, root) });
            } else if (entry.isFile()) {
                const file = this.describeFile(abs, rel, entry.name, root);
                if (file) files.push(file);
            }
        }

        const byName = (a: TreeNode, b: TreeNode) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        return [...folders.sort(byName), ...files.sort(byName)];
    }

    private describeFile(abs: string, rel: string, name: string, root: WorkspaceRoot): TreeNode | null {
        const lower = name.toLowerCase();
        const isPython = lower.endsWith('.py');
        if (root !== 'plans' && !isPython) return null;

        let content = '';
        let modifiedAt: string | undefined;
        try {
            content = fs.readFileSync(abs, 'utf8');
            modifiedAt = fs.statSync(abs).mtime.toISOString();
        } catch {
            return null;
        }

        const base: TreeNode = { type: 'file', name, path: rel, modifiedAt };
        if (root === 'plans' && lower.endsWith('.plan')) {
            const plan = parsePlan(content);
            return {
                ...base,
                type: 'plan',
                id: plan.id,
                title: plan.feature || name.slice(0, -5),
                description: plan.description || undefined,
                scenarios: plan.scenarios.length,
                stepCount: planSteps(plan).length,
                narrative: !!plan.narrative,
                fragments: plan.fragments.length,
                source: plan.source
            };
        }
        if (!isPython) return base;

        const header = readHeader(content);
        if (root === 'tests' && header?.kind === 'test') {
            const markers = findMarkers(content);
            const stem = name.slice(0, -3);
            return {
                ...base,
                type: 'test',
                id: header.attrs['id'],
                title: header.attrs['name'] || stem,
                description: header.attrs['description'],
                recorded: header.attrs['recorded'],
                steps: markers.filter(m => m.kind === 'step').map(m => m.attrs['type'] || 'step'),
                scriptRefs: markers.filter(isScriptReference).map(m => m.attrs['ref']),
                snippets: markers.filter(m => m.kind === 'snippet' && m.args[0] === 'begin').length,
                plan: header.attrs['plan'] || undefined,
                sections: markers.filter(m => m.kind === 'section').length,
                planSteps: markers.filter(m => m.kind === 'section' && m.attrs['plan-step']).map(m => m.attrs['plan-step']),
                planFragments: markers.filter(m => m.kind === 'section' && m.attrs['plan-fragment']).map(m => m.attrs['plan-fragment']),
                baselines: countFiles(path.join(path.dirname(abs), stem, 'baselines'))
            };
        }
        if (root === 'scripts' && header?.kind === 'script') {
            return {
                ...base,
                type: 'script',
                id: header.attrs['id'],
                title: header.attrs['name'] || name.slice(0, -3),
                description: header.attrs['description']
            };
        }
        return base;
    }
}

function countFiles(dir: string): number {
    try {
        return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).length;
    } catch {
        return 0;
    }
}

export function walk(node: TreeNode, visit: (node: TreeNode) => void): void {
    visit(node);
    node.children?.forEach(child => walk(child, visit));
}
