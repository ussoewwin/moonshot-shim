@echo off
REM ============================================================
REM  start-shim-opencode-subq-savant14.cmd
REM  AutoClaw <-> OpenCode Go SubQ Savant 1.4 Free relay (port 8800).
REM    AutoClaw -> http://127.0.0.1:8800/v1 -> https://opencode.ai/zen/go/v1
REM ============================================================

setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-shim-opencode-subq-savant14.ps1"
endlocal
