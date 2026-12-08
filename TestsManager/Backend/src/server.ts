import express, { Request, Response } from 'express';
import multer from 'multer';
import os from 'os';

import { HttpContext } from './utils/http-context';
import { RecordingService } from './recording/recording-service';
import { RecordingSession } from './recording/recording-session';
import { parseTargetMeta } from './recording/events/target-meta';
import { initDatabase, getRepository, getDefaultDatabasePath } from './database/context';
import { getConfig, setConfig } from './utils/app-config';
import { resolveDataPath } from './utils/data-dir';
import { RepositoryScanner, ThotLayout, ensureThotLayout } from './thoth/repository-scanner';
import { JobManager } from './python/jobs';
import { createAiProxy } from './ai/ai-proxy';
import { pythonStatus, resolveArtifact, startInstall, startTestRun } from './python/python-service';
import { listReports, resolveReportFile } from './python/report-service';
import {
    WorkspaceError,
    createFolder,
    createPlanFile,
    createScript,
    deleteItem,
    moveItem,
    readPlanFile,
    planUsage,
    anchorPlanFragments,
    readTestStructure,
    resolveTestImage,
    previewTestStructure,
    readWorkspaceFile,
    resolveWorkspacePath,
    sanitizeFolder,
    savePlanFile,
    saveTestStructure,
    updateScript
} from './thoth/workspace-service';
const simpleGit = require('simple-git');
const fs = require('fs');
const path = require('path');

const app = express();
// PORT env var (e.g. set by the desktop shell) > first CLI argument > 3000.
const port = Number(process.env.PORT) || Number(process.argv[2]) || 3000;

// AI features live in a separate service (THOTH_AI_URL); forward /ai/* unchanged,
// before the JSON parser so request bodies and SSE responses stream through.
app.use('/ai', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
}, createAiProxy());

app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  // Answer CORS preflight requests (needed for PUT/DELETE from the browser).
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use((req, res, next) => {
  req.query = Object.fromEntries(
      Object.entries(req.query).map(([key, value]) => [key, decodeURIComponent(value as string)])
  );
  next();
});

app.get('/health', (req: Request, res: Response) => {
  res.status(200).json({ status: 'ok' });
});

const httpContext = new HttpContext('http', os.hostname(), port);

const recordingService = new RecordingService(httpContext);
type DirectoryEntry = {
    name: string;
    path: string;
    hasChildren: boolean;
};

type DirectoryListResponse = {
    currentPath: string;
    parentPath: string;
    entries: DirectoryEntry[];
    isRoot: boolean;
};

const getWindowsDriveEntries = (): DirectoryEntry[] => {
    const entries: DirectoryEntry[] = [];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const letter of letters) {
        const drivePath = `${letter}:\\`;
        if (fs.existsSync(drivePath)) {
            entries.push({ name: drivePath, path: drivePath, hasChildren: true });
        }
    }
    return entries;
};

const hasChildDirectory = async (directoryPath: string) => {
    try {
        const dirents = await fs.promises.readdir(directoryPath, { withFileTypes: true });
        return dirents.some((dirent: any) => dirent.isDirectory());
    } catch (error) {
        return false;
    }
};

const listDirectoryEntries = async (directoryPath: string): Promise<DirectoryListResponse> => {
    const resolvedPath = path.resolve(directoryPath);
    const stats = await fs.promises.stat(resolvedPath);
    if (!stats.isDirectory()) {
        throw new Error('Path is not a directory.');
    }

    const dirents = await fs.promises.readdir(resolvedPath, { withFileTypes: true });
    const directoryEntries = await Promise.all(
        dirents
            .filter((dirent: any) => dirent.isDirectory())
            .map(async (dirent: any) => {
                const fullPath = path.join(resolvedPath, dirent.name);
                return {
                    name: dirent.name,
                    path: fullPath,
                    hasChildren: await hasChildDirectory(fullPath)
                };
            })
    );

    directoryEntries.sort((a, b) => a.name.localeCompare(b.name));

    const parsedRoot = path.parse(resolvedPath).root;
    const isRoot = process.platform !== 'win32' && resolvedPath === parsedRoot;
    const parentPath = process.platform === 'win32' && resolvedPath === parsedRoot ? '' : path.dirname(resolvedPath);

    return {
        currentPath: resolvedPath,
        parentPath: isRoot ? '' : parentPath,
        entries: directoryEntries,
        isRoot: isRoot
    };
};

