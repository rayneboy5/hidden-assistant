@echo off
setlocal EnableExtensions
cd /d "%~dp0"
echo ======================================================
echo   HiddenAssistant - Push to GitHub (Windows + Android)
echo ======================================================
echo.
where git >nul 2>nul
if errorlevel 1 (
  echo [ERROR] git not found in PATH. Please install Git for Windows.
  pause
  exit /b 1
)
set "DEFAULT_REPO=https://github.com/rayneboy5/hidden-assistant.git"
set /p REPO_URL=Enter GitHub repo URL [Press Enter for %DEFAULT_REPO%]: 
if "%REPO_URL%"=="" set "REPO_URL=%DEFAULT_REPO%"
echo.
echo [1/3] Setting origin to %REPO_URL% ...
git remote get-url origin >nul 2>nul
if errorlevel 1 (
  git remote add origin "%REPO_URL%"
) else (
  git remote set-url origin "%REPO_URL%"
)
echo [2/3] Pushing main branch (browser auth may pop up)...
git push -u origin main
if errorlevel 1 (
  echo [ERROR] Push failed. Make sure the repository exists on GitHub and you are signed in.
  pause
  exit /b 1
)
echo [3/3] Pushing tag v2.0.0 to trigger Windows + Android build...
git push origin v2.0.0 --force
if errorlevel 1 (
  echo [WARN] Tag push failed, check GitHub Actions permissions.
) else (
  echo.
  echo [OK] Done! Open your GitHub repo -> Actions tab to watch Windows .exe and Android .apk build.
)
ping -n 3 127.0.0.1 >nul
endlocal
