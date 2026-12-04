@echo off
rem Installs Activity Log for this Windows user (no administrator rights needed).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-ActivityLog.ps1" %*
echo.
pause
