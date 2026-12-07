@echo off
setlocal
set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" (
  for /f "delims=" %%I in ('where node.exe 2^>nul') do (
    set "NODE_EXE=%%I"
    goto :run_guard
  )
  echo {"decision":"deny","reason":"PreToolUse guard failed: node.exe not found (fail-closed)."}
  exit /b 0
)
:run_guard
"%NODE_EXE%" "%~dp0pre_tool_guard.ts"
if errorlevel 1 (
  echo {"decision":"deny","reason":"PreToolUse guard exited with error (fail-closed)."}
  exit /b 0
)
exit /b 0
