@echo off
rem ===========================================================================
rem  Thoth - Python environment setup (idempotent)
rem
rem  Creates a virtual environment with everything recorded tests need:
rem  playwright (+ Chromium), opencv-python, numpy and pytest - plus the
rem  Playwright HTML report runner (report\node_modules, needs Node.js/npm;
rem  optional: without it tests still run, just without the HTML report).
rem
rem  Usage:  install.bat [venv-dir]
rem
rem  venv location (first match wins):
rem    1. the [venv-dir] argument
rem    2. the THOTH_VENV environment variable
rem    3. %LOCALAPPDATA%\Thoth\venv            (default)
rem
rem  Exit codes: 0 ok, 2 Python 3.9+ not found, 3 venv creation failed,
rem              4 pip install failed, 5 browser install failed.
rem ===========================================================================
setlocal EnableExtensions EnableDelayedExpansion

set "SCRIPT_DIR=%~dp0"
set "REQUIREMENTS=%SCRIPT_DIR%requirements.txt"

if not "%~1"=="" (
  set "VENV=%~1"
) else if defined THOTH_VENV (
  set "VENV=%THOTH_VENV%"
) else (
  set "VENV=%LOCALAPPDATA%\Thoth\venv"
)

echo [thoth] Python environment: %VENV%

rem --- 1. Find Python 3.9+ (py launcher first, then python on PATH) -----------
set "PY="
set "CHECK=import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"
where py >nul 2>nul
if not errorlevel 1 (
  py -3 -c "%CHECK%" >nul 2>nul
  if not errorlevel 1 set "PY=py -3"
)
if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 (
    rem The Microsoft Store "python" alias fails this check, which is what we want.
    python -c "%CHECK%" >nul 2>nul
    if not errorlevel 1 set "PY=python"
  )
)
if not defined PY (
  echo [thoth] ERROR: Python 3.9 or newer was not found.
  echo [thoth]        Install it from https://www.python.org/downloads/ ^(tick "Add python.exe to PATH"^)
  echo [thoth]        and run this script again.
  endlocal & exit /b 2
)
for /f "delims=" %%V in ('%PY% -c "import sys; print(sys.version.split()[0])"') do set "PY_VERSION=%%V"
echo [thoth] Using Python %PY_VERSION% ^(%PY%^)

rem --- 2. Create the venv (once) -------------------------------------------
set "VPY=%VENV%\Scripts\python.exe"
if exist "%VPY%" (
  echo [thoth] Virtual environment already exists.
) else (
  echo [thoth] Creating virtual environment...
  for %%P in ("%VENV%\..") do if not exist "%%~fP" mkdir "%%~fP"
  %PY% -m venv "%VENV%"
  if errorlevel 1 (
    echo [thoth] ERROR: could not create the virtual environment in %VENV%.
    endlocal & exit /b 3
  )
)

rem --- 3. Python packages ------------------------------------------------------
echo [thoth] Installing Python packages from %REQUIREMENTS% ...
"%VPY%" -m pip install --disable-pip-version-check --upgrade pip
if errorlevel 1 (
  echo [thoth] ERROR: pip upgrade failed.
  endlocal & exit /b 4
)
"%VPY%" -m pip install --disable-pip-version-check -r "%REQUIREMENTS%"
if errorlevel 1 (
  echo [thoth] ERROR: installing packages failed.
  endlocal & exit /b 4
)

rem --- 4. Playwright browser -------------------------------------------------
echo [thoth] Installing the Playwright Chromium browser ...
"%VPY%" -m playwright install chromium
if errorlevel 1 (
  echo [thoth] ERROR: "playwright install chromium" failed.
  endlocal & exit /b 5
)

rem --- 5. HTML report runner (optional, non-fatal) ------------------------------
if exist "%SCRIPT_DIR%report\node_modules\@playwright\test\package.json" (
  echo [thoth] HTML report runner already installed.
) else if exist "%SCRIPT_DIR%report\package.json" (
  where npm >nul 2>nul
  if errorlevel 1 (
    echo [thoth] WARNING: npm was not found - HTML reports are disabled.
    echo [thoth]          Install Node.js from https://nodejs.org and run this script again.
  ) else (
    echo [thoth] Installing the HTML report runner ^(@playwright/test^) ...
    pushd "%SCRIPT_DIR%report"
    call npm install --omit=dev --no-audit --no-fund
    if errorlevel 1 echo [thoth] WARNING: installing the report runner failed - HTML reports are disabled.
    popd
  )
)

echo [thoth] Done. Run tests with run-test.bat ^<path-to-test.py or folder^>.
endlocal & exit /b 0
