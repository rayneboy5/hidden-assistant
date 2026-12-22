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
git config --global --add safe.directory "*" >nul 2>nul
set "REPO_URL=https://github.com/rayneboy5/hidden-assistant.git"
for /f "delims=" %%i in ('git remote get-url origin 2^>nul') do set "CUR_ORIGIN=%%i"
if not "%CUR_ORIGIN%"=="" set "REPO_URL=%CUR_ORIGIN%"
set "LATEST_TAG=v2.4.2"
for /f "delims=" %%t in ('git tag --points-at HEAD 2^>nul') do set "LATEST_TAG=%%t"
for /f "delims=" %%c in ('git rev-parse --short HEAD 2^>nul') do set "HEAD_HASH=%%c"
echo [Info] Repo=%REPO_URL%
echo [Info] HEAD=%HEAD_HASH%  Tag=%LATEST_TAG%
echo.
echo [1/3] Checking origin URL ...
git -c safe.directory=* remote get-url origin >nul 2>nul
if errorlevel 1 (
  git -c safe.directory=* remote add origin "%REPO_URL%"
) else (
  git -c safe.directory=* remote set-url origin "%REPO_URL%"
)
echo [2/3] Pushing main branch to GitHub...
git -c safe.directory=* push -u origin main
if errorlevel 1 (
  echo [Retry] First push attempt failed, retrying in 3 seconds...
  ping -n 4 127.0.0.1 >nul
  git -c safe.directory=* push -u origin main
)
if errorlevel 1 (
  echo.
  echo [ERROR] Push main failed! Please check your network / proxy to github.com or GitHub sign-in.
  pause
  exit /b 1
)
echo [3/3] Pushing tag %LATEST_TAG% to trigger Windows setup.exe + Android .apk build...
git -c safe.directory=* push origin "%LATEST_TAG%" --force
if errorlevel 1 (
  echo [Retry] Retrying tag push in 3 seconds...
  ping -n 4 127.0.0.1 >nul
  git -c safe.directory=* push origin "%LATEST_TAG%" --force
)
if errorlevel 1 (
  echo [WARN] Tag push failed, check network or GitHub Actions permissions.
  pause
  exit /b 1
) else (
  echo.
  echo [OK] Done! Pushed main (%HEAD_HASH%) and tag %LATEST_TAG%.
  echo GitHub Actions is now building Windows setup.exe + Android .apk (takes ~3-5 min).
  start "" "https://github.com/rayneboy5/hidden-assistant/actions"
  pause
)
endlocal
