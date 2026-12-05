@echo off
rem ===========================================================================
rem  Thoth - run recorded tests with pytest in the Thoth Python environment.
rem
rem  Usage:  run-test.bat <path-to-test.py | folder> [extra pytest args]
rem  e.g.    run-test.bat C:\repo\thot\tests\smoke\login.py
rem          run-test.bat C:\repo\thot\tests -k checkout
rem
rem  Environment:
rem    THOTH_VENV      venv location (default %LOCALAPPDATA%\Thoth\venv)
rem    THOTH_HEADED=1  show the browser window
rem    THOTH_SLOWMO    delay between actions in ms (e.g. 250)
rem
rem  Visual-match failures save actual/expected/heatmap/diff images to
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
"%VPY%" -m pytest -v -rA -p no:cacheprovider %*
endlocal & exit /b %errorlevel%