app.get('/recording/session/create', async (req: Request, res: Response) => {
    const repositoryId = Number(req.query.repositoryId);
    let folder = '';
    let repositoryDir: string | undefined;
    try {
        folder = sanitizeFolder(req.query.folder as string | undefined);
        if (Number.isFinite(repositoryId) && repositoryId > 0) {
            repositoryDir = (await layoutFor(repositoryId)).repoDir;
        }
    } catch (error: any) {
        return sendError(res, error);
    }
    const session = recordingService.createSession({
        repositoryId: repositoryDir ? repositoryId : undefined,
        repositoryDir,
        folder,
        testName: (req.query.testName as string | undefined)?.trim() || undefined,
        description: (req.query.description as string | undefined)?.trim() || undefined
    });
    res.json({ guid: session.id, url: session.getConnectionString(), binding: session.binding });
});

// Live generated code + auto-save state of a session, pushed as Server-Sent Events:
//   event: code     { version, script, generatedAt, save }
//   event: save     { status, path, savedAt, message }
//   event: changed  {}  (model changed — clients may refresh events/inserts/sections)
app.get('/recording/session/live', (req: Request, res: Response) => {
    const guid = req.query.guid as string;
    const session = recordingService.getSession(guid);
    const live = recordingService.getLiveCode(guid);
    if (!session || !live) {
        return res.status(404).json({ error: 'Session not found.' });
    }
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*'
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('code', live.snapshot());

    const onCode = (snapshot: unknown) => send('code', snapshot);
    const onSave = (state: unknown) => send('save', state);
    const onChanged = () => send('changed', {});
    live.on('code', onCode);
    live.on('save', onSave);
    session.on('changed', onChanged);
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15000);

    req.on('close', () => {
        clearInterval(keepAlive);
        live.off('code', onCode);
        live.off('save', onSave);
        session.off('changed', onChanged);
    });
});

app.get('/recording/session/code', (req: Request, res: Response) => {
    const live = recordingService.getLiveCode(req.query.guid as string);
    if (!live) {
        return res.status(404).json({ error: 'Session not found.' });
    }
    res.json(live.snapshot());
});

// Explicit save (also used to overwrite after a conflict with force=true).
app.post('/recording/session/save', (req: Request, res: Response) => {
    const { guid, force } = req.body ?? {};
    const live = recordingService.getLiveCode(guid);
    if (!live) {
        return res.status(404).json({ error: 'Session not found.' });
    }
    res.json(live.saveNow(!!force));
});

app.get('/recording/session/destroy', (req: Request, res: Response) => {
    const { guid } = req.query;
    recordingService.destroySession(guid as string);
    res.sendStatus(200);
});

app.get('/recording/session/start', (req: Request, res: Response) => {
    const { guid } = req.query;
    recordingService.startSession(guid as string);
    res.sendStatus(200);
});

app.get('/recording/session/stop', (req: Request, res: Response) => {
    const { guid } = req.query;
    recordingService.stopSession(guid as string);
    res.sendStatus(200);
});

app.get('/recording/session/resume', (req: Request, res: Response) => {
    const { guid } = req.query;
    const resumed = recordingService.resumeSession(guid as string);
    if (resumed) {
        console.log(`Session ${guid} resumed successfully`);
        res.sendStatus(200);
    } else {
        console.log(`Session ${guid} could not be resumed (not found or not started)`);
        res.sendStatus(404);
    }
});

app.get('/recording/session/is-active', (req: Request, res: Response) => {
    const { guid } = req.query;
    const isActive = recordingService.isActive(guid as string);
    res.json({ isActive });
});

