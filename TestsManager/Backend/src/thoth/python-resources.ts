import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseMarker } from './markers';

// Files shipped in TestsManager/python (bundled as resources/python in the
// desktop app): the thoth_visual runtime, pytest support files, requirements and
// the install/run scripts. THOTH_PYTHON_DIR overrides the location.

export function pythonResourcesDir(): string {
    const override = process.env.THOTH_PYTHON_DIR?.trim();
    // dist/thoth (build) and src/thoth (ts-node) are both three levels below TestsManager/.
    return override || path.resolve(__dirname, '..', '..', '..', 'python');
}

const cache = new Map<string, string>();

export function readPythonResource(name: string): string {
    let content = cache.get(name);
    if (content === undefined) {
        const file = path.join(pythonResourcesDir(), name);
        if (!fs.existsSync(file)) {
            throw new Error(`Python resource not found: ${file} (set THOTH_PYTHON_DIR to the Thoth python folder).`);
        }
        content = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
        cache.set(name, content);
    }
    return content;
}

/** Version from a `# thoth:lib name=.. version=N` first line (0 when absent). */
export function libVersion(content: string): number {
    const marker = parseMarker((content ?? '').split(/\r?\n/, 1)[0] ?? '');
    return marker?.kind === 'lib' ? Number(marker.attrs['version']) || 0 : 0;
}

/**
 * Writes `content` to `abs` when missing or when an older Thoth-generated
 * version is present. Files without the lib marker are user-owned: left alone.
 */
export function writeVersionedFile(abs: string, content: string): boolean {
    const version = libVersion(content);
    if (fs.existsSync(abs)) {
        const current = fs.readFileSync(abs, 'utf8');
        const marker = parseMarker(current.split(/\r?\n/, 1)[0]);
        const currentVersion = marker?.kind === 'lib' ? Number(marker.attrs['version']) || 0 : Infinity;
        if (currentVersion >= version) return false;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    return true;
}

export const thothVisualSource = () => readPythonResource('thoth_visual.py');
export const thothReportSource = () => readPythonResource('thoth_report.py');
export const conftestSource = () => readPythonResource('thoth_conftest.py');
export const pytestIniSource = () => readPythonResource('thoth_pytest.ini');
export const requirementsSource = () => readPythonResource('requirements.txt');

export const THOT_GITIGNORE = `# Written by Thoth Tests Manager
thoth-results/
reports/
__pycache__/
.pytest_cache/
`;

/**
 * Python support files a repository's thot/ folder needs to run tests:
 * lib/thoth_visual.py, lib/thoth_report.py (HTML report support), conftest.py (page fixture),
 * pytest.ini and .gitignore.
 * Missing files are created; Thoth-generated ones are upgraded; user files kept.
 */
export function ensurePythonSupport(thotDir: string, libDir: string): void {
    try {
        writeVersionedFile(path.join(libDir, 'thoth_visual.py'), thothVisualSource());
        writeVersionedFile(path.join(libDir, 'thoth_report.py'), thothReportSource());
        writeVersionedFile(path.join(thotDir, 'conftest.py'), conftestSource());
        const ini = path.join(thotDir, 'pytest.ini');
        if (!fs.existsSync(ini)) fs.writeFileSync(ini, pytestIniSource());
        const ignore = path.join(thotDir, '.gitignore');
        if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, THOT_GITIGNORE);
    } catch (error) {
        // Never block scanning/recording because the python folder is unavailable.
        console.error('Could not write Python support files:', (error as Error).message);
    }
}

// ---------------------------------------------------------------------------
// Python environment (venv) location
// ---------------------------------------------------------------------------

export function venvDir(): string {
    const override = process.env.THOTH_VENV?.trim();
    if (override) return override;
    const base = process.platform === 'win32'
        ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
        : path.join(os.homedir(), '.local', 'share');
    return path.join(base, 'Thoth', 'venv');
}

export function venvPython(): string {
    return process.platform === 'win32'
        ? path.join(venvDir(), 'Scripts', 'python.exe')
        : path.join(venvDir(), 'bin', 'python');
}
