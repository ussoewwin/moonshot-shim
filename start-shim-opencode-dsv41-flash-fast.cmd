@echo off
REM ============================================================
REM  start-shim-opencode-dsv41-flash-fast.cmd
REM  AutoClaw <-> OpenCode Go DeepSeek V4.1 Flash Fast relay (port 8799).
REM    AutoClaw -> http://127.0.0.1:8799/v1 -> https://opencode.ai/zen/go/v1
REM ============================================================

setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-shim-opencode-dsv41-flash-fast.ps1"
endlocal
