# Thoth Tests Manager — AI service

An optional Node.js + Express + TypeScript service for AI features. It uses the GitHub Copilot SDK
([`@microsoft/copilot-sdk`](https://www.npmjs.com/package/@microsoft/copilot-sdk), pinned to 2.0.8). The frontend
reaches it through the backend: `/ai/*` on the backend is forwarded here (`THOTH_AI_URL`).

## Run

```bat
npm install
npm run dev        :: ts-node + nodemon, http://127.0.0.1:3100
npm run build      :: dist/
npm start          :: node dist/server.js
npm test           :: unit tests (the SDK client is mocked)
```

It listens on `127.0.0.1` only.

| Setting | Default | Meaning |
|---------|---------|---------|
| `PORT` env var | first CLI argument, then `3100` | HTTP port |
| `THOTH_DATA_DIR` env var | `%APPDATA%\Thoth\TestsManager` (`~/.thoth` elsewhere) | Its `ai\` subfolder holds `settings.json` (model), `token.json` (fallback token store) and `copilot-home\` (Copilot runtime state) |
| `THOTH_GITHUB_TOKEN` env var | unset | Overrides the stored token |
| `THOTH_AI_TOKEN_STORE=file` | keyring, then file | Skip Windows Credential Manager |
| `THOTH_AI_TIMEOUT_MS` | `120000` | Timeout of one AI request |

## API

| Endpoint | |
|----------|---|
| `GET /health` | `{ ok, service, version }` |
| `GET /status[?refresh=1]` | Token configured (`tokenHint: "••••abcd"`, `tokenSource`), signed-in account, model, SDK and runtime versions. The account check is cached for 60 s. |
| `GET /models` | Models the account can use |
| `PUT /config` | `{ token?: string \| null, model?: string \| null }`. The token is write-only; `null` removes it. Classic `ghp_` tokens are rejected. |
| `POST /test-connection` | Tests `{ token }` without saving it, or the stored token. `{ ok, login, modelCount, latencyMs }` or `{ ok: false, code, error }` |
| `POST /plans/generate` | `{ narrative, feature?, gherkin?, notes?, instructions?, model? }` → `{ plan, model, attempts, unmatchedQuotes, anchoredQuotes }`. Every step has `quote` (the exact narrative text it came from, or `''`) and, when found, its `start`/`end` in the narrative. `model` is the concrete model used (resolved from `auto`). With `Accept: text/event-stream` it streams `progress` events (`connecting`, `generating`, `validating`, `retrying`), then `result` or `error`. |

Errors are `{ error, code }` with codes such as `not_configured`, `not_authenticated`, `unsupported_token`,
`sdk_unavailable`, `rate_limited`, `timeout`, `invalid_output`. The backend proxy adds `ai_unavailable` (503)
when this service is not running.

## How AI requests run

- One `CopilotClient` per token, with the in-process runtime from the SDK's platform package
  (`@microsoft/copilot-sdk-win32-x64`), `mode: "empty"` and an explicit state folder.
- Each request is its own short-lived session: a fixed system message (`mode: "replace"`), no tools
  (`availableTools: []`), and every permission request is rejected.
- Plan generation asks for structured output and validates it with a schema. Step quotes are located in the
  narrative (ignoring case and whitespace, in narrative order) and replaced by the exact narrative text; quotes that
  are not found are cleared. The service retries once when the answer is invalid or no quote comes from the narrative.
- The frontend turns the answer into a review against the current plan and merges accepted changes, keeping step
  ids (see `Frontend/src/app/shared/ai-plan.ts`).

## Token

Use a fine-grained personal access token owned by your personal account with the **Copilot Requests**
permission, or the GitHub CLI's OAuth token (`gh auth token`). Classic `ghp_` tokens are not supported by Copilot.
The token is stored in Windows Credential Manager (service "Thoth TestsManager"), falling back to `ai\token.json`.
It is never returned by the API (only its last four characters) and never logged: request logs contain the method,
path, status and duration only, and error messages are redacted.