app.get('/recording/session/update', (req: Request, res: Response) => {
    const { guid, nextEventId } = req.query;

    const isActive = recordingService.isActive(guid as string);
    
    const nextEventIdNumber = Number(nextEventId);
    const events = recordingService.getRecordedEvents(guid as string);
    const newEvents = events.length >= nextEventIdNumber ? events.slice(nextEventIdNumber) : [];
    
    console.log(`Session ${guid} is ${isActive ? 'active' : 'inactive'} with ${newEvents.length} new events`);
    const session = recordingService.getSession(guid as string);
    // Poll fallback for the live code (SSE is preferred): included only when the client's version is stale.
    const live = recordingService.getLiveCode(guid as string)?.snapshot();
    const code = live && String(live.version) !== String(req.query.codeVersion ?? '') ? live : undefined;
    res.json({
        isActive: isActive,
        events: newEvents,
        inserts: session?.inserts ?? [],
        insertsVersion: session?.insertsVersion ?? 0,
        sections: session?.sections ?? [],
        planPath: session?.planPath ?? null,
        structureVersion: session?.structureVersion ?? 0,
        code,
        save: live?.save
    });
});

// Sections (Gherkin-like groups of recorded steps) and the plan the recording is bound to.
app.put('/recording/session/structure', async (req: Request, res: Response) => {
    const { guid, sections, planPath } = req.body ?? {};
    const session = recordingService.getSession(guid);
    if (!session) {
        return res.status(404).json({ error: 'Session not found.' });
    }
    try {
        let plan: string | null = null;
        if (planPath) {
            if (!session.binding.repositoryId) {
                return res.status(400).json({ error: 'Session is not bound to a repository.' });
            }
            const layout = await layoutFor(session.binding.repositoryId);
            plan = readPlanFile(layout, planPath).path;
        }
        recordingService.setStructure(guid, sections, plan);
        res.status(200).json({ sections: session.sections, planPath: session.planPath, structureVersion: session.structureVersion });
    } catch (error) {
        sendError(res, error);
    }
});

// Scripts / inline snippets inserted before or after recorded steps.
app.post('/recording/session/inserts', async (req: Request, res: Response) => {
    const { guid, ...request } = req.body ?? {};
    const session = recordingService.getSession(guid);
    if (!session) {
        return res.status(404).json({ error: 'Session not found.' });
    }
    if (request.kind !== 'script' && request.kind !== 'snippet') {
        return res.status(400).json({ error: 'kind must be "script" or "snippet".' });
    }
    if (request.side !== 'before' && request.side !== 'after') {
        return res.status(400).json({ error: 'side must be "before" or "after".' });
    }
    try {
        if (request.kind === 'script') {
            if (!session.binding.repositoryId) {
                return res.status(400).json({ error: 'Session is not bound to a repository.' });
            }
            const layout = await layoutFor(session.binding.repositoryId);
            const target = resolveWorkspacePath(layout, request.scriptPath, ['scripts']);
            if (!fs.existsSync(target.abs)) {
                return res.status(404).json({ error: 'Script not found.' });
            }
            request.scriptPath = target.rel;
        }
        const insert = recordingService.addInsert(guid, request);
        res.status(201).json({ insert, inserts: session.inserts, insertsVersion: session.insertsVersion });
    } catch (error) {
        sendError(res, error);
    }
});

app.delete('/recording/session/inserts', (req: Request, res: Response) => {
    const { guid, id } = req.query;
    const session = recordingService.getSession(guid as string);
    if (!session) {
        return res.status(404).json({ error: 'Session not found.' });
    }
    recordingService.removeInsert(guid as string, id as string);
    res.status(200).json({ inserts: session.inserts, insertsVersion: session.insertsVersion });
});

const storage = multer.memoryStorage();
const upload = multer({ storage: storage });

app.post('/recording/events/click', upload.single('clickview'), async (req: Request, res: Response) => {
  const { guid, x, y } = req.query;
  
  const xCoord = Number(x);
  const yCoord = Number(y);

  if (isNaN(xCoord) || isNaN(yCoord)) {
    return res.status(400).send('Missing or invalid x and y parameters. Must be numbers.');
  }

  if (!req.file) {
    return res.status(400).send('No image file uploaded.');
  }

  try {
    // Optional additive target envelope (selectors + DOM/visual classification).
    const target = parseTargetMeta(req.body?.metadata);
    const clientTime = Number(req.query.clientTime);
    recordingService.registerClickEvent(guid as string, xCoord, yCoord, req.file.buffer, target, clientTime);
    res.status(200).send('Image trimmed and saved successfully.');
  } catch (error) {
    console.error('Error processing image:', error);
    res.status(500).send('Error processing image.');
  }
});

