import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../src/app';
import { AiClient, AiSessionOptions, ClientFactory, CopilotGateway, SdkInfo } from '../src/copilot';
import { anchorQuotes, buildPrompt, GeneratedPlan, locateQuote, parsePlan } from '../src/plans';
import { redact } from '../src/redact';
import { SettingsStore } from '../src/settings';
import { FileBackend, TokenBackend, TokenStore, tokenHint, validateToken } from '../src/token-store';

const GOOD_TOKEN = 'github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz_9876WXYZ';
const OTHER_TOKEN = 'gho_abcdefghijklmnopqrstuvwxyz0123456789';
const CLASSIC_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

class MemoryBackend implements TokenBackend {
  value?: string;
  constructor(readonly name: 'keyring' | 'file', private readonly broken = false) {}
  get() { if (this.broken) throw new Error('keyring unavailable'); return this.value; }
  set(token: string) { if (this.broken) throw new Error('keyring unavailable'); this.value = token; }
  clear() { if (this.broken) throw new Error('keyring unavailable'); this.value = undefined; }
}

interface MockState {
  authenticated: Set<string>;
  answers: string[];
  sessions: AiSessionOptions[];
  prompts: string[];
  started: string[];
  stopped: number;
  throwOnSend?: Error;
  /** Model reported through `session.auto_mode_resolved` (for model "auto"). */
  chosenModel?: string;
}

