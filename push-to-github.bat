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
for /f "delims=" %%i in ('git remote get-url origin 2^>nul') do set "CUR_ORIGIN=%%i"
if not "%CUR_ORIGIN%"=="" set "DEFAULT_REPO=%CUR_ORIGIN%"
set /p REPO_URL=Enter GitHub repo URL [Press Enter for %DEFAULT_REPO%]: 
if "%REPO_URL%"=="" set "REPO_URL=%DEFAULT_REPO%"
set "LATEST_TAG=v2.0.1"
for /f "delims=" %%t in ('git describe --tags --abbrev=0 2^>nul') do set "LATEST_TAG=%%t"
echo.
echo [1/3] Setting origin to %REPO_URL% ...
git remote get-url origin >nul 2>nul
if errorlevel 1 (
  git remote add origin "%REPO_URL%"
) else (
  git remote set-url origin "%REPO_URL%"
)
echo [2/3] Pushing main branch...
git push -u origin main
if errorlevel 1 (
  echo [ERROR] Push failed. Make sure the repository exists on GitHub and you are signed in.
  pause
  exit /b 1
)
echo [3/3] Pushing tag %LATEST_TAG% to trigger Windows setup.exe + Android .apk build...
git push origin "%LATEST_TAG%" --force
if errorlevel 1 (
  echo [WARN] Tag push failed, check GitHub Actions permissions.
) else (
  echo.
  echo [OK] Done! Open your GitHub repo and open Actions / Releases to download setup.exe and .apk.
)
ping -n 3 127.0.0.1 >nul
endlocal
