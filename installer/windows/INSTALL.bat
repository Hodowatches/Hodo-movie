@echo off
title AI Movie Studio Khmer - Install
if not exist "%~dp0setup\install.ps1" goto :notextracted
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\install.ps1" %*
exit /b %errorlevel%
:notextracted
echo.
echo  Please extract the zip file first:
echo.
echo    1. Close this window.
echo    2. Right-click the zip file, choose "Extract All...", then "Extract".
echo    3. Open the new folder and double-click INSTALL again.
echo.
pause
exit /b 1
