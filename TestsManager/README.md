# Thoth Tests Manager

Thoth Tests Manager is made of four projects in this folder:

| Project | What it is | Output |
|---------|------------|--------|
| [`Backend/`](Backend) | Node.js + Express + TypeScript API (Sequelize/SQLite, git via `simple-git`, image processing via `sharp`) | `Backend/dist/` |
| [`Frontend/`](Frontend) | Angular 18 web UI | `Frontend/dist/thot-test-manager/browser/` |
| [`AiService/`](AiService) | Optional Node.js + Express + TypeScript service for AI features (GitHub Copilot SDK) | `AiService/dist/` |
| [`Desktop/`](Desktop) | Thin Electron host that packages the three above as a Windows desktop app | `Desktop/release/` |

Backend and Frontend are independent: each can be developed, built and deployed on its own
(for example as two separate services in an enterprise environment). Neither depends on Electron.
The Desktop project only consumes their **build outputs**. It runs the backend on a bundled
portable `node.exe` and shows the frontend in an Electron window.

```
            ┌──────────── Desktop (optional) ─────────────┐
            │  node.exe ─► Backend/dist/server.js          │
            │  node.exe ─► AiService/dist/server.js        │
            │  window   ─► Frontend/dist/.../browser       │
            └──────────────────────────────────────────────┘
Frontend (browser) ── HTTP (backendApiBaseUrl) ──► Backend (PORT, default 3000)
                                                     └─ /ai/* ──► AiService (THOTH_AI_URL, default http://127.0.0.1:3100)
```

## Prerequisites

- **Node.js** with npm (tested with Node.js v24). The desktop build copies this Node.js into the app
  unless `THOTH_NODE_VERSION` is set (see [Desktop/README.md](Desktop/README.md)).
