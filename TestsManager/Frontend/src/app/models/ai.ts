export type AiTokenSource = 'env' | 'keyring' | 'file' | 'none';

/** GET /ai/status. The token itself is never returned, only its last four characters. */
export interface AiStatus {
  service: string;
  version: string;
  tokenConfigured: boolean;
  tokenHint?: string;
  tokenSource: AiTokenSource;
  tokenKind?: 'oauth' | 'fine-grained' | 'app' | 'classic' | 'unknown';
  tokenWarning?: string;
  envOverride: boolean;
  model: string;
  sdk: { package: string; version?: string; ok: boolean; error?: string };
  auth: { isAuthenticated: boolean; login?: string; host?: string; message?: string } | null;
  runtimeVersion?: string;
  error?: { code: string; message: string };
}

export interface AiModelInfo {
  id: string;
  name: string;
  enabled: boolean;
  structuredOutputs?: boolean;
}

export interface AiConnectionResult {
  ok: boolean;
  login?: string;
  host?: string;
  modelCount?: number;
  runtimeVersion?: string;
  code?: string;
  error?: string;
  latencyMs?: number;
}

/** Error body of the AI endpoints (and of the backend proxy when the service is down). */
export interface AiErrorBody {
  code: string;
  error: string;
}

export type AiState = 'loading' | 'unavailable' | 'sdk-error' | 'not-configured' | 'rejected' | 'connected';

/** Overall AI state, derived from the status and whether the service answered. */
export const aiStateOf = (status: AiStatus | null, unavailable: AiErrorBody | null): AiState => {
  if (!status) return unavailable ? 'unavailable' : 'loading';
  if (!status.sdk.ok) return 'sdk-error';
  if (!status.tokenConfigured) return 'not-configured';
  return status.auth?.isAuthenticated ? 'connected' : 'rejected';
};

/** Whether AI actions can run, with a reason to show when they cannot. */
export interface AiAvailability {
  ready: boolean;
  state: AiState;
  message: string;
  model?: string;
}

export const availabilityOf = (status: AiStatus | null, unavailable: AiErrorBody | null): AiAvailability => {
  const state = aiStateOf(status, unavailable);
  const messages: Record<AiState, string> = {
    connected: `Generate Gherkin with GitHub Copilot${status?.model && status.model !== 'auto' ? ` (${status.model})` : ''}`,
    loading: 'Checking AI…',
    unavailable: 'The AI service is not running, so AI features are unavailable.',
    'sdk-error': status?.sdk.error ?? 'The GitHub Copilot SDK could not be loaded.',
    'not-configured': 'AI is not set up yet. Add a GitHub token in Configuration.',
    rejected: 'GitHub did not accept the AI token. Check it in Configuration.'
  };
  return { ready: state === 'connected', state, message: messages[state], model: status?.model };
};

/** Body of POST /ai/plans/generate. */
export interface GeneratePlanRequest {
  narrative: string;
  feature?: string;
  gherkin?: string;
  notes?: string[];
  instructions?: string;
  model?: string;
}

export type GenerateStage = 'connecting' | 'generating' | 'validating' | 'retrying';

/** Readable message for an AI error code. */
export const aiErrorMessage = (err: AiErrorBody): string => {
  switch (err.code) {
    case 'not_configured': return 'AI is not set up yet. Add a GitHub token in Configuration.';
    case 'not_authenticated': return 'GitHub did not accept the AI token, or the account has no Copilot access. Check it in Configuration.';
    case 'unsupported_token': return err.error;
    case 'rate_limited': return 'Copilot rate limit reached. Wait a moment and try again.';
    case 'timeout': return 'Copilot took too long to answer. Try again.';
    case 'invalid_output': return `Copilot's answer was not a usable plan, even after a retry (${err.error}). Try again or add instructions.`;
    case 'ai_unavailable': return 'The AI service is not running, so AI features are unavailable.';
    case 'sdk_unavailable': return err.error || 'The GitHub Copilot SDK could not be loaded.';
    case 'backend_unavailable': return 'The backend is not reachable.';
    default: return err.error || 'The AI request failed.';
  }
};

/** Errors the user fixes in Configuration (shown with a link there). */
export const isAiSetupError = (code: string): boolean =>
  ['not_configured', 'not_authenticated', 'unsupported_token', 'ai_unavailable', 'sdk_unavailable'].includes(code);
