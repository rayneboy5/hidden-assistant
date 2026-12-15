@echo off
setlocal EnableExtensions
cd /d "%~dp0"
echo === HiddenAssistant Build Launcher ===
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH.
  pause
  exit /b 1
)
if not exist "dist\win-unpacked" mkdir "dist\win-unpacked"
call npm run build:win
if errorlevel 1 (
  echo [ERROR] Build failed.
  pause
  exit /b 1
)
echo [OK] Build finished. Check dist\ directory.
ping -n 3 127.0.0.1 >nul
endlocal
