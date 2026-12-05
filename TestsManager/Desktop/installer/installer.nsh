; Thoth Tests Manager - NSIS hooks (electron-builder "nsis.include").
;
; After the files are installed:
;   1. Check for Python 3.9+ (py launcher, then python on PATH).
;      Missing -> warn and offer python.org; the install itself still succeeds.
;   2. Run the bundled resources\python\install.bat, which creates the test
;      environment (%LOCALAPPDATA%\Thoth\venv, or THOTH_VENV) with playwright,
;      opencv-python, numpy, pytest and Chromium. Failures only warn: the app
;      can repair it later (Configuration > Python environment > Install / repair).
; The venv is shared user data and is left in place on uninstall.

!include "LogicLib.nsh"

!macro thothCheckPython _result
  nsExec::ExecToStack '"$SYSDIR\cmd.exe" /c py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"'
  Pop ${_result}
  Pop $R9
  ${If} ${_result} != 0
    nsExec::ExecToStack '"$SYSDIR\cmd.exe" /c python -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"'
    Pop ${_result}
    Pop $R9
  ${EndIf}
!macroend

!macro customInstall
  DetailPrint "Thoth: checking for Python 3.9+ ..."
  !insertmacro thothCheckPython $R8

  ${If} $R8 != 0
    DetailPrint "Thoth: Python 3.9+ not found - skipping test environment setup."
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "Python 3.9 or newer was not found.$\r$\n$\r$\nThoth Tests Manager is installed, but running recorded tests needs Python. Install it (tick $\"Add python.exe to PATH$\"), then open Configuration > Python environment > Install / repair in the app.$\r$\n$\r$\nOpen python.org/downloads now?" /SD IDNO IDNO thoth_python_skip
      ExecShell "open" "https://www.python.org/downloads/"
    thoth_python_skip:
  ${Else}
    DetailPrint "Thoth: setting up the Python test environment (pip packages + Chromium, this can take a few minutes) ..."
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /c ""$INSTDIR\resources\python\install.bat""'
    Pop $R8
    ${If} $R8 == 0
      DetailPrint "Thoth: Python test environment is ready."
    ${Else}
      DetailPrint "Thoth: Python environment setup failed (exit code $R8)."
      MessageBox MB_OK|MB_ICONEXCLAMATION "Setting up the Python test environment failed (exit code $R8).$\r$\n$\r$\nThoth Tests Manager is installed. Retry from Configuration > Python environment > Install / repair, or run:$\r$\n$INSTDIR\resources\python\install.bat" /SD IDOK
    ${EndIf}
  ${EndIf}
!macroend
