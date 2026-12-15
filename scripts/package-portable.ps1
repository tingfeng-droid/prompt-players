# Build a copy-to-run Windows portable folder for Prompt Players.
#
# Output:
#   dist-portable\PromptPlayers-<version>-windows-x64\Prompt Players\
#   dist-portable\PromptPlayers-<version>-windows-x64.zip
#
# The package contains:
#   - Tauri release EXE (frontend and runtime GLBs are embedded by Tauri)
#   - compiled Node backend + production CommonJS dependencies
#   - bundled node.exe, so the target machine does not install Node.js
#   - silent VBS launcher and a debug CMD launcher
#   - compiled DSH bridge plugin files for later installation
#
# It does not install the DSH plugin, change DSH config, create a release, or push.

param(
  [string]$Version = "0.2.0",
  [string]$OutputDir = "",
  [switch]$SkipBuild,
  [switch]$SkipCompress
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
  $OutputDir = Join-Path $repoRoot "dist-portable"
}

$stagingRoot = Join-Path $OutputDir "PromptPlayers-$Version-windows-x64"
$appDir = Join-Path $stagingRoot "Prompt Players"
$zipPath = Join-Path $OutputDir "PromptPlayers-$Version-windows-x64.zip"

function Invoke-Checked {
  param([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory)
  Write-Host "==> $FilePath $($Arguments -join ' ')"
  Push-Location $WorkingDirectory
  try {
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "Command failed ($LASTEXITCODE): $FilePath $($Arguments -join ' ')"
    }
  } finally {
    Pop-Location
  }
}

function Copy-RequiredFile {
  param([string]$Source, [string]$Destination)
  if (-not (Test-Path -LiteralPath $Source)) {
    throw "Required file not found: $Source"
  }
  $destParent = Split-Path $Destination -Parent
  if (-not (Test-Path -LiteralPath $destParent)) {
    New-Item -ItemType Directory -Path $destParent -Force | Out-Null
  }
  Copy-Item -LiteralPath $Source -Destination $Destination -Force
}

function Copy-RequiredTree {
  param([string]$Source, [string]$Destination)
  if (-not (Test-Path -LiteralPath $Source)) {
    throw "Required directory not found: $Source"
  }
  if (Test-Path -LiteralPath $Destination) {
    Remove-Item -LiteralPath $Destination -Recurse -Force
  }
  New-Item -ItemType Directory -Path $Destination -Force | Out-Null
  Get-ChildItem -LiteralPath $Source -Force |
    Copy-Item -Destination $Destination -Recurse -Force
}

function Get-FileSha256Hex {
  param([string]$Path)

  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($Path)
    try {
      $digest = $sha.ComputeHash($stream)
      return (($digest | ForEach-Object { $_.ToString("x2") }) -join "")
    } finally {
      $stream.Dispose()
    }
  } finally {
    $sha.Dispose()
  }
}

function Copy-PackageNodeModules {
  param([string]$TargetPackageDir)

  $modulesDir = Join-Path $TargetPackageDir "node_modules"
  New-Item -ItemType Directory -Path $modulesDir -Force | Out-Null

  $wsSource = Join-Path $repoRoot "node_modules\ws"
  $wsTarget = Join-Path $modulesDir "ws"
  Copy-RequiredTree -Source $wsSource -Destination $wsTarget

  $protocolSource = Join-Path $repoRoot "packages\protocol"
  $protocolTarget = Join-Path $modulesDir "@dsh-stage\protocol"
  New-Item -ItemType Directory -Path (Split-Path $protocolTarget -Parent) -Force | Out-Null
  Copy-RequiredTree -Source (Join-Path $protocolSource "dist") -Destination (Join-Path $protocolTarget "dist")
  Copy-RequiredFile -Source (Join-Path $protocolSource "package.json") -Destination (Join-Path $protocolTarget "package.json")
  if (Test-Path -LiteralPath (Join-Path $protocolSource "schema")) {
    Copy-RequiredTree -Source (Join-Path $protocolSource "schema") -Destination (Join-Path $protocolTarget "schema")
  }
}

