# DSH stage backend - unattended launcher
#
# Purpose: silently start the backend after login via a scheduled task.
# Behavior:
#   1) If TCP port 17890 is already listening, exit without starting a duplicate.
#   2) Otherwise start packages/stage-backend/dist/index.js with Node.js.
#   3) Boot logs go to ../_setup_logs relative to the repository root by default.
#      Override the directory with -LogDir or DSH_STAGE_BOOT_LOG_DIR.
#
# Manual debug:
#   powershell -NoProfile -ExecutionPolicy Bypass -File <repo-root>\scripts\start-backend.ps1

param(
  [string]$LogDir = ""
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path $PSScriptRoot -Parent
$root = Join-Path $repoRoot 'packages\stage-backend'

if ([string]::IsNullOrWhiteSpace($LogDir)) {
  if (-not [string]::IsNullOrWhiteSpace($env:DSH_STAGE_BOOT_LOG_DIR)) {
    $LogDir = $env:DSH_STAGE_BOOT_LOG_DIR
  } else {
    # Preserve the existing sibling-directory layout: <parent>\_setup_logs.
    $LogDir = Join-Path (Split-Path $repoRoot -Parent) '_setup_logs'
  }
}

$port = 17890
$node = 'C:\Program Files\nodejs\node.exe'

if (-not (Test-Path -LiteralPath $root)) {
  throw "Backend directory not found: $root"
}
if (-not (Test-Path -LiteralPath $LogDir)) {
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

# A listener already exists; do not create a second backend process.
$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listening) { exit 0 }

if (-not (Test-Path -LiteralPath $node)) {
  # Fall back to Node from PATH when the standard machine-wide path is absent.
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { exit 1 }
  $node = $cmd.Source
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Start-Process -FilePath $node `
  -ArgumentList 'dist\index.js', '--log-level=info' `
  -WorkingDirectory $root `
  -WindowStyle Hidden `
  -RedirectStandardOutput (Join-Path $LogDir "boot-$stamp.out.log") `
  -RedirectStandardError  (Join-Path $LogDir "boot-$stamp.err.log")
