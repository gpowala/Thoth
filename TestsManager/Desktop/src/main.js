// Thoth Tests Manager - desktop shell.
//
// This is a thin host around the two independent projects: it runs the
// Backend build output (Backend/dist) and the AI service (AiService/dist) on a bundled
// portable node.exe as separate child processes, and serves the Frontend build output through the
// privileged app:// protocol. Neither Backend nor Frontend knows about Electron;
// the only coupling points are:
//   - Backend env vars: PORT, THOTH_DATA_DIR, THOTH_PYTHON_DIR (install.bat, thoth_visual.py, ...), THOTH_AI_URL
//   - AI service env vars: PORT, THOTH_DATA_DIR (token fallback file, model, Copilot runtime state)
//   - Frontend runtime config: /config.json (overridden here with the real backend URL)
//   - Optional window.thothDesktop bridge (see preload.js)

const { app, BrowserWindow, dialog, ipcMain, protocol, net, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const netSocket = require('net');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const APP_SCHEME = 'app';
const APP_ORIGIN = `${APP_SCHEME}://thoth`;
const DEFAULT_BACKEND_PORT = 3000;
const BACKEND_START_TIMEOUT_MS = 60_000;
const DEFAULT_AI_PORT = 3100;
const AI_START_TIMEOUT_MS = 30_000;
const SMOKE_TEST = process.argv.includes('--smoke-test') || process.env.THOTH_DESKTOP_SMOKE_TEST === '1';

protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
]);

let mainWindow = null;
let backendProcess = null;
let aiProcess = null;
let backendUrl = null;
let quitting = false;

/** Where the Backend/Frontend build outputs and node.exe live (packaged vs. repo checkout). */
function resolveLayout() {
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    if (app.isPackaged) {
        const res = process.resourcesPath;
        return {
            backendDir: path.join(res, 'backend'),
            frontendDir: path.join(res, 'frontend'),
            pythonDir: path.join(res, 'python'),
            aiServiceDir: path.join(res, 'aiservice'),
            nodeExe: path.join(res, 'node', nodeName)
        };
    }

    // Development: use the sibling projects' build outputs directly.
    const testsManagerDir = path.resolve(__dirname, '..', '..');
    const bundledNode = path.resolve(__dirname, '..', 'resources', 'node', nodeName);
    return {
        backendDir: path.join(testsManagerDir, 'Backend'),
        frontendDir: path.join(testsManagerDir, 'Frontend', 'dist', 'thot-test-manager', 'browser'),
        pythonDir: path.join(testsManagerDir, 'python'),
        aiServiceDir: path.join(testsManagerDir, 'AiService'),
        nodeExe: process.env.THOTH_NODE || (fs.existsSync(bundledNode) ? bundledNode : 'node')
    };
}

function isPortFree(port) {
    return new Promise((resolve) => {
        const server = netSocket.createServer();
        server.once('error', () => resolve(false));
        server.once('listening', () => server.close(() => resolve(true)));
        server.listen(port);
    });
}

async function findFreePort(start, exclude = []) {
    for (let port = start; port < start + 100; port++) {
        if (!exclude.includes(port) && await isPortFree(port)) return port;
    }
    throw new Error(`No free port found in range ${start}-${start + 99}`);
}

function openLogStream(name = 'backend.log') {
    const logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    return fs.createWriteStream(path.join(logDir, name), { flags: 'a' });
}