if (-not $SkipBuild) {
  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
  if (-not $npm) { throw "npm was not found. Build on a machine with Node.js 20+." }
  $npmPath = $npm.Source

  Invoke-Checked -FilePath $npmPath -Arguments @("run", "build") -WorkingDirectory $repoRoot
  Invoke-Checked -FilePath $npmPath -Arguments @("run", "build", "-w", "@dsh-stage/dsh-plugin-stage") -WorkingDirectory $repoRoot
  # Tauri's beforeBuildCommand runs the Vite production build and embeds dist/.
  Invoke-Checked -FilePath $npmPath -Arguments @("run", "overlay:build") -WorkingDirectory $repoRoot
}

$exeSource = Join-Path $repoRoot "packages\stage-overlay\src-tauri\target\release\dsh-stage-overlay.exe"
$backendDist = Join-Path $repoRoot "packages\stage-backend\dist"
$backendPackage = Join-Path $repoRoot "packages\stage-backend\package.json"
$pluginDir = Join-Path $repoRoot "packages\dsh-plugin-stage"
$nodeSource = "C:\Program Files\nodejs\node.exe"

if (-not (Test-Path -LiteralPath $exeSource)) {
  throw "Release EXE not found: $exeSource. Run without -SkipBuild first."
}
if (-not (Test-Path -LiteralPath $backendDist)) {
  throw "Backend dist not found: $backendDist. Run npm run build first."
}
if (-not (Test-Path -LiteralPath $nodeSource)) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { throw "Node.exe not found for bundled runtime." }
  $nodeSource = $nodeCmd.Source
}

$nodeVersionText = (& $nodeSource --version) 2>$null
if ($LASTEXITCODE -ne 0 -or $nodeVersionText -notmatch '^v(\d+)\.') {
  throw "Bundled node.exe failed version check: $nodeSource"
}
$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt 20) {
  throw "Prompt Players requires Node 20+. Found $nodeVersionText at $nodeSource"
}

if (Test-Path -LiteralPath $stagingRoot) {
  Remove-Item -LiteralPath $stagingRoot -Recurse -Force
}
if ((-not $SkipCompress) -and (Test-Path -LiteralPath $zipPath)) {
  Remove-Item -LiteralPath $zipPath -Force
}
New-Item -ItemType Directory -Path $appDir -Force | Out-Null

# UI
Copy-RequiredFile -Source $exeSource -Destination (Join-Path $appDir "Prompt Players.exe")

# Backend
Copy-RequiredTree -Source $backendDist -Destination (Join-Path $appDir "backend\dist")
Copy-RequiredFile -Source $backendPackage -Destination (Join-Path $appDir "backend\package.json")
Copy-PackageNodeModules -TargetPackageDir (Join-Path $appDir "backend")

# Bundled Node runtime and its license.
Copy-RequiredFile -Source $nodeSource -Destination (Join-Path $appDir "runtime\node.exe")
$nodeLicense = Join-Path (Split-Path $nodeSource -Parent) "LICENSE"
if (Test-Path -LiteralPath $nodeLicense) {
  Copy-RequiredFile -Source $nodeLicense -Destination (Join-Path $appDir "runtime\NODE-LICENSE.txt")
}

# Launchers
Copy-RequiredFile -Source (Join-Path $repoRoot "scripts\start-backend.ps1") -Destination (Join-Path $appDir "start-backend.ps1")
Copy-RequiredFile -Source (Join-Path $repoRoot "scripts\start-prompt-players.vbs") -Destination (Join-Path $appDir "启动 Prompt Players.vbs")

$debugCmd = @'
@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist logs mkdir logs
echo Starting Prompt Players backend in this window...
start "Prompt Players Backend" /min /d "%~dp0backend" "%~dp0runtime\node.exe" dist\index.js --log-level=info
timeout /t 1 /nobreak >nul
start "" "%~dp0Prompt Players.exe"
'@
[System.IO.File]::WriteAllText((Join-Path $appDir "调试启动（显示后端）.cmd"), $debugCmd, [System.Text.Encoding]::ASCII)

