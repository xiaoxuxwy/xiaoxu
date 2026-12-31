@echo off
setlocal EnableExtensions
rem dsh-our-ear - start the local sidecar (127.0.0.1:18760 by default; EAR_PORT overrides).
rem The plugin itself never starts the sidecar; run this before using ear_* tools or the panel.
rem Safe to run twice: when the port is already listening this script exits 0 without starting another copy.
rem M6: finds Python via EAR_PYTHON -> <EAR_HOME>\venv -> DSH runtime (USERPROFILE and LOCALAPPDATA) -> py -3 -> python;
rem     data/log dir = EAR_DATA_DIR or legacy layout data, else <EAR_HOME>\data.

set "HERE=%~dp0"
set "SERVER=%HERE%sidecar\ear_server.py"

rem local-only EAR_HOME (NOT exported: an explicit EAR_HOME disables the legacy fallback in ear_paths)
set "EH=%EAR_HOME%"
if not defined EH set "EH=%USERPROFILE%\.dsh\our-ear"

if not defined EAR_PORT set "EAR_PORT=18760"
set "PORT=%EAR_PORT%"

rem keep the port numeric
echo %PORT%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 (
  echo [our-ear] EAR_PORT is not a number: "%PORT%"
  exit /b 2
)

if not exist "%SERVER%" (
  echo [our-ear] missing sidecar script: "%SERVER%"
  exit /b 2
)

rem ---- data / log directory ----
set "DD=%EAR_DATA_DIR%"
if not defined DD if exist "%HERE%..\..\models" set "DD=%HERE%data"
if not defined DD if exist "%HERE%..\..\tools\our-ear\data" set "DD=%HERE%data"
if not defined DD set "DD=%EH%\data"
set "EAR_DATA_DIR=%DD%"
set "LOG=%DD%\sidecar.log"

rem ---- find a Python 3 interpreter ----
set "PY="
set "PY_ARGS="
if defined EAR_PYTHON set "PY=%EAR_PYTHON%"
if not defined PY if exist "%EH%\venv\Scripts\python.exe" set "PY=%EH%\venv\Scripts\python.exe"
if not defined PY if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe" set "PY=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
if not defined PY if exist "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\python\python.exe" set "PY=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\python\python.exe"
if not defined PY (
  for /f "delims=" %%i in ('where py 2^>nul') do if not defined PY set "PY=%%i"
  if defined PY set "PY_ARGS=-3"
)
if not defined PY (
  for /f "delims=" %%i in ('where python 2^>nul') do if not defined PY set "PY=%%i"
)
if not defined PY (
  echo [our-ear] no Python found.
  echo [our-ear] set EAR_PYTHON to a Python 3 executable, or install Python 3 on PATH; pip packages go to "%EH%\pylib".
  exit /b 9009
)

rem ---- pylib (installer: pip install --target <EAR_HOME>\pylib; no venv) ----
if exist "%EH%\pylib" set "PYTHONPATH=%EH%\pylib;%PYTHONPATH%"

rem 1) already listening?
powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', [int]'%PORT%'); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 (
  echo [our-ear] sidecar already listening on 127.0.0.1:%PORT%
  exit /b 0
)

if not exist "%DD%" mkdir "%DD%"
echo [our-ear] python: "%PY%" %PY_ARGS%
echo [our-ear] data dir: "%DD%"
echo [our-ear] starting sidecar on 127.0.0.1:%PORT% ...
start "our-ear-sidecar" /min cmd /s /c ""%PY%" %PY_ARGS% -X utf8 "%SERVER%" --port %PORT% >> "%LOG%" 2>&1"

rem 2) wait up to ~8s for the port to open
powershell -NoProfile -Command "$sw = [System.Diagnostics.Stopwatch]::StartNew(); while ($sw.Elapsed.TotalSeconds -lt 8) { try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', [int]'%PORT%'); $c.Close(); exit 0 } catch {} }; exit 1"
if errorlevel 1 (
  echo [our-ear] sidecar did not open port %PORT% within 8s.
  echo [our-ear] see log: "%LOG%"
  exit /b 1
)

echo [our-ear] sidecar is listening on 127.0.0.1:%PORT%
endlocal & exit /b 0