app.post('/recording/events/area-select', upload.single('areaSelectView'), async (req: Request, res: Response) => {
  const { guid, top, bottom, left, right, dpr } = req.query;

  const topCoord = Number(top);
  const bottomCoord = Number(bottom);
  const leftCoord = Number(left);
  const rightCoord = Number(right);
  const devicePixelRatio = Number(dpr) || 1;

  if ([topCoord, bottomCoord, leftCoord, rightCoord].some(isNaN)) {
    return res.status(400).send('Missing or invalid top/bottom/left/right parameters. Must be numbers.');
  }

  if (!req.file) {
    return res.status(400).send('No image file uploaded.');
  }

  try {
    const clientTime = Number(req.query.clientTime);
    recordingService.registerAreaSelectEvent(guid as string, topCoord, bottomCoord, leftCoord, rightCoord, req.file.buffer, devicePixelRatio, clientTime);
    res.status(200).send('Area select event registered successfully.');
  } catch (error) {
    console.error('Error processing area-select image:', error);
    res.status(500).send('Error processing area-select image.');
  }
});

app.get('/recording/events/keypress', async (req: Request, res: Response) => {
    const { guid, key } = req.query;
    const clientTime = Number(req.query.clientTime);
    recordingService.registerKeypressEvent(guid as string, key as string, clientTime);
    res.status(200).send('Keypress event registered successfully.');
});

// Keystroke into an editable DOM field: carries the field target, so the backend
// buffers it into that field's input-event run instead of emitting a standalone
// keyboard text step (the visual/iframe GET path above).
app.post('/recording/events/keypress', upload.none(), async (req: Request, res: Response) => {
    const { guid } = req.query;
    const key = (req.body?.key as string) ?? '';
    const clientTime = Number(req.body?.clientTime);
    const target = parseTargetMeta(req.body?.metadata);
    recordingService.registerKeypressEvent(guid as string, key, clientTime, target);
    res.status(200).send('Keypress event registered successfully.');
});

app.post('/recording/events/scroll', upload.single('view'), async (req: Request, res: Response) => {
    const { guid } = req.query;
    const x = Number(req.body?.x);
    const y = Number(req.body?.y);

    if (isNaN(x) || isNaN(y)) {
        return res.status(400).send('Missing or invalid x/y.');
    }
    if (!req.file) {
        return res.status(400).send('No image file uploaded.');
    }

    try {
        const target = parseTargetMeta(req.body?.metadata);
        const clientTime = Number(req.body?.clientTime);
        recordingService.registerScrollEvent(guid as string, x, y, req.file.buffer, target, clientTime);
        res.status(200).send('Scroll event registered successfully.');
    } catch (error) {
        console.error('Error processing scroll event:', error);
        res.status(500).send('Error processing scroll event.');
    }
});

app.post('/recording/events/input', upload.single('view'), async (req: Request, res: Response) => {
    const { guid } = req.query;
    const controlType = (req.body?.controlType as string) || 'other';
    const value = (req.body?.value as string) ?? '';
    const checked = req.body?.checked === 'true';
    const selectedText = req.body?.selectedText as string | undefined;

    if (!req.file) {
        return res.status(400).send('No image file uploaded.');
    }

    try {
        const target = parseTargetMeta(req.body?.metadata);
        const clientTime = Number(req.body?.clientTime);
        // Supplementary gathered keystroke sequence (JSON); tolerate malformed input.
        let keys;
        try { keys = req.body?.keys ? JSON.parse(req.body.keys) : undefined; } catch { keys = undefined; }
        recordingService.registerInputEvent(guid as string, controlType as any, value, checked, req.file.buffer, target, selectedText, clientTime, keys);
        res.status(200).send('Input event registered successfully.');
    } catch (error) {
        console.error('Error processing input event:', error);
        res.status(500).send('Error processing input event.');
    }
});

app.post('/recording/events/navigation', upload.single('view'), async (req: Request, res: Response) => {
    const { guid } = req.query;
    const url = (req.body?.url as string) ?? '';
    const navType = ((req.body?.navType as string) || 'load') as any;

    if (!url) {
        return res.status(400).send('Missing url.');
    }
    if (!req.file) {
        return res.status(400).send('No image file uploaded.');
    }

    try {
        const clientTime = Number(req.body?.clientTime);
        recordingService.registerNavigationEvent(guid as string, url, navType, req.file.buffer, clientTime);
        res.status(200).send('Navigation event registered successfully.');
    } catch (error) {
        console.error('Error processing navigation event:', error);
        res.status(500).send('Error processing navigation event.');
    }
});

