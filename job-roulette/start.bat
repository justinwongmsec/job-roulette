@echo off
setlocal EnableDelayedExpansion
rem ==========================================================================
rem  Job Roulette launcher  -  just double-click this file.
rem
rem  Starts the game at http://localhost:3000 and prints the address other
rem  devices on your Wi-Fi should use.  Stop it with Ctrl+C (or close the
rem  window).  The bundled DeepSeek Harness Node runtime is used if node is
rem  not installed on this PC.
rem ==========================================================================

if "%PORT%"=="" set "PORT=3000"
set "NODE="
set "IP="

where node >nul 2>&1
if %errorlevel%==0 (
  for /f "delims=" %%i in ('where node') do if not defined NODE set "NODE=%%i"
)

if not defined NODE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE=%LOCALAPPDATA%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"

if not defined NODE goto nonode

cd /d "%~dp0"

for /f "delims=: tokens=2" %%i in ('ipconfig ^| findstr /i /c:"IPv4 Address"') do set "IP=%%i"
set "IP=!IP: =!"

echo.
echo   ============================================
echo    Job Roulette is starting...
echo   ============================================
echo     Play here:      http://localhost:%PORT%
if defined IP echo     Teammates/Wi-Fi:  http://!IP!:%PORT%
echo     Health check:   http://localhost:%PORT%/api/health
echo.
echo     To test multiplayer right now: open the address in two
echo     windows (one of them incognito), claim a slot in one,
echo     spin, and watch the other update instantly.
echo.
echo     To stop: press Ctrl+C here, or just close this window.
echo.

"%NODE%" server.js
echo.
echo   Server stopped.
goto done

:nonode
echo.
echo   ============================================
echo    Node.js was not found on this computer.
echo   ============================================
echo.
echo   Option 1 - install it once (about 2 minutes, recommended)
echo     1. Open  https://nodejs.org/en/download
echo     2. Run the LTS installer and keep "Add to PATH" ticked.
echo     3. Close and reopen this window, then double-click start.bat again.
echo.
echo   Option 2 - you already have Node inside DeepSeek Harness, which this
echo     launcher looks for automatically at:
echo       %USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe
echo.
echo   If you are seeing this message, that runtime moved. Run:
echo     cd /d "%~dp0" ^&^& node server.js
echo     ...replacing "node" with the full path to any node.exe you have.
echo.
pause
exit /b 1

:done
endlocal
