@echo off
setlocal EnableDelayedExpansion
rem ==========================================================================
rem  push.bat - commit everything and send it to GitHub.
rem  GitHub no longer accepts passwords, so on the first push a browser window
rem  opens for sign-in. If it never appears, use the token method printed at
rem  the end.
rem ==========================================================================

cd /d "%~dp0"

if not defined GH_URL set "GH_URL=https://github.com/justinwongmsec/job-roulette.git"

git remote add origin "%GH_URL%" >nul 2>&1
git remote set-url origin "%GH_URL%"

echo.
echo   Repo: %GH_URL%
echo.

git commit -a -m "Update Job Roulette" >nul 2>&1
if not errorlevel 1 (
  echo   Committed pending changes.
) else (
  echo   Nothing new to commit.
)

echo   Pushing to GitHub...
git push -u origin main
set "RC=%ERRORLEVEL%"

echo.
if not "%RC%"=="0" goto authfail
echo   ============================================
echo    Pushed successfully. Refresh the repo page.
echo   ============================================
echo.
goto end

:authfail
echo   ============================================
echo    GitHub rejected the push.
echo   ============================================
echo.
echo   Do this first, then re-run this script:
echo     1. Open PowerShell yourself (Start menu, type powershell).
echo     2. cd "C:\Users\MSECWDXJ\Downloads\Deepseek Test\job-roulette"
echo     3. git push -u origin main
echo     4. A browser tab should open. Sign in and click Authorize.
echo.
echo   If the browser tab never opens, your network is blocking the sign-in
echo   helper. Create a token instead - NEVER send it to anyone, not even in
echo   this chat:
echo     https://github.com/settings/tokens
echo     Generate new token (fine-grained) - Contents: Read and write - then
echo     paste it as the "password" when Git asks.
echo.
pause

:end
endlocal
