import fs from 'fs';
import path from 'path';
import type * as CopilotSdk from '@microsoft/copilot-sdk' with { 'resolution-mode': 'import' };
import { redact } from './redact';

/** The subset of the SDK's CopilotSession the service uses. */
export interface AiSession {
  sendAndWait(options: { prompt: string; responseSchema?: unknown }, timeout?: number): Promise<{ data?: { content?: string } } | undefined>;
  disconnect(): Promise<void>;
  /** Typed session events (used for `session.auto_mode_resolved`). */
  on?(eventType: string, handler: (event: { data?: { chosenModel?: string } }) => void): () => void;
}

export interface AiSessionOptions {
  model?: string;
  systemMessage: { mode: 'replace'; content: string };
  tools: { availableTools: string[] };
  permissions: { onRequest: (request: unknown) => { kind: 'reject'; feedback?: string } };
}

export interface AiModel {
  id: string;
  name?: string;
  policy?: { state?: string };
  capabilities?: { supports?: { reasoning_effort?: string[]; structured_outputs?: boolean } };
}

export interface AiAuthStatus {
  isAuthenticated: boolean;
  authType?: string;
  host?: string;
  login?: string;
  statusMessage?: string;
}

/** The subset of the SDK's CopilotClient the service uses. */
export interface AiClient {
  start(): Promise<void>;
  stop(): Promise<unknown>;
  getStatus(): Promise<{ version: string; protocolVersion?: number }>;
  getAuthStatus(): Promise<AiAuthStatus>;
  listModels(): Promise<AiModel[]>;
  createSession(options: AiSessionOptions): Promise<AiSession>;
}

export type ClientFactory = (options: { token: string; baseDirectory: string }) => AiClient;

export const SDK_PACKAGE = '@microsoft/copilot-sdk';

export interface SdkInfo {
  package: string;
  version?: string;
  ok: boolean;
  error?: string;
}

const findPackageJson = (resolved: string): string | undefined => {
  let dir = path.dirname(resolved);
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
      if (pkg.name === SDK_PACKAGE) {
        return pkg.version;
      }
    }
    dir = path.dirname(dir);
  }
  return undefined;
};

let sdkInfoCache: SdkInfo | undefined;

/** Whether the SDK (and its platform runtime package) can be loaded. */
export const sdkInfo = (): SdkInfo => {
  if (sdkInfoCache) {
    return sdkInfoCache;
  }
  try {
    const resolved = require.resolve(SDK_PACKAGE);
    const version = findPackageJson(resolved);
    require(SDK_PACKAGE);
    const platformPackage = `${SDK_PACKAGE}-${process.platform}-${process.arch}`;
    try {
      require.resolve(`${platformPackage}/package.json`, { paths: [path.dirname(resolved)] });
    } catch {
      sdkInfoCache = { package: SDK_PACKAGE, version, ok: false, error: `The Copilot runtime package ${platformPackage} is missing.` };
      return sdkInfoCache;
    }
    sdkInfoCache = { package: SDK_PACKAGE, version, ok: true };
  } catch (err) {
    sdkInfoCache = { package: SDK_PACKAGE, ok: false, error: redact(err) };
  }
  return sdkInfoCache;
};

/** Real client: in-process Copilot runtime, explicit per-user state folder, token auth only. */
export const sdkClientFactory: ClientFactory = ({ token, baseDirectory }) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sdk = require(SDK_PACKAGE) as typeof CopilotSdk;
  const client = new sdk.CopilotClient({
    mode: 'empty',
    runtime: sdk.RuntimeConnection.forDefault({ baseDirectory }),
    github: { token, useLoggedInUser: false },
    observability: { logLevel: 'error' },
  });
  return client as unknown as AiClient;
};

export type AiErrorCode =
  | 'not_configured'
  | 'not_authenticated'
  | 'unsupported_token'
  | 'sdk_unavailable'
  | 'rate_limited'
  | 'model_unavailable'
  | 'timeout'
  | 'invalid_output'
  | 'bad_request'
  | 'upstream';

