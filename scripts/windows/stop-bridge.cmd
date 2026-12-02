@echo off
setlocal
set "BRIDGE=%~dp0..\..\bridge"
if exist "%BRIDGE%\bridge.pid" (
  set /p OLDPID=<"%BRIDGE%\bridge.pid"
  taskkill /PID %OLDPID% /T /F >nul 2>&1
  del "%BRIDGE%\bridge.pid"
  echo Bridge process stopped
) else (
  echo No bridge.pid found
)
lark-cli.cmd event stop --force >nul 2>&1
echo Event bus stopped
