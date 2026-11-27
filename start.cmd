@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Please run setup.ps1 first.
  pause
  exit /b 1
)
if not exist "frontend\dist\index.html" (
  echo Frontend not built. Run setup.ps1 first.
  pause
  exit /b 1
)
echo BOSS Agent: http://127.0.0.1:8765
echo Keep this window running. Ctrl+C stops the local server.
echo Real single-job and batch sending require confirmation in the workbench.
set BOSS_AGENT_NOTIFICATIONS=1
".venv\Scripts\python.exe" -m uvicorn backend.api.main:app --host 127.0.0.1 --port 8765
pause
