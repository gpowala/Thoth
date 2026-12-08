@echo off
rem ===========================================================================
rem  Thoth - run recorded tests in the Thoth Python environment and write a
rem  Playwright HTML report (steps by section, visual mismatches, traces).
rem
rem  Usage:  run-test.bat <path-to-test.py | folder> [extra pytest args]
rem  e.g.    run-test.bat C:\repo\thot\tests\smoke\login.py
rem          run-test.bat C:\repo\thot\tests -k checkout
rem
rem  Environment:
rem    THOTH_VENV      venv location (default %LOCALAPPDATA%\Thoth\venv)
rem    THOTH_HEADED=1  show the browser window
rem    THOTH_SLOWMO    delay between actions in ms (e.g. 250)
rem    THOTH_REPORT=0  plain pytest, no HTML report
rem    THOTH_NODE      node.exe to use (default: the desktop app's bundled
rem                    node.exe next to this folder, then node on PATH)
rem
rem  The report is written to <thot>\reports\<date_time>\ (open it with
rem  npx playwright show-report "<folder>", or Run > Open report in Thoth).
rem  Visual-match failures also save expected/actual/diff images to
rem  thoth-results\<test>\ next to the test file.
rem ===========================================================================
setlocal EnableExtensions

if "%~1"=="" (
  echo Usage: %~nx0 ^<path-to-test.py ^| folder^> [extra pytest args]
  endlocal & exit /b 64
)

if defined THOTH_VENV (set "VENV=%THOTH_VENV%") else (set "VENV=%LOCALAPPDATA%\Thoth\venv")
set "VPY=%VENV%\Scripts\python.exe"
if not exist "%VPY%" (
  echo [thoth] The Python environment was not found at %VENV%.
  echo [thoth] Run "%~dp0install.bat" first.
  endlocal & exit /b 2
)

set "PYTHONUNBUFFERED=1"
set "PYTHONIOENCODING=utf-8"

if "%THOTH_REPORT%"=="0" goto :plain

rem --- Report mode: Node + the report runner (python\report) ---------------
set "RUNNER=%~dp0report\run-report.js"
if not exist "%~dp0report\node_modules\@playwright\test\package.json" (
  echo [thoth] HTML report unavailable: run "%~dp0install.bat" to install the report runner. Running plain pytest.
  goto :plain
)
set "NODE="
if defined THOTH_NODE set "NODE=%THOTH_NODE%"
if not defined NODE if exist "%~dp0..\node\node.exe" set "NODE=%~dp0..\node\node.exe"
if not defined NODE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE=node"
)
if not defined NODE (
  echo [thoth] HTML report unavailable: Node.js was not found ^(set THOTH_NODE^). Running plain pytest.
  goto :plain
)
"%NODE%" "%RUNNER%" %* --python "%VPY%"
endlocal & exit /b %errorlevel%

:plain
"%VPY%" -m pytest -v -rA -p no:cacheprovider %*
endlocal & exit /b %errorlevel%