# DSH plugin build output. It is intentionally not installed into a DSH profile here.
$pluginTarget = Join-Path $appDir "integrations\dsh-plugin-stage"
Copy-RequiredTree -Source (Join-Path $pluginDir "dist") -Destination (Join-Path $pluginTarget "dist")
Copy-RequiredFile -Source (Join-Path $pluginDir "package.json") -Destination (Join-Path $pluginTarget "package.json")
foreach ($relative in @("cordis.patch.yml", "README.md")) {
  $source = Join-Path $pluginDir $relative
  if (Test-Path -LiteralPath $source) {
    Copy-RequiredFile -Source $source -Destination (Join-Path $pluginTarget $relative)
  }
}
if (Test-Path -LiteralPath (Join-Path $pluginDir "locale")) {
  Copy-RequiredTree -Source (Join-Path $pluginDir "locale") -Destination (Join-Path $pluginTarget "locale")
}
Copy-PackageNodeModules -TargetPackageDir $pluginTarget

# Legal / docs
foreach ($relative in @("LICENSE", "README.md", "docs\ASSETS-LICENSE.md", "docs\ASSETS.md")) {
  $source = Join-Path $repoRoot $relative
  if (Test-Path -LiteralPath $source) {
    $name = Split-Path $relative -Leaf
    Copy-RequiredFile -Source $source -Destination (Join-Path $appDir $name)
  }
}

$readme = @"
Prompt Players $Version Windows 便携版
=====================================

普通使用：
  双击「启动 Prompt Players.vbs」。
  第一次启动后如果看不到角色，检查任务栏/屏幕边缘；舞台是透明置顶窗口。

排查问题：
  双击「调试启动（显示后端）.cmd」，保留后端窗口日志。
  普通启动的日志在 logs 目录。

端口：
  后端只监听本机 127.0.0.1:17890。重复启动不会拉起第二个后端。

DSH 联动：
  integrations\dsh-plugin-stage 内是已构建的 DSH 监听插件文件。
  本便携包不会自动安装或重启 DSH；需要按 DSH profile 的插件方式另行安装。

素材授权：
  角色素材为维护者自制的非官方二创内容，禁止他人商用；详见 ASSETS-LICENSE.md。
"@
[System.IO.File]::WriteAllText((Join-Path $appDir "使用说明.txt"), $readme, [System.Text.UTF8Encoding]::new($true))

# Normalize VBS/CMD line endings for Windows Script Host/cmd.
foreach ($textFile in @(
  (Join-Path $appDir "启动 Prompt Players.vbs"),
  (Join-Path $appDir "调试启动（显示后端）.cmd")
)) {
  $text = [System.IO.File]::ReadAllText($textFile) -replace "`r?`n", "`r`n"
  [System.IO.File]::WriteAllText($textFile, $text, [System.Text.Encoding]::ASCII)
}

# Checksums for all packaged files.
$checksumPath = Join-Path $appDir "SHA256SUMS.txt"
$files = Get-ChildItem -LiteralPath $appDir -Recurse -File |
  Where-Object { $_.FullName -ne $checksumPath } |
  Sort-Object FullName
$lines = New-Object System.Collections.Generic.List[string]
foreach ($file in $files) {
  $relative = $file.FullName.Substring($appDir.Length).TrimStart("\", "/").Replace("\", "/")
  $hash = Get-FileSha256Hex -Path $file.FullName
  $lines.Add("$hash  $relative")
}
[System.IO.File]::WriteAllLines($checksumPath, $lines, [System.Text.UTF8Encoding]::new($false))

$fileCount = $files.Count + 1
$bytes = (Get-ChildItem -LiteralPath $appDir -Recurse -File | Measure-Object Length -Sum).Sum

if (-not $SkipCompress) {
  Compress-Archive -Path (Join-Path $stagingRoot "Prompt Players") -DestinationPath $zipPath -CompressionLevel Optimal
  $zipInfo = Get-Item -LiteralPath $zipPath
  $zipHash = Get-FileSha256Hex -Path $zipPath
} else {
  $zipInfo = $null
  $zipHash = $null
}

[pscustomobject]@{
  AppDir = $appDir
  FileCount = $fileCount
  UncompressedBytes = $bytes
  ZipPath = if ($zipInfo) { $zipInfo.FullName } else { $null }
  ZipBytes = if ($zipInfo) { $zipInfo.Length } else { 0 }
  ZipSha256 = $zipHash
  NodeVersion = $nodeVersionText
} | Format-List
