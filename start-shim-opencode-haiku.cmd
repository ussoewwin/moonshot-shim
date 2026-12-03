@echo off
REM ============================================================
REM  start-shim-opencode-haiku.cmd
REM  AutoClaw <-> OpenCode Go Claude Haiku 5.5 relay (port 8804).
REM    AutoClaw -> http://127.0.0.1:8804/v1 -> https://opencode.ai/zen/go/v1
REM ============================================================

setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-shim-opencode-haiku.ps1"
endlocal
