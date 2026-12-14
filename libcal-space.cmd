@echo off
REM SCRIPT: REUSABLE | Purpose: wrapper for libcal-space.mjs (no need to remember the node path) | Usage: libcal-space.cmd --location pr --date today
REM Keep this file pure ASCII: cmd.exe decodes batch files as ANSI/GBK and multi-byte
REM characters in REM lines have eaten the following text on this machine before.
REM Set UTF-8 so non-ASCII library/room names render correctly in the console.
chcp 65001 >nul 2>&1
node "%~dp0libcal-space.mjs" %*
REM Exit code is propagated. The script itself pauses only when started with no
REM arguments in a real terminal, so double-click keeps the window open while
REM automation (piped stdin) never hangs.
exit /b %ERRORLEVEL%
