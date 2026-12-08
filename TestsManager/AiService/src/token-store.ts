import fs from 'fs';
import path from 'path';

export type TokenSource = 'env' | 'keyring' | 'file' | 'none';

export interface TokenBackend {
  readonly name: 'keyring' | 'file';
  get(): string | undefined;
  set(token: string): void;
  clear(): void;
}

export const KEYRING_SERVICE = 'Thoth TestsManager';
export const KEYRING_ACCOUNT = 'github-copilot-token';

/** Windows Credential Manager (or the OS keychain elsewhere) via @napi-rs/keyring. */
export class KeyringBackend implements TokenBackend {
  readonly name = 'keyring' as const;

  constructor(private readonly service = KEYRING_SERVICE, private readonly account = KEYRING_ACCOUNT) {}

  private entry() {
    // Loaded lazily so a missing native binary only disables this backend.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Entry } = require('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
    return new Entry(this.service, this.account);
  }

  get(): string | undefined {
    return this.entry().getPassword() ?? undefined;
  }

  set(token: string): void {
    this.entry().setPassword(token);
  }

  clear(): void {
    this.entry().deletePassword();
  }
}

/** Fallback: a JSON file in the per-user data folder, readable only by the owner where supported. */
export class FileBackend implements TokenBackend {
  readonly name = 'file' as const;

  constructor(private readonly file: string) {}

  get(): string | undefined {
    if (!fs.existsSync(this.file)) {
      return undefined;
    }
    const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { token?: unknown };
    return typeof data.token === 'string' && data.token ? data.token : undefined;
  }

  set(token: string): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ token }), { encoding: 'utf8', mode: 0o600 });
  }

  clear(): void {
    fs.rmSync(this.file, { force: true });
  }
}

export interface StoredToken {
  token?: string;
  source: TokenSource;
}

export class TokenStore {
  constructor(
    private readonly backends: TokenBackend[],
    private readonly envToken: () => string | undefined = () => process.env.THOTH_GITHUB_TOKEN?.trim() || undefined,
  ) {}

  read(): StoredToken {
    const env = this.envToken();
    if (env) {
      return { token: env, source: 'env' };
    }
    for (const backend of this.backends) {
      try {
        const token = backend.get();
        if (token) {
          return { token, source: backend.name };
        }
      } catch {
        // Try the next backend.
      }
    }
    return { source: 'none' };
  }

  /** Saves into the first backend that works and removes copies from the others. */
  save(token: string): TokenSource {
    let saved: TokenBackend | undefined;
    for (const backend of this.backends) {
      try {
        backend.set(token);
        saved = backend;
        break;
      } catch {
        // Try the next backend.
      }
    }
    if (!saved) {
      throw new Error('The token could not be stored (no credential store is available).');
    }
    for (const backend of this.backends) {
      if (backend !== saved) {
        try { backend.clear(); } catch { /* ignore */ }
      }
    }
    return saved.name;
  }

  clear(): void {
    for (const backend of this.backends) {
      try { backend.clear(); } catch { /* ignore */ }
    }
  }

  envOverride(): boolean {
    return !!this.envToken();
  }
}

export const tokenHint = (token: string | undefined): string | undefined =>
  token ? `••••${token.slice(-4)}` : undefined;

export type TokenKind = 'oauth' | 'fine-grained' | 'app' | 'classic' | 'unknown';

export const tokenKind = (token: string): TokenKind => {
  if (token.startsWith('gho_')) return 'oauth';
  if (token.startsWith('github_pat_')) return 'fine-grained';
  if (token.startsWith('ghu_')) return 'app';
  if (token.startsWith('ghp_')) return 'classic';
  return 'unknown';
};

export const CLASSIC_TOKEN_MESSAGE =
  'Classic personal access tokens (ghp_…) are not supported by GitHub Copilot. Use a fine-grained token with the "Copilot Requests" permission, or the OAuth token from `gh auth token`.';

/** Returns an error message when the token cannot be used, otherwise undefined. */
export const validateToken = (token: string): string | undefined => {
  if (!token || /\s/.test(token) || token.length < 20 || token.length > 400) {
    return 'That does not look like a GitHub token.';
  }
  if (tokenKind(token) === 'classic') {
    return CLASSIC_TOKEN_MESSAGE;
  }
  return undefined;
};
