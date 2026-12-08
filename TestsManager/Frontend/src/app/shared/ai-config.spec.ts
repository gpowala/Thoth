import { HttpErrorResponse } from '@angular/common/http';
import { aiStateOf } from '../components/pages/configuration/configuration.component';
import { AiStatus } from '../models/ai';
import { aiError } from '../services/ai-http-service';

const status = (patch: Partial<AiStatus> = {}): AiStatus => ({
  service: 'thoth-ai',
  version: '1.0.0',
  tokenConfigured: true,
  tokenHint: '••••abcd',
  tokenSource: 'keyring',
  envOverride: false,
  model: 'auto',
  sdk: { package: '@microsoft/copilot-sdk', version: '2.0.8', ok: true },
  auth: { isAuthenticated: true, login: 'octocat' },
  ...patch,
});

describe('AI configuration card', () => {
  it('derives the card state from the status', () => {
    expect(aiStateOf(null, null)).toBe('loading');
    expect(aiStateOf(null, { code: 'ai_unavailable', error: 'down' })).toBe('unavailable');
    expect(aiStateOf(status({ sdk: { package: 'x', ok: false, error: 'missing' } }), null)).toBe('sdk-error');
    expect(aiStateOf(status({ tokenConfigured: false, auth: null }), null)).toBe('not-configured');
    expect(aiStateOf(status({ auth: { isAuthenticated: false, message: 'Not authenticated' } }), null)).toBe('rejected');
    expect(aiStateOf(status({ auth: null, error: { code: 'not_authenticated', message: 'x' } }), null)).toBe('rejected');
    expect(aiStateOf(status(), null)).toBe('connected');
  });

  it('maps proxy and network errors to readable codes', () => {
    const down = new HttpErrorResponse({ status: 503, error: { code: 'ai_unavailable', error: 'AI unavailable: not reachable.' } });
    expect(aiError(down)).toEqual({ code: 'ai_unavailable', error: 'AI unavailable: not reachable.' });
    expect(aiError(new HttpErrorResponse({ status: 0 })).code).toBe('backend_unavailable');
    expect(aiError(new HttpErrorResponse({ status: 500, error: 'boom' })).code).toBe('http_500');
  });
});