const mockFactory = (state: MockState): ClientFactory => ({ token }) => {
  const client: AiClient = {
    async start() { state.started.push(token); },
    async stop() { state.stopped++; return []; },
    async getStatus() { return { version: '9.9.9' }; },
    async getAuthStatus() {
      return state.authenticated.has(token)
        ? { isAuthenticated: true, login: 'octocat', host: 'https://github.com', authType: 'token' }
        : { isAuthenticated: false, statusMessage: 'Not authenticated' };
    },
    async listModels() {
      if (!state.authenticated.has(token)) throw new Error('Request models.list failed with message: Not authenticated. Please authenticate first.');
      return [{ id: 'auto', name: 'Auto' }, { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', policy: { state: 'enabled' } }];
    },
    async createSession(options) {
      state.sessions.push(options);
      const handlers: Array<(e: { data?: { chosenModel?: string } }) => void> = [];
      return {
        on(type, handler) {
          if (type === 'session.auto_mode_resolved') handlers.push(handler);
          return () => handlers.splice(handlers.indexOf(handler), 1);
        },
        async sendAndWait({ prompt }) {
          state.prompts.push(prompt);
          if (state.chosenModel) handlers.forEach(h => h({ data: { chosenModel: state.chosenModel } }));
          if (state.throwOnSend) throw state.throwOnSend;
          const content = state.answers.shift();
          return content === undefined ? undefined : { data: { content } };
        },
        async disconnect() { /* noop */ },
      };
    },
  };
  return client;
};

const validPlan = (quote = 'signs in') => JSON.stringify({
  feature: 'Checkout',
  description: '',
  scenarios: [{ name: 'Pay', steps: [
    { keyword: 'Given', text: 'the customer signs in', quote },
    { keyword: 'Then', text: 'the order is confirmed', quote: 'something the narrative never said' },
  ] }],
});

describe('token store', () => {
  it('prefers the env override, then the first working backend', () => {
    const keyring = new MemoryBackend('keyring');
    const file = new MemoryBackend('file');
    let env: string | undefined = OTHER_TOKEN;
    const store = new TokenStore([keyring, file], () => env);
    keyring.value = GOOD_TOKEN;
    assert.deepEqual(store.read(), { token: OTHER_TOKEN, source: 'env' });
    env = undefined;
    assert.deepEqual(store.read(), { token: GOOD_TOKEN, source: 'keyring' });
  });

  it('falls back to the file when the keyring fails and removes stale copies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-ai-'));
    try {
      const file = new FileBackend(path.join(dir, 'token.json'));
      const store = new TokenStore([new MemoryBackend('keyring', true), file], () => undefined);
      assert.equal(store.save(GOOD_TOKEN), 'file');
      assert.deepEqual(store.read(), { token: GOOD_TOKEN, source: 'file' });

      const keyring = new MemoryBackend('keyring');
      const healthy = new TokenStore([keyring, file], () => undefined);
      assert.equal(healthy.save(OTHER_TOKEN), 'keyring');
      assert.equal(file.get(), undefined, 'the fallback file is cleared once the keyring works');
      healthy.clear();
      assert.deepEqual(healthy.read(), { source: 'none' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows only the last four characters and rejects classic tokens', () => {
    assert.equal(tokenHint(GOOD_TOKEN), '••••WXYZ');
    assert.match(validateToken(CLASSIC_TOKEN) ?? '', /Classic personal access tokens/);
    assert.equal(validateToken(GOOD_TOKEN), undefined);
    assert.ok(validateToken('short'));
  });

  it('redacts known secrets and anything that looks like a GitHub token', () => {
    const text = redact(new Error(`bad ${GOOD_TOKEN} and gho_zzzzzzzzzzzzzzzzzzzz and custom-secret-1`), ['custom-secret-1']);
    assert.ok(!text.includes(GOOD_TOKEN) && !text.includes('gho_zzzz') && !text.includes('custom-secret-1'));
  });
});

describe('plan output checks', () => {
  it('parses fenced JSON, rejects empty scenarios and clears quotes not in the narrative', () => {
    const plan: GeneratedPlan = parsePlan('```json\n' + validPlan() + '\n```');
    const narrative = 'A customer   signs in and pays.';
    assert.deepEqual(anchorQuotes(plan, narrative), { anchored: 1, unmatched: 1 });
    assert.deepEqual(plan.scenarios[0].steps[0], { keyword: 'Given', text: 'the customer signs in', quote: 'signs in', start: 13, end: 21 });
    assert.equal(plan.scenarios[0].steps[1].quote, '');
    assert.equal(plan.scenarios[0].steps[1].start, undefined);
    assert.throws(() => parsePlan('{"feature":"x","description":"","scenarios":[]}'), /plan schema/);
    assert.throws(() => parsePlan('not json'), /not valid JSON/);
  });

  it('locates quotes ignoring case and whitespace, in narrative order, returning original text', () => {
    const narrative = 'Open the cart.\nThen   OPEN the\n  cart again.';
    const first = locateQuote(narrative, 'open the cart')!;
    assert.equal(narrative.slice(first.start, first.end), 'Open the cart');
    const second = locateQuote(narrative, 'open the cart', first.end)!;
    assert.equal(narrative.slice(second.start, second.end), 'OPEN the\n  cart');
    assert.equal(locateQuote(narrative, 'checkout'), null);

    const plan = parsePlan(JSON.stringify({ feature: 'F', description: '', scenarios: [{ name: 'S', steps: [
      { keyword: 'Given', text: 'a', quote: 'open the cart' }, { keyword: 'When', text: 'b', quote: 'open  the cart' },
    ] }] }));
    anchorQuotes(plan, narrative);
    assert.deepEqual(plan.scenarios[0].steps.map(s => [s.quote, s.start]), [['Open the cart', 0], ['OPEN the\n  cart', second.start]]);
  });

  it('includes existing gherkin, notes, instructions and the previous error in the prompt', () => {
    const prompt = buildPrompt({ narrative: 'N', gherkin: 'Feature: F', notes: ['use the saved card'], instructions: 'English' }, 'bad JSON');
    for (const part of ['Feature: F', '- use the saved card', 'Instructions: English', 'previous answer was rejected: bad JSON']) {
      assert.ok(prompt.includes(part), part);
    }
  });
});

describe('AI service HTTP API', () => {
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let base = '';
  let dir = '';
  let state: MockState;
  let keyring: MemoryBackend;
  let sdk: SdkInfo;
  const logs: string[] = [];

  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thoth-ai-app-'));
    state = { authenticated: new Set([GOOD_TOKEN]), answers: [], sessions: [], prompts: [], started: [], stopped: 0 };
    keyring = new MemoryBackend('keyring');
    sdk = { package: '@microsoft/copilot-sdk', version: '2.0.8', ok: true };
    const app = createApp({
      tokens: new TokenStore([keyring], () => undefined),
      settings: new SettingsStore(path.join(dir, 'settings.json')),
      gateway: new CopilotGateway(mockFactory(state), path.join(dir, 'home')),
      sdk: () => sdk,
      version: '1.0.0',
      timeoutMs: 1000,
      log: line => logs.push(line),
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    state.answers = [];
    state.sessions = [];
    state.prompts = [];
    state.throwOnSend = undefined;
  });

  it('reports health and an unconfigured status', async () => {
    assert.deepEqual((await call('GET', '/health')).json, { ok: true, service: 'thoth-ai', version: '1.0.0' });
    const status = (await call('GET', '/status')).json;
    assert.equal(status.tokenConfigured, false);
    assert.equal(status.model, 'auto');
    assert.equal((await call('GET', '/models')).json.code, 'not_configured');
  });

  it('rejects classic tokens without storing them', async () => {
    const res = await call('PUT', '/config', { token: CLASSIC_TOKEN });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, 'unsupported_token');
    assert.equal(keyring.value, undefined);
  });

  it('stores the token write-only and reports the signed-in account', async () => {
    const res = await call('PUT', '/config', { token: GOOD_TOKEN, model: 'claude-sonnet-5' });
    assert.equal(res.status, 200);
    assert.equal(keyring.value, GOOD_TOKEN);
    const status = await call('GET', '/status');
    assert.ok(!status.text.includes(GOOD_TOKEN), 'status never echoes the token');
    assert.equal(status.json.tokenHint, '••••WXYZ');
    assert.equal(status.json.tokenSource, 'keyring');
    assert.equal(status.json.model, 'claude-sonnet-5');
    assert.equal(status.json.auth.login, 'octocat');
    assert.equal(status.json.runtimeVersion, '9.9.9');
  });

  it('lists models and tests the stored connection', async () => {
    const models = (await call('GET', '/models')).json;
    assert.deepEqual(models.models.map((m: { id: string }) => m.id), ['auto', 'claude-sonnet-5']);
    const test = (await call('POST', '/test-connection', {})).json;
    assert.equal(test.ok, true);
    assert.equal(test.login, 'octocat');
    assert.equal(test.modelCount, 2);
  });

  it('tests an unsaved token on a temporary client and reports auth failures clearly', async () => {
    const stoppedBefore = state.stopped;
    const res = await call('POST', '/test-connection', { token: OTHER_TOKEN });
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'not_authenticated');
    assert.ok(!res.text.includes(OTHER_TOKEN));
    assert.equal(state.stopped, stoppedBefore + 1, 'temporary client is stopped');
    assert.equal(keyring.value, GOOD_TOKEN, 'testing does not replace the stored token');
  });

  it('generates a plan in a no-tools session, retrying once on invalid output', async () => {
    state.answers = ['{"feature": "oops"', validPlan()];
    const res = await call('POST', '/plans/generate', { narrative: 'A customer signs in and pays.', notes: ['saved card'] });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.attempts, 2);
    assert.equal(res.json.unmatchedQuotes, 1);
    assert.equal(res.json.model, 'claude-sonnet-5');
    assert.equal(state.sessions.length, 2, 'each attempt is its own short-lived session');
    for (const session of state.sessions) {
      assert.equal(session.systemMessage.mode, 'replace');
      assert.deepEqual(session.tools.availableTools, []);
      assert.equal(session.permissions.onRequest({}).kind, 'reject');
    }
    assert.match(state.prompts[1], /previous answer was rejected/);
  });

  it('retries when no step quote comes from the narrative, then returns offsets', async () => {
    state.answers = [validPlan('made up text'), validPlan()];
    const res = await call('POST', '/plans/generate', { narrative: 'A customer signs in and pays.' });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.attempts, 2);
    assert.match(state.prompts[1], /none of the step quotes were copied verbatim/);
    assert.equal(res.json.anchoredQuotes, 1);
    assert.deepEqual(res.json.plan.scenarios[0].steps[0], { keyword: 'Given', text: 'the customer signs in', quote: 'signs in', start: 11, end: 19 });
  });

  it('reports invalid output after the retry also fails', async () => {
    state.answers = ['nope', '{"feature":"x"}'];
    const res = await call('POST', '/plans/generate', { narrative: 'A customer signs in.' });
    assert.equal(res.json.code, 'invalid_output');
    assert.equal(state.sessions.length, 2);
  });

  it('streams progress and the result over SSE, and errors as an event', async () => {
    state.answers = [validPlan()];
    const ok = await call('POST', '/plans/generate', { narrative: 'A customer signs in.' }, { Accept: 'text/event-stream' });
    assert.match(ok.text, /event: progress\ndata: \{"stage":"connecting"\}/);
    assert.match(ok.text, /event: progress\ndata: \{"stage":"generating"\}/);
    assert.match(ok.text, /event: result\ndata: \{"plan":/);

    state.throwOnSend = new Error(`401 Bad credentials for ${GOOD_TOKEN}`);
    const failed = await call('POST', '/plans/generate', { narrative: 'A customer signs in.' }, { Accept: 'text/event-stream' });
    assert.match(failed.text, /event: error\ndata: \{"code":"not_authenticated"/);
    assert.ok(!failed.text.includes(GOOD_TOKEN));
  });

  it('reports the concrete model chosen when the configured model is auto', async () => {
    await call('PUT', '/config', { model: null });
    state.answers = [validPlan()];
    state.chosenModel = 'routed-model-1';
    try {
      const res = await call('POST', '/plans/generate', { narrative: 'A customer signs in.' });
      assert.equal(res.json.model, 'routed-model-1');
      assert.equal(state.sessions[0].model, 'auto');
    } finally {
      state.chosenModel = undefined;
      await call('PUT', '/config', { model: 'claude-sonnet-5' });
    }
  });

  it('validates the request and reports a missing SDK runtime', async () => {
    assert.equal((await call('POST', '/plans/generate', { narrative: '  ' })).json.code, 'bad_request');
    sdk = { package: '@microsoft/copilot-sdk', ok: false, error: 'runtime missing' };
    const res = await call('GET', '/models');
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'sdk_unavailable');
    sdk = { package: '@microsoft/copilot-sdk', version: '2.0.8', ok: true };
  });

  it('clears the token and never writes it to the log', async () => {
    const res = await call('PUT', '/config', { token: null });
    assert.equal(res.json.tokenConfigured, false);
    assert.equal(keyring.value, undefined);
    const all = logs.join('\n');
    assert.ok(!all.includes(GOOD_TOKEN) && !all.includes(OTHER_TOKEN) && !all.includes(CLASSIC_TOKEN));
    assert.ok(logs.some(line => line.startsWith('PUT /config 200')));
  });
});