export class AiError extends Error {
  constructor(readonly code: AiErrorCode, message: string, readonly status = 502) {
    super(message);
  }
}

/** Maps SDK/runtime failures to stable error codes with token-free messages. */
export const toAiError = (err: unknown, secrets: Array<string | undefined> = []): AiError => {
  if (err instanceof AiError) {
    return err;
  }
  const message = redact(err, secrets);
  if (/not authenticated|unauthori[sz]ed|bad credentials|\b401\b|authenticate first/i.test(message)) {
    return new AiError('not_authenticated', `GitHub rejected the token or it has no Copilot access. ${message}`.trim(), 401);
  }
  if (/rate limit|\b429\b|quota/i.test(message)) {
    return new AiError('rate_limited', message, 429);
  }
  if (/timed? ?out|timeout/i.test(message)) {
    return new AiError('timeout', message, 504);
  }
  if (/model .*(not|unavailable|unsupported)|unknown model|not available/i.test(message)) {
    return new AiError('model_unavailable', message, 400);
  }
  return new AiError('upstream', message || 'The Copilot request failed.', 502);
};

/** Rejects every tool or extension permission request: AI calls here never run tools. */
export const denyAll = () => ({ kind: 'reject' as const, feedback: 'Tools are disabled for Thoth AI requests.' });

/**
 * Owns one Copilot client per token. Each AI request uses its own short-lived session
 * with a fixed system message, no tools and all permissions denied.
 */
export class CopilotGateway {
  private client?: AiClient;
  private clientToken?: string;
  private pending?: { token: string; promise: Promise<AiClient> };

  constructor(private readonly factory: ClientFactory, private readonly baseDirectory: string) {}

  async clientFor(token: string): Promise<AiClient> {
    if (this.client && this.clientToken === token) {
      return this.client;
    }
    if (this.pending?.token === token) {
      return this.pending.promise;
    }
    await this.reset();
    const promise = this.startClient(token);
    this.pending = { token, promise };
    try {
      const client = await promise;
      this.client = client;
      this.clientToken = token;
      return client;
    } finally {
      if (this.pending?.promise === promise) {
        this.pending = undefined;
      }
    }
  }

  /** Runs `fn` with a throwaway client (used to test a token before it is saved). */
  async withTemporaryClient<T>(token: string, fn: (client: AiClient) => Promise<T>): Promise<T> {
    const client = await this.startClient(token);
    try {
      return await fn(client);
    } finally {
      await client.stop().catch(() => undefined);
    }
  }

  async reset(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.clientToken = undefined;
    if (client) {
      await client.stop().catch(() => undefined);
    }
  }

  async runStructured(options: {
    token: string;
    model?: string;
    system: string;
    prompt: string;
    responseSchema: unknown;
    timeoutMs: number;
  }): Promise<{ content: string; model?: string }> {
    const client = await this.clientFor(options.token);
    const session = await client.createSession({
      model: options.model,
      systemMessage: { mode: 'replace', content: options.system },
      tools: { availableTools: [] },
      permissions: { onRequest: denyAll },
    });
    // With model "auto" the runtime routes to a concrete model and reports which one.
    let resolved: string | undefined;
    const off = session.on?.('session.auto_mode_resolved', event => {
      resolved = event.data?.chosenModel || resolved;
    });
    try {
      const message = await session.sendAndWait({ prompt: options.prompt, responseSchema: options.responseSchema }, options.timeoutMs);
      const content = message?.data?.content;
      if (!content) {
        throw new AiError('invalid_output', 'Copilot returned no answer.');
      }
      return { content, model: resolved };
    } finally {
      off?.();
      await session.disconnect().catch(() => undefined);
    }
  }

  private async startClient(token: string): Promise<AiClient> {
    const client = this.factory({ token, baseDirectory: this.baseDirectory });
    try {
      await client.start();
      return client;
    } catch (err) {
      await client.stop().catch(() => undefined);
      throw err;
    }
  }
}
