# start-shim-opencode-kimi.ps1
#
# Launch the SIXTH moonshot-shim instance relaying to OpenCode Go (zen) for kimi-k3.2-flash.
# Runs on port 8794 with auto-restart, mirroring the others.
#
#   AutoClaw -> http://127.0.0.1:8794/v1 -> https://opencode.ai/zen/go/v1
#
# kimi-k3.2-flash (released 2026-12-22) is the smaller, faster multimodal Kimi
# model with a 1M-token context window and always-on reasoning. It replaces
# kimi-k3.1-pro on this line (owner request, 2026-12-23). The model id is
# forwarded unchanged (client sends kimi-k3.2-flash; no SHIM_FORCE_MODEL).
# SHIM_FORCE_THINKING=enabled: measured 200 on kimi-k3.2-flash via the 8798
# enabled line (2026-12-23), so thinking injection stays on.
#
# SHIM_CACHE_MIN_TOKENS=10168 / sentence padding were measured for
# kimi-k3.1-pro; they are kept here unchanged and NOT re-measured for
# kimi-k3.2-flash.
#
# Usage (in this directory):  .\start-shim-opencode-kimi.ps1

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

# --- OpenCode Go target (override defaults) ---
$env:SHIM_PORT = '8794'
$env:SHIM_TARGET = 'https://opencode.ai/zen/go/v1'
$env:SHIM_FORCE_THINKING = 'enabled'  # kimi thinking on everywhere (owner request)
$env:SHIM_LOOPBACK_ONLY = '1'  # hardening: reject non-loopback clients
$env:SHIM_REDACT_TAIL   = '1'  # hardening: redact secrets in newest message only (prefix untouched -> cache preserved)
$env:SHIM_CACHE_MIN_TOKENS = '10168'
$env:SHIM_CACHE_PAD_STYLE = 'sentence'

$wrapperLog = Join-Path $PSScriptRoot 'shim-wrapper-opencode-kimi.log'

function Write-WrapperLog([string]$msg) {
    $line = "{0} [opencode-kimi-wrapper] {1}" -f (Get-Date -Format o), $msg
    Write-Host $line
    Add-Content -Path $wrapperLog -Value $line
}

Write-WrapperLog "starting auto-restart loop for: node server.js (OpenCode Go / KIMI target, kimi-k3.2-flash)"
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
