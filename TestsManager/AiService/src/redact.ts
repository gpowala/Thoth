// Keeps GitHub tokens out of logs and API responses.

const TOKEN_PATTERN = /\b(?:gh[opsur]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/g;

export const redact = (text: unknown, secrets: Array<string | undefined> = []): string => {
  let out = text instanceof Error ? text.message : String(text ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out.replace(TOKEN_PATTERN, '[redacted]');
};
