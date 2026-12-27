@echo off
setlocal enabledelayedexpansion
set "PYTHONUTF8=1"
rem py.cmd - run Python with the interpreter bundled with DSH or configured via env.
rem NOTE: pure ASCII on purpose (cmd + codepage issues). Do not add non-ASCII comments here.
rem
rem Lookup order:
rem   1) XU_CORE_PYTHON environment variable (file path or command name via where)
rem   2) DSH_PYTHON environment variable (file path or command name via where)
rem   3) DSH bundled runtime: %DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe
rem      (when DSH_HOME is not set, %USERPROFILE%\.dsh is used)
rem   3b) any other dsh-runtimes\* under that SAME base, EXCEPT *.previous
rem   4) python on PATH
rem   5) py -3 Windows Python Launcher fallback

set "PY="
set "PY_ARG="

if defined XU_CORE_PYTHON (
  if exist "%XU_CORE_PYTHON%" (
    set "PY=%XU_CORE_PYTHON%"
  ) else (
    for /f "delims=" %%P in ('where "%XU_CORE_PYTHON%" 2^>nul') do if not defined PY set "PY=%%P"
  )
)

if not defined PY if defined DSH_PYTHON (
  if exist "%DSH_PYTHON%" (
    set "PY=%DSH_PYTHON%"
  ) else (
    for /f "delims=" %%P in ('where "%DSH_PYTHON%" 2^>nul') do if not defined PY set "PY=%%P"
  )
)

if defined DSH_HOME (
  set "RUNTIMES=%DSH_HOME%\dsh-runtimes"
) else (
  set "RUNTIMES=%USERPROFILE%\.dsh\dsh-runtimes"
)

if not defined PY (
  if exist "!RUNTIMES!\dsh-primary-runtime\dependencies\python\python.exe" (
    set "PY=!RUNTIMES!\dsh-primary-runtime\dependencies\python\python.exe"
  )
)

if not defined PY (
  for /d %%D in ("!RUNTIMES!\*") do (
    set "CAND=%%~nxD"
    if "!CAND:.previous=!"=="!CAND!" (
      if exist "%%D\dependencies\python\python.exe" set "PY=%%D\dependencies\python\python.exe"
    )
  )
)

if not defined PY (
  for /f "delims=" %%P in ('where python 2^>nul') do if not defined PY set "PY=%%P"
)

if not defined PY (
  for /f "delims=" %%P in ('where py 2^>nul') do if not defined PY (
    set "PY=%%P"
    set "PY_ARG=-3"
  )
)

if not defined PY (
  echo [py.cmd] Python not found: no bundled interpreter, none on PATH. 1>&2
  echo [py.cmd] Set XU_CORE_PYTHON / DSH_PYTHON or ensure python/py is on PATH. 1>&2
  exit /b 9009
)

rem Self-check: a broken interpreter must not be passed to the caller.
"!PY!" !PY_ARG! -c "import encodings" >nul 2>&1
if errorlevel 1 (
  echo [py.cmd] Interpreter is broken: "!PY!" !PY_ARG! 1>&2
  echo [py.cmd] It cannot import encodings. Expected a working one under: 1>&2
  echo [py.cmd]   !RUNTIMES!\dsh-primary-runtime\dependencies\python\python.exe 1>&2
  exit /b 9010
)

"!PY!" !PY_ARG! %*
exit /b %ERRORLEVEL%
