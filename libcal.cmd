@echo off
REM SCRIPT: REUSABLE | Purpose: the one user-facing entry for LibCal booking, favorites, formula and automatic rules | Usage: libcal.cmd help
REM Keep this wrapper pure ASCII; cmd.exe decodes batch files with the ANSI code page.
chcp 65001 >nul 2>&1
node "%~dp0libcal.mjs" %*
exit /b %ERRORLEVEL%