app.get('/recording/session/generate', async (req: Request, res: Response) => {
    const { guid, force } = req.query;
    const session = recordingService.getSession(guid as string);
    if (!session) {
        return res.status(404).json({ error: 'Session not found.' });
    }
    try {
        res.status(200).json(recordingService.generateProject(guid as string, { force: force === 'true' }));
    } catch (error) {
        console.error('Error generating script:', error);
        sendError(res, error, 'Failed to generate script.');
    }
});

const requireRepositoryExists = (repository: any) => {
    if (repository == null)
        throw Error('Repository does not exist');
}

const buildAuthenticatedUrl = (repository: any): string => {
    return repository.url.replace(
        'https://',
        `https://${encodeURIComponent(repository.user)}:${encodeURIComponent(repository.token)}@`
    );
};

const cloneGitRepository = async (repository: any) => {
    try {
        const targetDir = repository.directory;
        const authUrl = buildAuthenticatedUrl(repository);

        if (fs.existsSync(path.join(targetDir, '.git'))) {
            // Existing repository — pull the current branch using the provided credentials.
            const git = simpleGit(targetDir);
            const branch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
            await git.pull(authUrl, branch);
        } else {
            // New repository — clone into the target directory from its parent.
            const parentDir = path.dirname(targetDir);
            if (!fs.existsSync(parentDir)) {
                fs.mkdirSync(parentDir, { recursive: true });
            }
            await simpleGit(parentDir).clone(authUrl, targetDir);
        }
    } catch (error) {
        console.error(`Error cloning repository: ${error}`);
        throw error;
    }
}

const initializeThotRepository = async (repository: any) => {
    try {
        ensureThotLayout(repository.directory);
    } catch (error) {
        console.error('Error initializing repository:', error);
        throw error;
    }
}

app.get('/repository', async (req: Request, res: Response) => {
    const { name, url, user, token, directory } = req.query;

    if (!name || !url || !user || !token || !directory) {
        return res.status(400).json({ error: 'Name, URL, user, token, and directory are required fields' });
    }

    try {
        const Repository = getRepository();

        // If the selected folder is already a git repo, use it directly.
        // Otherwise treat it as the parent and clone into <directory>/<name>.
        const selectedDirectory = directory as string;
        const isExisting = fs.existsSync(path.join(selectedDirectory, '.git'));
        const targetDirectory = isExisting
            ? selectedDirectory
            : path.join(selectedDirectory, String(name));

        let repository: any = await Repository.findOne({ where: { name: name as string } });
        if (!repository) {
            repository = await Repository.create({
                name: name as string,
                url: url as string,
                user: user as string,
                token: token as string,
                directory: targetDirectory
            });
        }

        requireRepositoryExists(repository);
        await cloneGitRepository(repository);

        await initializeThotRepository(repository);

        res.status(201).json(repository);
    } catch (error) {
        console.error('Error creating repository:', error);
        res.status(500).json({ error: 'An error occurred while creating the repository' });
    }
});

app.get('/repositories', async (req: Request, res: Response) => {
    try {
        const repositories = await getRepository().findAll();
        res.status(200).json(repositories);
    } catch (error) {
        console.error('Error fetching repositories:', error);
        res.status(500).json({ error: 'An error occurred while fetching repositories' });
    }
});

app.delete('/repository', async (req: Request, res: Response) => {
    const { id } = req.query;

    if (!id) {
        return res.status(400).json({ error: 'Repository ID is required' });
    }

    try {
        const repository = await getRepository().findByPk(id as string);

        if (!repository) {
            return res.status(404).json({ error: 'Repository not found' });
        }

        await repository.destroy();
        res.status(200).json({ message: 'Repository successfully deleted' });
    } catch (error) {
        console.error('Error deleting repository:', error);
        res.status(500).json({ error: 'An error occurred while deleting the repository' });
    }
});

