# start-shim-opencode-haiku.ps1
#
# Shim instance relaying OpenCode Go (zen) for Claude Haiku 5.5.
# Runs on port 8804 with auto-restart, mirroring the other go lines.
#
#   AutoClaw -> http://127.0.0.1:8804/v1 -> https://opencode.ai/zen/go/v1
#
# UPSTREAM MODEL ID: claude-haiku-5-5
#
# Usage (in this directory):  .\start-shim-opencode-haiku.ps1
# Logon auto-start: registered in start-shim-hidden.vbs.

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

# --- OpenCode Go target (override defaults) ---
$env:SHIM_PORT = '8804'
$env:SHIM_TARGET = 'https://opencode.ai/zen/go/v1'
$env:SHIM_FORCE_MODEL = 'claude-haiku-5-5'
$env:SHIM_LOOPBACK_ONLY = '1'
$env:SHIM_REDACT_TAIL = '1'

$wrapperLog = Join-Path $PSScriptRoot 'shim-wrapper-opencode-haiku.log'

function Write-WrapperLog([string]$msg) {
    $line = "{0} [opencode-haiku-wrapper] {1}" -f (Get-Date -Format o), $msg
    Write-Host $line
    Add-Content -Path $wrapperLog -Value $line
}

Write-WrapperLog "starting auto-restart loop for: node server.js (OpenCode Go / Claude Haiku 5.5 target, model pinned)"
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
