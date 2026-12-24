@echo off
REM AI Movie Studio Khmer - local Windows installation
REM Requires: Python 3.10+ (python.org) and FFmpeg (winget install Gyan.FFmpeg)
cd /d "%~dp0"

REM Find a real Python. The "python" alias from WindowsApps only opens the Store, so test it.
set "PY="
py -3 --version >nul 2>nul && set "PY=py -3"
if not defined PY (python --version >nul 2>nul && set "PY=python")
if not defined PY (echo Python not found. Install it from https://www.python.org/downloads/ & pause & exit /b 1)

REM FFmpeg installed by winget may not be on PATH yet.
if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe" set "PATH=%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%"
for /d %%D in ("%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg*") do for /d %%E in ("%%D\ffmpeg-*") do if exist "%%E\bin\ffmpeg.exe" set "PATH=%%E\bin;%PATH%"
where ffmpeg >nul 2>nul || (echo FFmpeg not found. Run: winget install Gyan.FFmpeg   then reopen this window. & pause & exit /b 1)

if not exist .venv\Scripts\python.exe (%PY% -m venv .venv || goto :err)
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
python -m pip install -r requirements.txt || goto :err
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\download_models.ps1 || goto :err
if not exist .env copy .env.example .env
echo.
echo Installed. Start the app with run_windows.bat
pause
exit /b 0
:err
echo Installation failed.
pause
exit /b 1