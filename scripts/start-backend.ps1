# Prompt Players backend launcher for source checkout and portable folder.
#
# Behavior:
#   1) If TCP port 17890 is already listening, do not start another backend.
#   2) Start backend/dist/index.js with bundled runtime/node.exe when present,
#      otherwise use C:\Program Files\nodejs\node.exe or node from PATH.
#   3) With -LaunchUi, also start the desktop overlay after the backend process
#      has been requested. The overlay itself reconnects while backend boots.
#
# Manual debug:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\start-backend.ps1 -LaunchUi

param(
  [string]$LogDir = "",
  [switch]$LaunchUi
)

$ErrorActionPreference = 'Stop'

$scriptDir = $PSScriptRoot

# In a source checkout this file lives in <repo>\scripts. In a portable package
# it is copied to the package root next to backend\ and runtime\.
$portableLayout =
  (Test-Path -LiteralPath (Join-Path $scriptDir 'backend\dist\index.js')) -or
  (Test-Path -LiteralPath (Join-Path $scriptDir 'runtime\node.exe'))

if ($portableLayout) {
  $appRoot = $scriptDir
} else {
  $appRoot = Split-Path $scriptDir -Parent
}

$port = 17890

function Resolve-BackendDir {
  param([string]$Root)

  $portableBackend = Join-Path $Root 'backend'
  if (Test-Path -LiteralPath (Join-Path $portableBackend 'dist\index.js')) {
    return $portableBackend
  }

  $workspaceBackend = Join-Path $Root 'packages\stage-backend'
  if (Test-Path -LiteralPath (Join-Path $workspaceBackend 'dist\index.js')) {
    return $workspaceBackend
  }

  throw "Backend entry not found under: $Root"
}

function Resolve-NodeExe {
  param([string]$Root)

  if (-not [string]::IsNullOrWhiteSpace($env:DSH_STAGE_NODE_EXE)) {
    if (Test-Path -LiteralPath $env:DSH_STAGE_NODE_EXE) {
      return $env:DSH_STAGE_NODE_EXE
    }
    throw "DSH_STAGE_NODE_EXE points to a missing file: $env:DSH_STAGE_NODE_EXE"
  }

  $bundled = Join-Path $Root 'runtime\node.exe'
  if (Test-Path -LiteralPath $bundled) { return $bundled }

  $systemNode = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path -LiteralPath $systemNode) { return $systemNode }

  $fromPath = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($fromPath) { return $fromPath.Source }

  $fromPath = Get-Command node -ErrorAction SilentlyContinue
  if ($fromPath) { return $fromPath.Source }

  throw 'Node.js was not found. Portable packages should contain runtime\node.exe.'
}

function Resolve-LogDir {
  param([string]$Root, [string]$Explicit)

  if (-not [string]::IsNullOrWhiteSpace($Explicit)) { return $Explicit }
  if (-not [string]::IsNullOrWhiteSpace($env:DSH_STAGE_BOOT_LOG_DIR)) {
    return $env:DSH_STAGE_BOOT_LOG_DIR
  }

  if ($portableLayout) {
    return Join-Path $Root 'logs'
  }

  # Preserve the source-checkout sibling layout: <parent>\_setup_logs.
  return Join-Path (Split-Path $Root -Parent) '_setup_logs'
}

function Find-StageUiExe {
  param([string]$Root)

  $candidates = @(
    (Join-Path $Root 'Prompt Players.exe'),
    (Join-Path $Root 'prompt-players.exe'),
    (Join-Path $Root 'packages\stage-overlay\src-tauri\target\release\Prompt Players.exe'),
    (Join-Path $Root 'packages\stage-overlay\src-tauri\target\release\dsh-stage-overlay.exe')
  )

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

function Start-StageUiIfNeeded {
  param([string]$ExePath)

  if (-not $ExePath) { return }

  $processName = [System.IO.Path]::GetFileNameWithoutExtension($ExePath)
  $existing = Get-Process -Name $processName -ErrorAction SilentlyContinue
  if ($existing) { return }

  Start-Process -FilePath $ExePath -WorkingDirectory (Split-Path $ExePath -Parent) | Out-Null
}

$backendDir = Resolve-BackendDir -Root $appRoot
$nodeExe = Resolve-NodeExe -Root $appRoot
$resolvedLogDir = Resolve-LogDir -Root $appRoot -Explicit $LogDir

if (-not (Test-Path -LiteralPath $resolvedLogDir)) {
  New-Item -ItemType Directory -Path $resolvedLogDir -Force | Out-Null
}

$listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $listener) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $outLog = Join-Path $resolvedLogDir "boot-$stamp.out.log"
  $errLog = Join-Path $resolvedLogDir "boot-$stamp.err.log"

  Start-Process -FilePath $nodeExe `
    -ArgumentList 'dist\index.js', '--log-level=info' `
    -WorkingDirectory $backendDir `
    -WindowStyle Hidden `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog | Out-Null

  # The overlay retries its WebSocket connection, so a short boot wait is enough.
  Start-Sleep -Milliseconds 700
}

if ($LaunchUi) {
  $uiExe = Find-StageUiExe -Root $appRoot
  if ($uiExe) {
    Start-StageUiIfNeeded -ExePath $uiExe
  } else {
    Write-Warning "Prompt Players UI executable was not found under $appRoot"
  }
}
