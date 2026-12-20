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
set "LATEST_TAG=v2.3.0"
for /f "delims=" %%t in ('git tag --points-at HEAD 2^>nul') do set "LATEST_TAG=%%t"
for /f "delims=" %%c in ('git rev-parse --short HEAD 2^>nul') do set "HEAD_HASH=%%c"
echo.
echo [Info] HEAD=%HEAD_HASH%  Tag=%LATEST_TAG%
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
  pause
  exit /b 1
) else (
  echo.
  echo [OK] Done! Pushed main (%HEAD_HASH%) and tag %LATEST_TAG%.
  echo Open https://github.com/rayneboy5/hidden-assistant/actions to check the build.
  pause
)
endlocal
