import express, { NextFunction, Request, Response } from 'express';
import { AiError, AiAuthStatus, CopilotGateway, SdkInfo, toAiError } from './copilot';
import { generatePlan, GenerateStage, validateGenerateRequest } from './plans';
import { redact } from './redact';
import { SettingsStore } from './settings';
import { TokenStore, tokenHint, tokenKind, validateToken, CLASSIC_TOKEN_MESSAGE } from './token-store';

export const DEFAULT_MODEL = 'auto';

export interface AppDeps {
  tokens: TokenStore;
  settings: SettingsStore;
  gateway: CopilotGateway;
  sdk: () => SdkInfo;
  version: string;
  timeoutMs?: number;
  log?: (line: string) => void;
}

interface CachedAuth {
  token: string;
  at: number;
  auth: AiAuthStatus | null;
  runtimeVersion?: string;
  error?: { code: string; message: string };
}

const AUTH_CACHE_MS = 60_000;

export const createApp = (deps: AppDeps) => {
  const app = express();
  const log = deps.log ?? ((line: string) => console.log(line));
  const timeoutMs = deps.timeoutMs ?? 120_000;
  let authCache: CachedAuth | undefined;

  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Method, path, status and duration only: request bodies may carry a token.
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => log(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - started}ms`));
    next();
  });

  const currentToken = () => deps.tokens.read();
  const model = () => deps.settings.read().model ?? DEFAULT_MODEL;

  const requireToken = (): string => {
    const { token } = currentToken();
    if (!token) {
      throw new AiError('not_configured', 'No GitHub token is configured for AI features.', 409);
    }
    return token;
  };

  const requireSdk = () => {
    const sdk = deps.sdk();
    if (!sdk.ok) {
      throw new AiError('sdk_unavailable', sdk.error ?? 'The GitHub Copilot SDK could not be loaded.', 503);
    }
  };

  const sendError = (res: Response, err: unknown, secrets: Array<string | undefined> = []) => {
    const aiError = toAiError(err, [currentToken().token, ...secrets]);
    log(`error ${aiError.code}: ${redact(aiError.message, [currentToken().token, ...secrets])}`);
    res.status(aiError.status).json({ error: aiError.message, code: aiError.code });
  };

  const checkAuth = async (token: string, refresh: boolean): Promise<CachedAuth> => {
    if (!refresh && authCache && authCache.token === token && Date.now() - authCache.at < AUTH_CACHE_MS) {
      return authCache;
    }
    try {
      const client = await deps.gateway.clientFor(token);
      const [auth, status] = await Promise.all([client.getAuthStatus(), client.getStatus()]);
      authCache = { token, at: Date.now(), auth: { ...auth, statusMessage: auth.statusMessage && redact(auth.statusMessage, [token]) }, runtimeVersion: status.version };
    } catch (err) {
      const aiError = toAiError(err, [token]);
      authCache = { token, at: Date.now(), auth: null, error: { code: aiError.code, message: aiError.message } };
    }
    return authCache;
  };

  const statusBody = async (refresh: boolean) => {
    const { token, source } = currentToken();
    const sdk = deps.sdk();
    const body: Record<string, unknown> = {
      service: 'thoth-ai',
      version: deps.version,
      tokenConfigured: !!token,
      tokenHint: tokenHint(token),
      tokenSource: source,
      tokenKind: token ? tokenKind(token) : undefined,
      tokenWarning: token && tokenKind(token) === 'classic' ? CLASSIC_TOKEN_MESSAGE : undefined,
      envOverride: deps.tokens.envOverride(),
      model: model(),
      sdk,
      auth: null,
    };
    if (token && sdk.ok) {
      const checked = await checkAuth(token, refresh);
      body.auth = checked.auth ? { isAuthenticated: checked.auth.isAuthenticated, login: checked.auth.login, host: checked.auth.host, message: checked.auth.statusMessage } : null;
      body.runtimeVersion = checked.runtimeVersion;
      body.error = checked.error;
    }
    return body;
  };

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'thoth-ai', version: deps.version });
  });

  app.get('/status', async (req, res) => {
    try {
      res.json(await statusBody(req.query.refresh === '1' || req.query.refresh === 'true'));
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/models', async (_req, res) => {
    try {
      requireSdk();
      const token = requireToken();
      const client = await deps.gateway.clientFor(token);
      const models = await client.listModels();
      res.json({
        current: model(),
        models: models.map(m => ({
          id: m.id,
          name: m.name ?? m.id,
          enabled: m.policy?.state ? m.policy.state === 'enabled' : true,
          structuredOutputs: m.capabilities?.supports?.structured_outputs,
        })),
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.put('/config', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { token?: unknown; model?: unknown };
    const newToken = typeof body.token === 'string' ? body.token.trim() : undefined;
    try {
      if (body.token !== undefined) {
        if (body.token === null || newToken === '') {
          deps.tokens.clear();
        } else if (newToken !== undefined) {
          const problem = validateToken(newToken);
          if (problem) {
            throw new AiError(tokenKind(newToken) === 'classic' ? 'unsupported_token' : 'bad_request', problem, 400);
          }
          deps.tokens.save(newToken);
        } else {
          throw new AiError('bad_request', 'token must be a string or null.', 400);
        }
        authCache = undefined;
        await deps.gateway.reset();
      }
      if (body.model !== undefined) {
        if (body.model !== null && (typeof body.model !== 'string' || body.model.length > 200)) {
          throw new AiError('bad_request', 'model must be a model id string or null.', 400);
        }
        const value = typeof body.model === 'string' ? body.model.trim() : '';
        deps.settings.write(value && value !== DEFAULT_MODEL ? { model: value } : {});
      }
      res.json(await statusBody(false));
    } catch (err) {
      sendError(res, err, [newToken]);
    }
  });

  app.post('/test-connection', async (req, res) => {
    const unsaved = typeof req.body?.token === 'string' ? req.body.token.trim() : undefined;
    const started = Date.now();
    try {
      requireSdk();
      if (unsaved) {
        const problem = validateToken(unsaved);
        if (problem) {
          throw new AiError(tokenKind(unsaved) === 'classic' ? 'unsupported_token' : 'bad_request', problem, 400);
        }
      }
      const token = unsaved || requireToken();
      const run = async (client: { getAuthStatus(): Promise<AiAuthStatus>; listModels(): Promise<unknown[]>; getStatus(): Promise<{ version: string }> }) => {
        const auth = await client.getAuthStatus();
        if (!auth.isAuthenticated) {
          return { ok: false, code: 'not_authenticated', error: `GitHub did not accept the token: ${redact(auth.statusMessage ?? 'not authenticated', [token])}.` };
        }
        const [models, status] = await Promise.all([client.listModels(), client.getStatus()]);
        return { ok: true, login: auth.login, host: auth.host, modelCount: models.length, runtimeVersion: status.version };
      };
      // Always a fresh client: the shared one caches the account and model list.
      const result = await deps.gateway.withTemporaryClient(token, run);
      if (!unsaved) {
        authCache = undefined;
      }
      res.json({ ...result, latencyMs: Date.now() - started });
    } catch (err) {
      const aiError = toAiError(err, [currentToken().token, unsaved]);
      if (aiError.code === 'not_authenticated') {
        return res.json({ ok: false, code: aiError.code, error: aiError.message, latencyMs: Date.now() - started });
      }
      sendError(res, aiError, [unsaved]);
    }
  });

  app.post('/plans/generate', async (req, res) => {
    const wantsStream = (req.headers.accept ?? '').includes('text/event-stream');
    let token: string | undefined;
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    try {
      requireSdk();
      const request = validateGenerateRequest(req.body);
      token = requireToken();
      const useModel = request.model ?? model();
      if (!wantsStream) {
        const result = await generatePlan(deps.gateway, token, useModel, request, timeoutMs);
        return res.json(result);
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      send('progress', { stage: 'connecting' satisfies GenerateStage });
      const result = await generatePlan(deps.gateway, token, useModel, request, timeoutMs, stage => send('progress', { stage }));
      send('result', result);
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        return sendError(res, err);
      }
      const aiError = toAiError(err, [token]);
      log(`error ${aiError.code}: ${aiError.message}`);
      send('error', { code: aiError.code, error: aiError.message });
      res.end();
    }
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    sendError(res, err);
  });

  return app;
};
