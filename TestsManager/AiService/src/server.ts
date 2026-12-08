import path from 'path';
import { createApp } from './app';
import { CopilotGateway, sdkClientFactory, sdkInfo } from './copilot';
import { getAiDataDir } from './data-dir';
import { SettingsStore } from './settings';
import { FileBackend, KeyringBackend, TokenStore } from './token-store';

// PORT env var (e.g. set by the desktop shell) > first CLI argument > 3100.
const port = Number(process.env.PORT) || Number(process.argv[2]) || 3100;
const dataDir = getAiDataDir();
// eslint-disable-next-line @typescript-eslint/no-var-requires
const version = (require('../package.json') as { version: string }).version;

const backends = process.env.THOTH_AI_TOKEN_STORE === 'file'
  ? [new FileBackend(path.join(dataDir, 'token.json'))]
  : [new KeyringBackend(), new FileBackend(path.join(dataDir, 'token.json'))];

const gateway = new CopilotGateway(sdkClientFactory, path.join(dataDir, 'copilot-home'));
const app = createApp({
  tokens: new TokenStore(backends),
  settings: new SettingsStore(path.join(dataDir, 'settings.json')),
  gateway,
  sdk: sdkInfo,
  version,
  timeoutMs: Number(process.env.THOTH_AI_TIMEOUT_MS) || 120_000,
});

const server = app.listen(port, '127.0.0.1', () => {
  console.log(`Thoth AI service listening on http://127.0.0.1:${port} (data: ${dataDir})`);
});

const shutdown = async () => {
  server.close();
  await gateway.reset();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