const stripUrlCredentials = (remoteUrl: string): { url: string; user: string } => {
    try {
        const parsed = new URL(remoteUrl);
        const user = parsed.username ? decodeURIComponent(parsed.username) : '';
        parsed.username = '';
        parsed.password = '';
        return { url: parsed.toString(), user };
    } catch {
        // Non-URL remotes (e.g. SSH git@host:org/repo.git) — return as-is.
        return { url: remoteUrl, user: '' };
    }
};

app.get('/repository/inspect', async (req: Request, res: Response) => {
    const requestedPath = (req.query.path as string | undefined)?.trim();
    if (!requestedPath) {
        return res.status(400).json({ error: 'A path is required.' });
    }

    try {
        const isGitRepo = fs.existsSync(path.join(requestedPath, '.git'));
        if (!isGitRepo) {
            return res.status(200).json({ isGitRepo: false });
        }

        const git = simpleGit(requestedPath);
        const remotes = await git.getRemotes(true);
        const origin = remotes.find((r: any) => r.name === 'origin') ?? remotes[0];
        const fetchUrl: string = origin?.refs?.fetch ?? '';
        let { url, user } = fetchUrl ? stripUrlCredentials(fetchUrl) : { url: '', user: '' };

        // Fallback: if the remote URL has no embedded username, use the local
        // git identity (user.name) as a hint for the access user.
        if (!user) {
            try {
                user = (await git.raw(['config', '--get', 'user.name'])).trim();
            } catch {
                // No user.name configured — leave it blank.
            }
        }

        let branch = '';
        try {
            branch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
        } catch {
            branch = '';
        }

        return res.status(200).json({
            isGitRepo: true,
            name: path.basename(requestedPath),
            url,
            user,
            branch
        });
    } catch (error) {
        console.error('Error inspecting repository:', error);
        return res.status(400).json({ error: 'Failed to inspect the selected directory.' });
    }
});

app.get('/configuration', async (req: Request, res: Response) => {
    const config = getConfig();
    res.status(200).json({
        databasePath: config.databasePath,
        defaultDatabasePath: getDefaultDatabasePath()
    });
});

app.put('/configuration', async (req: Request, res: Response) => {
    const databasePath = (req.body?.databasePath as string | undefined)?.trim();

    if (!databasePath) {
        return res.status(400).json({ error: 'databasePath is required.' });
    }

    const parentDir = path.dirname(databasePath);
    if (!fs.existsSync(parentDir)) {
        return res.status(400).json({ error: `Directory does not exist: ${parentDir}` });
    }

    try {
        // Changing the database ends all active recording sessions.
        const killed = recordingService.destroyAllSessions();

        // Persist and hot-reconnect to the new database.
        setConfig({ databasePath });
        await initDatabase(databasePath);

        console.log(`Database switched to ${databasePath} (${killed} session(s) terminated).`);
        res.status(200).json({
            databasePath,
            defaultDatabasePath: getDefaultDatabasePath(),
            terminatedSessions: killed
        });
    } catch (error) {
        console.error('Error updating configuration:', error);
        // Attempt to restore the previous database connection.
        try {
            await initDatabase(getConfig().databasePath);
        } catch (restoreError) {
            console.error('Error restoring previous database connection:', restoreError);
        }
        res.status(400).json({ error: 'Failed to switch database. Previous database restored.' });
    }
});

app.get('/configuration/default-repositories-directory', async (req: Request, res: Response) => {
    const defaultRepositoryDirectory = resolveDataPath('repositories', path.join(__dirname, '..', '..', 'repositories'));
    res.status(200).json({ defaultRepositoryDirectory: defaultRepositoryDirectory });
});

app.get('/filesystem/list', async (req: Request, res: Response) => {
    try {
        const requestedPath = (req.query.path as string | undefined)?.trim();
        if (!requestedPath) {
            if (process.platform === 'win32') {
                return res.status(200).json({
                    currentPath: '',
                    parentPath: '',
                    entries: getWindowsDriveEntries(),
                    isRoot: true
                });
            }

            const rootResponse = await listDirectoryEntries('/');
            return res.status(200).json({
                ...rootResponse,
                isRoot: true,
                parentPath: ''
            });
        }

        const response = await listDirectoryEntries(requestedPath);
        return res.status(200).json(response);
    } catch (error) {
        console.error('Error listing directories:', error);
        res.status(400).json({ error: 'Failed to list directories.' });
    }
});