function startBackend(layout, port, log, aiUrl) {
    const serverJs = path.join(layout.backendDir, 'dist', 'server.js');
    if (!fs.existsSync(serverJs)) {
        throw new Error(`Backend build output not found: ${serverJs}\nBuild it first (npm run build:all in TestsManager/Desktop).`);
    }

    const dataDir = app.getPath('userData');
    log.write(`\n=== ${new Date().toISOString()} starting backend: ${layout.nodeExe} ${serverJs} (PORT=${port}, THOTH_DATA_DIR=${dataDir}, THOTH_PYTHON_DIR=${layout.pythonDir}, THOTH_AI_URL=${aiUrl})\n`);

    // The Python venv defaults to %LOCALAPPDATA%\Thoth\venv (same default as python\install.bat);
    // THOTH_VENV in the environment overrides it for both.
    const child = spawn(layout.nodeExe, [serverJs], {
        cwd: layout.backendDir,
        env: { ...process.env, PORT: String(port), THOTH_DATA_DIR: dataDir, THOTH_PYTHON_DIR: layout.pythonDir, THOTH_AI_URL: aiUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
    });

    const forward = (target) => (chunk) => {
        log.write(chunk);
        target.write(`[backend] ${chunk}`);
    };
    child.stdout.on('data', forward(process.stdout));
    child.stderr.on('data', forward(process.stderr));
    return child;
}

/**
 * Starts the AI service (GitHub Copilot SDK). Optional: if it is missing or fails, the app
 * keeps working and the backend's /ai proxy reports "AI unavailable".
 */
function startAiService(layout, port, log) {
    const serverJs = path.join(layout.aiServiceDir, 'dist', 'server.js');
    if (!fs.existsSync(serverJs)) {
        log.write(`\n=== ${new Date().toISOString()} AI service not found: ${serverJs} (AI features unavailable)\n`);
        return null;
    }
    const dataDir = app.getPath('userData');
    log.write(`\n=== ${new Date().toISOString()} starting AI service: ${layout.nodeExe} ${serverJs} (PORT=${port}, THOTH_DATA_DIR=${dataDir})\n`);
    const child = spawn(layout.nodeExe, [serverJs], {
        cwd: layout.aiServiceDir,
        env: { ...process.env, PORT: String(port), THOTH_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
    });
    const forward = (target) => (chunk) => {
        log.write(chunk);
        target.write(`[ai] ${chunk}`);
    };
    child.stdout.on('data', forward(process.stdout));
    child.stderr.on('data', forward(process.stderr));
    child.on('error', (err) => log.write(`[desktop] AI service failed to start: ${err.message}\n`));
    child.on('exit', (code) => {
        if (!quitting) log.write(`[desktop] AI service exited (code ${code}); AI features are unavailable.\n`);
    });
    return child;
}
function probeHealth(url) {
    return new Promise((resolve) => {
        const req = http.get(`${url}/health`, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
        req.setTimeout(2000, () => req.destroy());
    });
}

/** Resolves once GET /health answers 200; rejects if the process dies or the timeout elapses. */
function waitForBackend(url, child, timeoutMs = BACKEND_START_TIMEOUT_MS, name = 'Backend') {
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (fn, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            child.off('exit', onExit);
            child.off('error', onError);
            fn(value);
        };
        const onExit = (code) => finish(reject, new Error(`${name} exited during startup (code ${code}).`));
        const onError = (err) => finish(reject, new Error(`Could not start ${name}: ${err.message}`));
        const timer = setTimeout(() => finish(reject, new Error(`Timed out waiting for ${name} to become ready.`)), timeoutMs);
        child.once('exit', onExit);
        child.once('error', onError);

        const poll = async () => {
            if (done) return;
            if (await probeHealth(url)) return finish(resolve);
            setTimeout(poll, 250);
        };
        poll();
    });
}

/** Serves the Angular build from app://thoth/ with SPA fallback and a generated config.json. */
function registerFrontendProtocol(frontendDir) {
    const root = path.resolve(frontendDir);
    const indexHtml = path.join(root, 'index.html');
    if (!fs.existsSync(indexHtml)) {
        throw new Error(`Frontend build output not found: ${indexHtml}\nBuild it first (npm run build:all in TestsManager/Desktop).`);
    }

    protocol.handle(APP_SCHEME, async (request) => {
        const { pathname } = new URL(request.url);
        const relative = decodeURIComponent(pathname);

        if (relative === '/config.json') {
            return new Response(JSON.stringify({ backendApiBaseUrl: backendUrl }), {
                headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
            });
        }

        const filePath = path.resolve(root, '.' + relative);
        const insideRoot = filePath.startsWith(root + path.sep);
        if (insideRoot && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            return net.fetch(pathToFileURL(filePath).toString());
        }
        // Anything else is a client-side Angular route.
        return net.fetch(pathToFileURL(indexHtml).toString());
    });
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        show: false,
        backgroundColor: '#121212',
        title: 'Thoth Tests Manager',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    mainWindow.setMenuBarVisibility(false);

    // External links open in the user's browser, never inside the app window.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith(APP_ORIGIN)) {
            event.preventDefault();
            if (/^https?:/i.test(url)) shell.openExternal(url);
        }
    });

    if (!SMOKE_TEST) mainWindow.once('ready-to-show', () => mainWindow.show());
    mainWindow.on('closed', () => { mainWindow = null; });
    return mainWindow;
}

function stopBackend() {
    if (backendProcess && backendProcess.exitCode === null) {
        backendProcess.kill();
    }
    backendProcess = null;
    if (aiProcess && aiProcess.exitCode === null) {
        aiProcess.kill();
    }
    aiProcess = null;
}

/** Headless self-check: Angular rendered, got config.json and actually called the backend. */
async function runSmokeTest() {
    const deadline = Date.now() + 30_000;
    let result = null;
    while (Date.now() < deadline) {
        result = await mainWindow.webContents.executeJavaScript(`(async () => {
            const config = await (await fetch('config.json', { cache: 'no-store' })).json();
            const health = await (await fetch(config.backendApiBaseUrl + '/health')).json();
            // AI service through the backend proxy: reachable, and the Copilot SDK + runtime load.
            const aiHealth = await fetch(config.backendApiBaseUrl + '/ai/health').then(r => r.json()).catch(e => ({ error: String(e) }));
            const aiStatus = await fetch(config.backendApiBaseUrl + '/ai/status').then(r => r.json()).catch(e => ({ error: String(e) }));
            const backendCalls = performance.getEntriesByType('resource')
                .map(e => e.name).filter(n => n.startsWith(config.backendApiBaseUrl + '/') && !n.endsWith('/health'));
            return {
                location: location.href,
                rendered: !!document.querySelector('app-root')?.children.length,
                desktopBridge: !!(window.thothDesktop && window.thothDesktop.isDesktop),
                config, health, backendCalls,
                ai: { health: aiHealth, sdk: aiStatus.sdk, tokenConfigured: aiStatus.tokenConfigured }
            };
        })()`);
        if (result.rendered && result.backendCalls.length > 0) break;
        await new Promise(r => setTimeout(r, 500));
    }
    const ok = !!(result && result.rendered && result.desktopBridge && result.health?.status === 'ok' && result.backendCalls.length > 0
        && result.ai?.health?.ok && result.ai?.sdk?.ok);
    const line = `[smoke-test] ${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(result)}`;
    console.log(line);
    // GUI builds have no attached console on Windows, so also persist the result.
    fs.writeFileSync(path.join(app.getPath('userData'), 'logs', 'smoke-test.log'), `${new Date().toISOString()} ${line}\n`);
    return ok;
}