- **Git** on `PATH`: the backend uses it to clone and inspect test repositories.
- Windows for the desktop app and `dev.bat`. Backend and Frontend are cross-platform.
- **Python 3.9+** (optional, to run recorded tests locally). See [Running recorded tests](#running-recorded-tests-python).

---

## Running Backend and Frontend separately

### Development (live reload)

From `TestsManager`, run:

```bat
dev.bat
```

It installs dependencies on first run. It then opens three windows:

- **Backend** at http://localhost:3000 (`npm run dev`: nodemon + ts-node, restarts on changes in `src`)
- **AI service** at http://127.0.0.1:3100 (`npm run dev`), see [AI features](#ai-features-github-copilot)
- **Frontend** at http://localhost:4200 (`npm start -- --open`: `ng serve` with live reload, opens your browser)

Or run each project yourself:

```bat
cd Backend
npm install
npm run dev

cd Frontend
npm install
npm start

cd AiService
npm install
npm run dev
```

### Production build and run

**Backend**

```bat
cd Backend
npm install
npm run build
npm start
```

`npm run build` compiles TypeScript to `dist/`. `npm start` runs `node dist/server.js`.
To deploy, copy `dist/`, `package.json` and `package-lock.json`, then run `npm install --omit=dev` on the target.

**Frontend**

```bat
cd Frontend
npm install
npm run build
```

The static site is written to `Frontend/dist/thot-test-manager/browser/`. Host it with any static web
server that falls back to `index.html` for unknown paths (Angular client-side routes, e.g. `/repositories`).
For a quick local check:

```bat
npx serve -s dist/thot-test-manager/browser
```

### Configuration

**Backend**

| Setting | Default | Purpose |
|---------|---------|---------|
| `PORT` env var | first command-line argument, then `3000` | HTTP port, e.g. `set PORT=3100 && npm start` |
| `THOTH_DATA_DIR` env var | unset | Folder for writable data. When set, `config.json`, the default SQLite database (`thoth_tests_manager.sqlite`) and the default `repositories` folder are placed here |
| `Backend/config.json` | `{ "databasePath": ... }` | SQLite database path. You can also change it in the app's Configuration page (`PUT /configuration`). When `THOTH_DATA_DIR` is set, `config.json` is read from that folder instead |

Without `THOTH_DATA_DIR`, the default database is `Backend/thoth_tests_manager.sqlite`. The default
repositories folder is `TestsManager/repositories`. The backend also exposes `GET /health`, which returns
`{ "status": "ok" }`, for readiness checks.

**Frontend**

The backend URL is read at startup from `config.json` next to `index.html`, so no rebuild is needed:

```json
{ "backendApiBaseUrl": "http://localhost:3000" }
```

The source is [`Frontend/public/config.json`](Frontend/public/config.json). It is copied into the build
output, where it can be edited per deployment. If the file is missing or invalid, the frontend uses
`http://localhost:3000`. The backend allows cross-origin requests (`Access-Control-Allow-Origin: *`), so
the two can be hosted on different origins.

---

## Desktop app (everything together)

Quickest way, from `TestsManager` (or double-click it in Explorer):

```bat
build-desktop.bat        :: installer + portable .exe in Desktop\release (same as "dist")
build-desktop.bat pack   :: unpacked app only, in Desktop\release\win-unpacked
```

It runs `npm install` where `node_modules` is missing and replaces `Desktop\release`. Then it runs
`npm run dist` (or `npm run pack`) in `Desktop` and prints the built `.exe` paths. If any step fails,
it exits with a non-zero code.

Step by step, from `TestsManager/Desktop`:

```bat
npm install
npm run build:all
npm start
```

- `npm install` runs once. Electron is downloaded the first time it runs.
- `npm run build:all` builds Backend and Frontend with their own scripts. It also stages the backend's
  production dependencies and copies a portable `node.exe` into the app.
- `npm start` runs the desktop app from those build outputs.

| Command | What it does |
|---------|--------------|
| `npm run smoke-test` | Headless check that the UI loads, gets its config and calls the backend. Exit code `0` means it passed |
| `npm run pack` | `build:all`, then an unpacked app in `Desktop/release/win-unpacked/` |
| `npm run dist` | `build:all`, then an installer (`Thoth Tests Manager Setup <version>.exe`) and a single-file portable app (`Thoth Tests Manager <version>.exe`) in `Desktop/release/` |

At startup the desktop app finds a free port, starting at `3000`. It starts the backend with `PORT` and
`THOTH_DATA_DIR` and waits for `GET /health`. It then serves the frontend with a generated `config.json`
that points at that port.

- **Data:** `%APPDATA%\Thoth Tests Manager\` holds `config.json`, `thoth_tests_manager.sqlite` and `repositories\`.
- **Logs:** `%APPDATA%\Thoth Tests Manager\logs\` holds `backend.log` and `smoke-test.log`.

See [Desktop/README.md](Desktop/README.md) for details: the portable Node.js options, environment
variables (`THOTH_NODE`, `THOTH_NODE_VERSION`, `THOTH_BACKEND_PORT`) and the full contract with Backend and Frontend.

---

## AI features (GitHub Copilot)

AI features (generating Gherkin plans from plan text) run in [`AiService/`](AiService/README.md), a separate
Node.js service that uses the GitHub Copilot SDK ([`@microsoft/copilot-sdk`](https://www.npmjs.com/package/@microsoft/copilot-sdk)).
The frontend calls it through the backend (`/ai/*` is forwarded to `THOTH_AI_URL`, default `http://127.0.0.1:3100`).
If the AI service is not running, AI calls fail with `503 ai_unavailable` and everything else keeps working.

**Configure the token** in **Configuration > AI (GitHub Copilot)**. The account needs GitHub Copilot access.
Use one of:

- a **fine-grained personal access token** created under your **personal account** (not an organization) at
  https://github.com/settings/personal-access-tokens/new, with the account permission **Copilot Requests**
  (no repository access is needed), or
- the OAuth token of the GitHub CLI: `gh auth token` (starts with `gho_`).

Classic personal access tokens (`ghp_`) are not supported by Copilot and are rejected.
The token is stored in Windows Credential Manager (entry "Thoth TestsManager"), or in a file in the per-user
data folder if no credential store is available. It is never sent back to the UI or written to logs.
The `THOTH_GITHUB_TOKEN` environment variable overrides the stored token (development and CI).
Use **Test connection** to check the token; the model picker lists the models your account can use.

**Generating Gherkin.** Press **✦** in the top-right corner of a plan's narrative (in the plan editor, or in the plan
pane of the record and edit views). Optionally add instructions, such as "one scenario per path", then Generate.
Copilot writes scenarios and steps, each quoting the narrative text it came from. The context sent includes the
narrative, the plan's current Gherkin and the notes of sections bound to the plan. Nothing is saved until you
review the suggestion:

- added (+), changed (~) and removed (−) steps and scenarios, each with its own checkbox; **Accept all**,
  **Apply N of M**, or **Discard**.
- Steps keep their ids when their text is the same or similar, so recorded tests bound to them (`plan-step=p2`) keep
  working. Removing a step that a recorded test uses is proposed but not ticked.
- Each step's quote becomes a highlight in the narrative (`# thoth:fragment`), linked from the step (`from=fN`).
- The narrative is never changed. The plan header records `source=ai`, the model and the time.
- The ✦ button is greyed out with an explanation and a link to Configuration when AI isn't set up or the AI service isn't running.
## Running recorded tests (Python)

Recorded tests are plain Python files (`thot/tests/<folder>/<name>.py`) that use Playwright plus
`thot/lib/thoth_visual.py` for visual element location (OpenCV). They run on your machine with `pytest`
or standalone with `python <test>.py`. The files are in [`python/`](python):

| File | Purpose |
|------|---------|
| `install.bat` | Sets up the Python environment. Idempotent, so re-run it to repair |
| `run-test.bat` | Runs a test file or a folder with that environment and writes a Playwright HTML report |
| `requirements.txt` | `playwright`, `opencv-python`, `numpy`, `pytest` |
| `thoth_visual.py` | Visual runtime, copied into each repository as `thot/lib/thoth_visual.py` |
| `thoth_report.py` | pytest plugin for the HTML report (trace, steps by section, visual checks), copied as `thot/lib/thoth_report.py` |
| `thoth_conftest.py`, `thoth_pytest.ini` | Copied as `thot/conftest.py` (the `page` fixture) and `thot/pytest.ini` |
| `report/` | Playwright HTML report runner (Node.js, `@playwright/test`): `run-report.js` |
| `tests/` | Unit tests for `thoth_visual` (synthetic images) and `thoth_report` |

**Install** (needs Python 3.9+ from [python.org](https://www.python.org/downloads/) with "Add python.exe to PATH" ticked):

```bat
python\install.bat               :: venv in %LOCALAPPDATA%\Thoth\venv
python\install.bat D:\envs\thoth :: or a custom location (or set THOTH_VENV)
```

`install.bat` does the following:

1. Finds Python 3.9+, trying `py -3` first and then `python`.
2. Creates the venv.
3. Runs `pip install -r requirements.txt`.
4. Runs `python -m playwright install chromium`.
5. Installs the HTML report runner (`npm install` in `python\report`). This step needs Node.js/npm; without it, tests still run but no HTML report is written.

It exits with code `2` if Python is missing, `3` if the venv fails, `4` if pip fails and `5` if the browser install fails.
The backend and `run-test.bat` use the same venv location: `THOTH_VENV`, or `%LOCALAPPDATA%\Thoth\venv` by default.
You can also install, repair and check the environment from the app: **Configuration > Python environment**.

**Run**

```bat
python\run-test.bat C:\repos\my-app\thot\tests\checkout\pay.py   :: one test
python\run-test.bat C:\repos\my-app\thot\tests                    :: all tests
set THOTH_HEADED=1 & python\run-test.bat <test>                   :: show the browser
```

In the app, use **Run** in the record view (it saves first) or in a test's detail view (Tests > Run tab).
The output streams live and the run ends as passed or failed.

**Visual matching:**

- Matching is grayscale and multi-scale. It accounts for the recording vs. playback device pixel ratio.
- The search starts near the recorded click position and then widens to the whole page.
- If that fails, it tries edge (Canny) matching and then ORB feature matching.
- It keeps retrying until a timeout.

When a match or visual assertion fails, `*-expected.png`, `*-actual.png` (at the expected size), `*-diff.png`
(differences in red), `*-compare.png`, `*-page.png` and `*-heatmap.png` are written to `thoth-results/<test>/` next to the test. That folder is git-ignored, and the app
shows those images below the run output. Settings for pytest runs:

- `THOTH_VIEWPORT` (default `1280x800`)
- `THOTH_DPR`
- `THOTH_BROWSER`
- `THOTH_SLOWMO`

### Test reports (Playwright HTML)

Every run (from the app or `run-test.bat`) writes a real Playwright HTML report, the page you get with
`npx playwright show-report`, to `thot/reports/<yyyy-mm-dd_hh-mm-ss>/`. The folder ignores itself in git, and the 20 newest reports are kept.

- **Tests** are listed by file (`tests/checkout/pay.py.js`), with the Thoth test name as the title.
- **Steps** follow the test's sections and recorded steps: "Given the shop is open" > "1. Open page https://…".
  Each step links to the Python line and shows its real duration. Visual checks appear as child steps
  ("✓ Visual match · step_002_click.png · score 0.982 ≥ 0.80").
- **Visual mismatches** show in Playwright's **Image mismatch** view (Diff / Actual / Expected / Side by side / Slider).
  The whole page, the heatmap and the side-by-side comparison are attached too.
- **Trace:** **View trace** opens the Playwright trace viewer. Its actions are grouped by section and step, with
  screenshots and DOM snapshots.
- **Errors** show the Python error and a short traceback.

In the app, the Run tab shows **Open report** and, per test, **Open trace** after a run. The last report of a test
stays available after a reload. From the command line, `run-test.bat` prints the report folder:

```bat
python\run-test.bat C:\repos\my-app\thot\tests\checkout\pay.py
npx playwright show-report "C:\repos\my-app\thot\reports\2026-12-08_17-35-24"   :: run in python\report
set THOTH_REPORT=0 & python\run-test.bat <test>                                 :: plain pytest, no report
```

How it works:

1. The tests stay Python. `run-report.js` collects them with pytest.
2. It runs one Playwright Test test per pytest test with Node; Python drives the browser.
3. The pytest plugin (`thot/lib/thoth_report.py`, active only when `THOTH_REPORT_DIR` is set) records a Playwright
   trace and maps executed lines to the `# thoth:section` / `# thoth:step` markers, using `sys.settrace`.
   It writes live events and a `result.json`.
4. The Node side replays those events as `test.step`s. It attaches the visual-check images using Playwright's
   `<name>-expected/actual/diff.png` naming and the trace (`trace`, `application/zip`).

Plain `pytest` and `python test.py` keep working without Node. `@playwright/test` is pinned to 1.65.2, the newest
on npm, which matches the Python `playwright` 1.65.x trace format.

Python unit tests: `%LOCALAPPDATA%\Thoth\venv\Scripts\python -m pytest python\tests`. Report runner tests:
`npm test` in `python\report`.

The desktop installer bundles `python\` and checks for Python. If Python is found, it runs `install.bat`.
If not, it shows a warning with a link to python.org. The app is still installed in both cases
(see [Desktop/README.md](Desktop/README.md)).