// ---------------------------------------------------------------------------
// Workspace: thot/ folder of registered repositories (files are the source of truth)
// ---------------------------------------------------------------------------

async function layoutFor(repositoryId: number | string): Promise<ThotLayout> {
    const repository: any = await getRepository().findByPk(repositoryId as any);
    if (!repository) {
        throw new WorkspaceError('Repository not found.', 404);
    }
    if (!fs.existsSync(repository.directory)) {
        throw new WorkspaceError(`Repository directory does not exist: ${repository.directory}`, 404);
    }
    return ensureThotLayout(repository.directory);
}

function sendError(res: Response, error: unknown, fallback = 'Unexpected error.') {
    if (error instanceof WorkspaceError) {
        return res.status(error.status).json({ error: error.message });
    }
    console.error(error);
    return res.status(500).json({ error: (error as Error)?.message || fallback });
}

const repositoryInfo = (repository: any) => ({ id: repository.id, name: repository.name, directory: repository.directory });

const scanRepository = (repository: any) => {
    try {
        if (!fs.existsSync(repository.directory)) {
            return { repository: repositoryInfo(repository), error: `Directory not found: ${repository.directory}` };
        }
        return { repository: repositoryInfo(repository), ...new RepositoryScanner(repository.directory).scan() };
    } catch (error) {
        return { repository: repositoryInfo(repository), error: (error as Error).message };
    }
};

// All registered repositories with their tests/scripts/plans trees (rescanned per request).
app.get('/workspace', async (req: Request, res: Response) => {
    try {
        const repositories = await getRepository().findAll();
        res.status(200).json(repositories.map(scanRepository));
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/workspace/tree', async (req: Request, res: Response) => {
    try {
        const repository = await getRepository().findByPk(req.query.repositoryId as string);
        if (!repository) {
            return res.status(404).json({ error: 'Repository not found.' });
        }
        res.status(200).json(scanRepository(repository));
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/workspace/file', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        res.status(200).json(readWorkspaceFile(layout, req.query.path as string));
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/workspace/script', async (req: Request, res: Response) => {
    try {
        const { repositoryId, folder, name, description, body } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        const created = createScript(layout, { folder, name, description, body });
        res.status(201).json(readWorkspaceFile(layout, created));
    } catch (error) {
        sendError(res, error);
    }
});

app.put('/workspace/script', async (req: Request, res: Response) => {
    try {
        const { repositoryId, path: scriptPath, name, description, body } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        const updated = updateScript(layout, scriptPath, { name, description, body });
        res.status(200).json(readWorkspaceFile(layout, updated));
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/workspace/folder', async (req: Request, res: Response) => {
    try {
        const { repositoryId, path: folderPath } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        res.status(201).json({ path: createFolder(layout, folderPath) });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/workspace/move', async (req: Request, res: Response) => {
    try {
        const { repositoryId, from, to } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        res.status(200).json({ path: moveItem(layout, from, to) });
    } catch (error) {
        sendError(res, error);
    }
});

app.delete('/workspace/item', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        deleteItem(layout, req.query.path as string);
        res.status(200).json({ deleted: req.query.path });
    } catch (error) {
        sendError(res, error);
    }
});

// Tests bound to a plan, by plan step and by narrative fragment.
app.get('/workspace/plan/usage', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        res.status(200).json(planUsage(layout, req.query.path as string));
    } catch (error) {
        sendError(res, error);
    }
});

