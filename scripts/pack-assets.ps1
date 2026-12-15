# Pack runtime character assets into a local Release-style zip.
# This script only reads source assets and writes under dist-assets/.
# It does not upload a GitHub Release and does not modify tracked files.

param(
  [string]$Version = "0.2.0",
  [string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$overlayRoot = Join-Path $repoRoot "packages\stage-overlay"
$modelsRoot = Join-Path $overlayRoot "public\models"
$actorsRoot = Join-Path $overlayRoot "src\actors"
$assetLicense = Join-Path $repoRoot "docs\ASSETS-LICENSE.md"
$manifestTs = Join-Path $overlayRoot "src\stage3d\manifest.ts"

if ([string]::IsNullOrWhiteSpace($OutputDir)) {
  $OutputDir = Join-Path $repoRoot "dist-assets"
}

if (-not (Test-Path -LiteralPath $modelsRoot)) {
  throw "Models directory not found: $modelsRoot"
}
if (-not (Test-Path -LiteralPath $actorsRoot)) {
  throw "Actors directory not found: $actorsRoot"
}
if (-not (Test-Path -LiteralPath $assetLicense)) {
  throw "Asset license document not found: $assetLicense"
}
if (-not (Test-Path -LiteralPath $manifestTs)) {
  throw "3D manifest not found: $manifestTs"
}

# Runtime GLBs are the file:'models/*.glb' entries in manifest.ts.
# This avoids packing the much larger collection of historical models.
$manifestText = Get-Content -LiteralPath $manifestTs -Raw
$modelNames = [regex]::Matches($manifestText, "file:\s*'models/([^']+\.glb)'") |
  ForEach-Object { $_.Groups[1].Value } |
  Sort-Object -Unique

if ($modelNames.Count -lt 1) {
  throw "No runtime GLB entries were found in manifest.ts."
}

$stagingRoot = Join-Path $OutputDir "stage-prompt-players-assets-v$Version"
$zipPath = Join-Path $OutputDir "prompt-players-assets-v$Version.zip"

if (Test-Path -LiteralPath $stagingRoot) {
  Remove-Item -LiteralPath $stagingRoot -Recurse -Force
}
if (Test-Path -LiteralPath $zipPath) {
  Remove-Item -LiteralPath $zipPath -Force
}

New-Item -ItemType Directory -Path $stagingRoot -Force | Out-Null

$stagedModels = Join-Path $stagingRoot "packages\stage-overlay\public\models"
$stagedActors = Join-Path $stagingRoot "packages\stage-overlay\src\actors"
New-Item -ItemType Directory -Path $stagedModels -Force | Out-Null
New-Item -ItemType Directory -Path $stagedActors -Force | Out-Null

foreach ($name in $modelNames) {
  $source = Join-Path $modelsRoot $name
  if (-not (Test-Path -LiteralPath $source)) {
    throw "Runtime model listed in manifest.ts is missing: $source"
  }
  Copy-Item -LiteralPath $source -Destination (Join-Path $stagedModels $name)
}

$pngFiles = Get-ChildItem -LiteralPath $actorsRoot -Recurse -File -Filter "*.png"
foreach ($png in $pngFiles) {
  $relative = $png.FullName.Substring($actorsRoot.Length).TrimStart("\", "/")
  $destination = Join-Path $stagedActors $relative
  $destinationDir = Split-Path $destination -Parent
  if (-not (Test-Path -LiteralPath $destinationDir)) {
    New-Item -ItemType Directory -Path $destinationDir -Force | Out-Null
  }
  Copy-Item -LiteralPath $png.FullName -Destination $destination
}

Copy-Item -LiteralPath $assetLicense -Destination (Join-Path $stagingRoot "ASSETS-LICENSE.md")

$checksumPath = Join-Path $stagingRoot "SHA256SUMS.txt"
$checksumLines = New-Object System.Collections.Generic.List[string]
$filesForHash = Get-ChildItem -LiteralPath $stagingRoot -Recurse -File |
  Where-Object { $_.FullName -ne $checksumPath } |
  Sort-Object FullName

foreach ($file in $filesForHash) {
  $relative = $file.FullName.Substring($stagingRoot.Length).TrimStart("\", "/").Replace("\", "/")
  $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  $checksumLines.Add("$hash  $relative")
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($checksumPath, $checksumLines, $utf8NoBom)

Compress-Archive -Path (Join-Path $stagingRoot "*") -DestinationPath $zipPath -CompressionLevel Optimal

$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$zipSize = (Get-Item -LiteralPath $zipPath).Length

[pscustomobject]@{
  ZipPath = $zipPath
  Bytes = $zipSize
  Sha256 = $zipHash
  ModelCount = $modelNames.Count
  PngCount = $pngFiles.Count
} | Format-List
