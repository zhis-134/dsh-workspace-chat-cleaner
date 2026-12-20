@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-for-codex.ps1"
if errorlevel 1 (
  echo Installation stopped. Check the message above.
  pause
  exit /b 1
)
echo Installation verified. Restart Codex to load the skill.
if not "%~1"=="--quiet" pause