// Positions of fragments in an (unsaved) narrative: { narrative, fragments } -> anchored fragments.
app.post('/workspace/plan/anchor', (req: Request, res: Response) => {
    try {
        const { narrative, fragments } = req.body ?? {};
        res.status(200).json({ fragments: anchorPlanFragments(narrative, fragments) });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/workspace/plan', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        res.status(200).json(readPlanFile(layout, req.query.path as string));
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/workspace/plan', async (req: Request, res: Response) => {
    try {
        const { repositoryId, folder, name, description, narrative, textOnly } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        res.status(201).json(readPlanFile(layout, createPlanFile(layout, { folder, name, description, narrative, textOnly: !!textOnly })));
    } catch (error) {
        sendError(res, error);
    }
});

app.put('/workspace/plan', async (req: Request, res: Response) => {
    try {
        const { repositoryId, path: planPath, plan, modifiedAt } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        res.status(200).json(savePlanFile(layout, planPath, plan, modifiedAt));
    } catch (error) {
        sendError(res, error);
    }
});

// Sections + plan binding of an existing test, read from / written back to its # thoth: comments.
// Re-rendered script for unsaved section/plan edits (live Code tab of a reopened test).
app.post('/workspace/test/structure/preview', async (req: Request, res: Response) => {
    try {
        const { repositoryId, path: testPath, plan, sections, items } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        res.status(200).json({ script: previewTestStructure(layout, testPath, { plan: plan ?? null, sections: Array.isArray(sections) ? sections : [], items: Array.isArray(items) ? items : undefined }) });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/workspace/test/structure', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        res.status(200).json(readTestStructure(layout, req.query.path as string));
    } catch (error) {
        sendError(res, error);
    }
});

app.put('/workspace/test/structure', async (req: Request, res: Response) => {
    try {
        const { repositoryId, path: testPath, plan, sections, items, modifiedAt } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        res.status(200).json(saveTestStructure(layout, testPath, { plan: plan ?? null, sections: Array.isArray(sections) ? sections : [], items: Array.isArray(items) ? items : undefined, modifiedAt }));
    } catch (error) {
        sendError(res, error);
    }
});

// Baseline images of a test (edit mode step cards).
app.get('/workspace/test/image', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(resolveTestImage(layout, req.query.path as string));
    } catch (error) {
        sendError(res, error);
    }
});

// ---------------------------------------------------------------------------
// Python environment + test runs (streamed jobs)
// ---------------------------------------------------------------------------

const jobs = new JobManager();

app.get('/python/status', async (req: Request, res: Response) => {
    try {
        res.status(200).json(await pythonStatus());
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/python/install', (req: Request, res: Response) => {
    try {
        res.status(202).json(startInstall(jobs).summary());
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/tests/run', async (req: Request, res: Response) => {
    try {
        const { repositoryId, path: testPath, headed } = req.body ?? {};
        const layout = await layoutFor(repositoryId);
        res.status(202).json(startTestRun(jobs, layout, testPath, { headed: !!headed }).summary());
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/jobs/:id', (req: Request, res: Response) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    res.status(200).json({ ...job.summary(), lines: job.lines });
});

app.post('/jobs/:id/cancel', (req: Request, res: Response) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    job.cancel();
    res.status(200).json(job.summary());
});

// SSE: replays the output so far, then streams `line` events and a final `done`.
app.get('/jobs/:id/stream', (req: Request, res: Response) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*'
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('start', job.summary());
    job.lines.forEach(line => send('line', line));
    if (job.status !== 'running') {
        send('done', job.summary());
        return res.end();
    }
    const onLine = (line: string) => send('line', line);
    const onDone = (summary: unknown) => {
        send('done', summary);
        res.end();
    };
    job.on('line', onLine);
    job.once('done', onDone);
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    req.on('close', () => {
        clearInterval(keepAlive);
        job.off('line', onLine);
        job.off('done', onDone);
    });
});

// Playwright HTML reports of test runs (thot/reports/<run>/index.html, trace viewer, traces).
// Served over HTTP because the report's trace viewer needs a service worker.
app.get('/reports/:repositoryId/*', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.params.repositoryId);
        const file = resolveReportFile(layout, (req.params as Record<string, string>)[0]);
        if (!file) return res.status(404).send('Not found');
        if (/\.html$/i.test(file)) res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(file);
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/workspace/reports', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        res.json(listReports(layout, (req.query.target as string) || undefined).slice(0, Number(req.query.limit) || 20));
    } catch (error) {
        sendError(res, error);
    }
});

// Failure images (thoth-results) of a test run.
app.get('/workspace/artifact', async (req: Request, res: Response) => {
    try {
        const layout = await layoutFor(req.query.repositoryId as string);
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(resolveArtifact(layout, req.query.path as string));
    } catch (error) {
        sendError(res, error);
    }
});

const bootstrap = async () => {
  const config = getConfig();
  await initDatabase(config.databasePath);

  app.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
  });
};

bootstrap().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
