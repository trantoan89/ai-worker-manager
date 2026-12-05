@echo off
setlocal
rem %~dp0 is the folder of the link when this file is reached through a symlink,
rem so follow the link (dir prints "awm.cmd [target]") to find the repo.
set "AWM_BIN=%~dp0"
if not exist "%AWM_BIN%..\src\cli.ts" (
  pushd "%~dp0"
  for /f "tokens=2 delims=[]" %%T in ('dir /a:l "%~f0" 2^>nul ^| findstr /c:"["') do set "AWM_BIN=%%~dpT"
  popd
)
node --no-warnings "%AWM_BIN%..\src\cli.ts" %*
