@echo off
REM ============================================================
REM  start-shim-opencode-hy4-flash.cmd
REM  AutoClaw <-> OpenCode Go hy4-flash relay (port 8799).
REM    AutoClaw -> http://127.0.0.1:8799/v1 -> https://opencode.ai/zen/go/v1
REM ============================================================

setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-shim-opencode-hy4-flash.ps1"
endlocal