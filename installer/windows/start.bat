@echo off
title AI Movie Studio Khmer - keep this window open
cd /d "%~dp0"
set "PYTHONHOME="
set "PYTHONPATH="
set "PYTHONNOUSERSITE=1"
set "PYTHONUTF8=1"
"%~dp0python\python.exe" "%~dp0app\launcher.py" %*
if errorlevel 1 pause
