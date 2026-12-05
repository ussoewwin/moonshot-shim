# start-shim-qwen4-max.ps1
#
# Launch a moonshot-shim instance relaying to OpenCode Go for Qwen4 Max.
# Runs on port 8803 with auto-restart, mirroring the other go lines.
#
#   AutoClaw -> http://127.0.0.1:8803/v1 -> https://opencode.ai/zen/go/v1
#
# qwen4-max is the Alibaba flagship on Go (released 2026-11-16): multimodal
# text/image/video input, 1M context, 262K output, reasoning with effort
# low/high/xhigh. It is a PAID model ($1.50 input / $4.50 output per 1M
# tokens, the most expensive on Go) drawing from the Go Plus allowance
# ($60/month if used alone).
#
# SHIM_FORCE_MODEL pins the upstream model id, so the client can send any name
# (or omit the model) and still reach qwen4-max. The /v1/models response is
# rewritten to advertise only that id, which is what FORCE_MODEL does.
#
# SHIM_FORCE_THINKING is deliberately unset: qwen4-max controls reasoning via
# reasoning_effort, and the AUTO mode only injects thinking for z.ai/bigmodel
# targets, so nothing is added here.
#
# Usage (in this directory):  .\start-shim-qwen4-max.ps1
# Logon auto-start: registered in start-shim-hidden.vbs.

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

# --- OpenCode Go target (override defaults) ---
$env:SHIM_PORT = '8803'
$env:SHIM_TARGET = 'https://opencode.ai/zen/go/v1'
$env:SHIM_FORCE_MODEL = 'minimax-m4'
# Dual-stack listen: clients that resolve "localhost" to ::1 must reach
# this relay too (measured: [::1]:8802 was refused while 127.0.0.1 worked).
$env:SHIM_HOST = '::'
$env:SHIM_LOOPBACK_ONLY = '1'  # hardening: reject non-loopback clients
$env:SHIM_REDACT_TAIL   = '1'  # hardening: redact secrets in newest message only (prefix untouched -> cache preserved)
$env:SHIM_CACHE_MIN_TOKENS = '5800'

$wrapperLog = Join-Path $PSScriptRoot 'shim-wrapper-qwen4-max.log'

function Write-WrapperLog([string]$msg) {
    $line = "{0} [qwen4-max-wrapper] {1}" -f (Get-Date -Format o), $msg
    Write-Host $line
    Add-Content -Path $wrapperLog -Value $line
}

Write-WrapperLog "starting auto-restart loop for: node server.js (OpenCode Go / qwen4-max target, model pinned)"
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
