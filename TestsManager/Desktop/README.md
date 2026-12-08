# Thoth Tests Manager — Desktop

A thin Electron host that packages the independent projects (Backend, Frontend, AiService) into a desktop app.
It only consumes their **build outputs**; `Backend` and `Frontend` never import Electron and
remain independently runnable/deployable (see `../dev.bat` for development).

```
Desktop (Electron main process)
 ├─ spawns  resources/node/node.exe  backend/dist/server.js   (separate process, same runtime as enterprise)
 │            env: PORT=<free port, from 3000>  THOTH_DATA_DIR=%APPDATA%\Thoth Tests Manager
 │                 THOTH_PYTHON_DIR=resources/python (install.bat, thoth_visual.py, ...)
 │                 THOTH_AI_URL=http://127.0.0.1:<AI port>
 │            readiness: polls GET /health
 ├─ spawns  resources/node/node.exe  aiservice/dist/server.js (optional; GitHub Copilot SDK)
 │            env: PORT=<free port, from 3100>  THOTH_DATA_DIR=%APPDATA%\Thoth Tests Manager
 │            readiness: polls GET /health in the background; failure only disables AI features
 └─ window   app://thoth/  -> Frontend/dist/.../browser  (SPA fallback to index.html)
              app://thoth/config.json is generated: { "backendApiBaseUrl": "http://localhost:<port>" }
```

## Contract with the other projects

| Project  | Integration point | Default when not in the desktop app |
|----------|-------------------|-------------------------------------|
| Backend  | `PORT` env var (falls back to first CLI arg) | `3000` |
| Backend  | `THOTH_DATA_DIR` env var — location of `config.json`, default SQLite DB and default repositories folder | next to the backend, as before |
| Backend  | `GET /health` | — |
| Backend  | `THOTH_AI_URL` env var — where `/ai/*` is forwarded | `http://127.0.0.1:3100` |
| AiService | `PORT` env var; `THOTH_DATA_DIR` (`ai\` subfolder: model, token fallback file, Copilot runtime state); `GET /health` | `3100`; `%APPDATA%\Thoth\TestsManager` |
| Frontend | `config.json` next to `index.html` (`backendApiBaseUrl`), read at startup | `http://localhost:3000` (`Frontend/public/config.json`) |
| Frontend | optional `window.thothDesktop` (native folder picker, see `src/preload.js`) | web fallback |

`config.json` is also how an enterprise/web deployment points the Frontend at its Backend without rebuilding.

## Commands (run in `TestsManager/Desktop`)

```bat
npm install            :: once (Electron itself is downloaded on first run)
npm run build:all      :: builds Backend + Frontend + AiService, stages backend and AI prod deps, copies portable node.exe
npm start              :: run the desktop app against those build outputs
npm run smoke-test     :: headless check: UI loads, gets config.json, calls the backend, AI service + Copilot SDK load; exit code 0 = pass
npm run pack           :: build:all + unpacked app in release/win-unpacked
npm run dist           :: build:all + NSIS installer and portable .exe in release/
```

- **Portable node.exe**: `scripts/prepare-node.js` copies the Node.js used for the build into
  `resources/node/`. Set `THOTH_NODE_VERSION=22.12.0` to download that official build instead.
  In `npm start`, if `resources/node/node.exe` is missing, the system `node` is used (or `THOTH_NODE`).
- **Backend dependencies**: `scripts/prepare-backend.js` installs production-only dependencies into
  `staging/backend` (Backend's own `node_modules` is untouched). `sqlite3` and `sharp` ship N-API
  prebuilds, so no Electron rebuild is needed — the backend runs on plain Node.
- **AI service dependencies**: `scripts/prepare-ai.js` installs production-only dependencies into
  `staging/aiservice`, including this platform's Copilot runtime package (`@microsoft/copilot-sdk-win32-x64`,
  about 230 MB), so nothing is downloaded at runtime. The SDK needs Node.js `^20.19` or `>=22.12`, which the
  bundled `node.exe` must satisfy (keep `THOTH_NODE_VERSION` at 22.12 or newer).
- **Data & logs**: `%APPDATA%\Thoth Tests Manager\` (`config.json`, `thoth_tests_manager.sqlite`,
  `repositories\`, `ai\`, `logs\backend.log`, `logs\ai-service.log`, `logs\smoke-test.log`).
- `THOTH_BACKEND_PORT` changes the first port tried (default `3000`); `THOTH_AI_PORT` does the same for the AI service (default `3100`).
- **AI token**: set in the app (Configuration > AI), stored in Windows Credential Manager. `THOTH_GITHUB_TOKEN` in the environment overrides it.

## Python test environment

- **Bundled**: `../python` is copied to `resources/python` (`install.bat`, `run-test.bat`, `requirements.txt`,
  `thoth_visual.py`, conftest/pytest.ini templates). The backend gets its location via `THOTH_PYTHON_DIR`.
- **Installer** (`installer/installer.nsh`, electron-builder `nsis.include`): after installing the files it checks
  for Python 3.9+ (`py -3`, then `python`).
  - **Python missing:** it shows a warning and offers python.org. The install still succeeds.
  - **Python found:** it runs `resources\python\install.bat`, which creates `%LOCALAPPDATA%\Thoth\venv`
    (or `THOTH_VENV`) with playwright, opencv-python, numpy, pytest and Chromium.
    If that fails, you get a warning only.
  - Silent installs (`/S`) skip the prompts.
  - Uninstalling leaves the venv in place.
- **HTML reports**: `scripts/prepare-report.js` stages `@playwright/test` for the report runner into `staging/report`,
  packaged as `resources/python/report/node_modules`. The installed app needs no npm. The backend runs the report runner
  on the bundled `node.exe`, and `run-test.bat` finds it at `resources\node\node.exe`.
- **Startup**: the app checks `GET /python/status`. If the environment isn't ready, it offers to open
  **Configuration > Python environment**, where **Install / repair** runs `install.bat` and streams its output.
  Choose "Don't remind me" to stop this check: it writes `python-check-dismissed` to the data folder.
