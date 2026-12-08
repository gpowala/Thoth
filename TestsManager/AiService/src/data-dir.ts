import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Per-user folder for the AI service's files (model choice, token fallback file,
 * Copilot runtime state). THOTH_DATA_DIR (set by the desktop shell) wins; otherwise
 * %APPDATA%\Thoth\TestsManager on Windows or ~/.thoth elsewhere. Unlike the backend,
 * this never falls back to the install folder because it may hold a credential.
 */
export const getAiDataDir = (): string => {
  const base = process.env.THOTH_DATA_DIR?.trim()
    || (process.env.APPDATA ? path.join(process.env.APPDATA, 'Thoth', 'TestsManager') : path.join(os.homedir(), '.thoth'));
  const dir = path.join(base, 'ai');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