function getJson(url) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
            });
        });
        req.on('error', reject);
        req.setTimeout(30_000, () => req.destroy(new Error('timeout')));
    });
}

/**
 * Startup check of the Python environment used to run recorded tests (python\install.bat).
 * Non-blocking: offers to open the Configuration page, where it can be installed/repaired.
 */
async function checkPythonEnvironment(log) {
    let status;
    try {
        status = await getJson(`${backendUrl}/python/status`);
    } catch (error) {
        log.write(`[desktop] python status check failed: ${error.message}\n`);
        return;
    }
    log.write(`[desktop] python: ${status.python.found ? status.python.version : 'not found'}, venv: ${status.venv.present ? status.venv.path : 'missing'}, ready: ${status.ready}\n`);
    const dismissed = path.join(app.getPath('userData'), 'python-check-dismissed');
    if (status.ready || fs.existsSync(dismissed) || !mainWindow) return;

    const detail = !status.python.found
        ? 'Python 3.9 or newer was not found. Install it from https://www.python.org/downloads/ (tick "Add python.exe to PATH"), then use Configuration > Python environment > Install / repair.'
        : `The Python environment for running tests is not set up yet (${status.venv.path}). Use Configuration > Python environment > Install / repair.`;
    const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Thoth Tests Manager',
        message: 'Running recorded tests needs a Python environment',
        detail,
        buttons: ['Open Configuration', 'Later', "Don't remind me"],
        defaultId: 0,
        cancelId: 1,
        noLink: true
    });
    if (response === 0) await mainWindow.loadURL(`${APP_ORIGIN}/configuration`);
    if (response === 2) fs.writeFileSync(dismissed, new Date().toISOString());
}

async function bootstrap() {
    const layout = resolveLayout();
    const log = openLogStream();

    const preferredPort = Number(process.env.THOTH_BACKEND_PORT) || DEFAULT_BACKEND_PORT;
    const port = await findFreePort(preferredPort);
    backendUrl = `http://localhost:${port}`;

    const aiPort = await findFreePort(Number(process.env.THOTH_AI_PORT) || DEFAULT_AI_PORT, [port]);
    const aiUrl = `http://127.0.0.1:${aiPort}`;
    const aiLog = openLogStream('ai-service.log');
    aiProcess = startAiService(layout, aiPort, aiLog);
    const aiReady = aiProcess
        ? waitForBackend(aiUrl, aiProcess, AI_START_TIMEOUT_MS, 'AI service')
            .then(() => console.log(`AI service ready at ${aiUrl}`))
            .catch((error) => aiLog.write(`[desktop] ${error.message} AI features are unavailable.\n`))
        : Promise.resolve();

    backendProcess = startBackend(layout, port, log, aiUrl);
    await waitForBackend(backendUrl, backendProcess);
    console.log(`Backend ready at ${backendUrl} (node: ${layout.nodeExe})`);

    backendProcess.on('exit', (code) => {
        if (quitting) return;
        dialog.showErrorBox('Thoth Tests Manager', `The backend stopped unexpectedly (code ${code}).\nSee ${path.join(app.getPath('userData'), 'logs', 'backend.log')}`);
        app.quit();
    });

    registerFrontendProtocol(layout.frontendDir);
    createWindow();
    await mainWindow.loadURL(`${APP_ORIGIN}/`);
    if (!SMOKE_TEST) checkPythonEnvironment(log).catch((error) => log.write(`[desktop] python check: ${error.message}\n`));

    if (SMOKE_TEST) {
        await aiReady;
        const ok = await runSmokeTest();
        quitting = true;
        stopBackend();
        app.exit(ok ? 0 : 1);
    }
}

ipcMain.handle('thoth:select-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
});

if (!SMOKE_TEST && !app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });

    app.whenReady().then(bootstrap).catch((error) => {
        console.error(error);
        quitting = true;
        stopBackend();
        if (!SMOKE_TEST) dialog.showErrorBox('Thoth Tests Manager failed to start', String((error && error.message) || error));
        app.exit(1);
    });

    app.on('before-quit', () => { quitting = true; stopBackend(); });
    app.on('window-all-closed', () => app.quit());
    process.on('exit', stopBackend);
}
