# start-shim-opencode-subq-savant14.ps1
#
# Launch a moonshot-shim instance relaying to OpenCode Go (zen) for SubQ Savant 1.4 Free.
# Runs on port 8800 with auto-restart, mirroring the other go lines.
#
#   AutoClaw -> http://127.0.0.1:8800/v1 -> https://opencode.ai/zen/go/v1
#
# subq-savant-1.4-free is the limited-time free model on Go (added 2026-12-06).
# It rejects the thinking field: measured 400 "thinking: cannot be represented
# by openai-responses" when SHIM_FORCE_THINKING=enabled. SHIM_FORCE_THINKING=strip
# removes thinking entirely (same as the GLM 8793/8796 lines); reasoning is on
# by default (catalog default effort high, effort low/high/max). The model id is
# forwarded unchanged (client sends subq-savant-1.4-free; no SHIM_FORCE_MODEL).
#
# Usage (in this directory):  .\start-shim-opencode-subq-savant14.ps1
# Logon auto-start: registered in start-shim-hidden.vbs.

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

# --- OpenCode Go target (override defaults) ---
$env:SHIM_PORT = '8800'
$env:SHIM_TARGET = 'https://opencode.ai/zen/go/v1'
$env:SHIM_FORCE_THINKING = 'strip'    # subq rejects thinking: strip it (measured 400 when enabled)
$env:SHIM_STRIP_THINKING_ALIASES = '1'  # subq also rejects enable_thinking/reasoning aliases (400 from go gateway)
$env:SHIM_LOOPBACK_ONLY = '1'  # hardening: reject non-loopback clients
$env:SHIM_REDACT_TAIL   = '1'  # hardening: redact secrets in newest message only (prefix untouched -> cache preserved)

$wrapperLog = Join-Path $PSScriptRoot 'shim-wrapper-opencode-subq-savant14.log'

function Write-WrapperLog([string]$msg) {
    $line = "{0} [opencode-subq-savant14-wrapper] {1}" -f (Get-Date -Format o), $msg
    Write-Host $line
    Add-Content -Path $wrapperLog -Value $line
}

Write-WrapperLog "starting auto-restart loop for: node server.js (OpenCode Go / SubQ Savant 1.4 Free target, thinking stripped)"
Write-WrapperLog "wrapper log : $wrapperLog"

$attempt = 0
while ($true) {
    $attempt++
    Write-WrapperLog "attempt #$attempt -> spawning node server.js"
    $startedAt = Get-Date

    try {
        & node server.js
        $exit = $LASTEXITCODE
    } catch {
        $exit = -1
        Write-WrapperLog ("spawn threw: " + $_.Exception.Message)
    }

    $duration = (Get-Date) - $startedAt
    Write-WrapperLog ("node exited code={0} after {1:n1}s" -f $exit, $duration.TotalSeconds)

    if ($duration.TotalSeconds -lt 5) { $sleep = 5 } else { $sleep = 2 }
    Write-WrapperLog "sleeping ${sleep}s before restart"
    Start-Sleep -Seconds $sleep
}
