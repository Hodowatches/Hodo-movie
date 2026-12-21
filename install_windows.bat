@echo off
REM AI Movie Studio Khmer - local Windows installation
REM Requires: Python 3.10+ (python.org, tick "Add to PATH") and FFmpeg (winget install Gyan.FFmpeg)
cd /d "%~dp0"
where python >nul 2>nul || (echo Python not found. Install it from https://www.python.org/downloads/ & pause & exit /b 1)
where ffmpeg >nul 2>nul || (echo FFmpeg not found. Run: winget install Gyan.FFmpeg   then reopen this window. & pause & exit /b 1)
python -m venv .venv || goto :err
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install -r requirements.txt || goto :err
powershell -ExecutionPolicy Bypass -File scripts\download_models.ps1 || goto :err
if not exist .env copy .env.example .env
echo.
echo Installed. Start the app with run_windows.bat
pause
exit /b 0
:err
echo Installation failed.
pause
exit /b 1
