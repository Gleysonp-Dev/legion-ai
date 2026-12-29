# Legion one-line installer for Windows (PowerShell):
#   irm https://raw.githubusercontent.com/Gleysonp-Dev/legion-ai/main/install.ps1 | iex
# Installs the pinned release tag below (override with $env:LEGION_REF = 'main' for the bleeding edge).
$ErrorActionPreference = 'Stop'
$RepoUrl = if ($env:LEGION_REPO) { $env:LEGION_REPO } else { 'https://github.com/Gleysonp-Dev/legion-ai.git' }
$Dest    = if ($env:LEGION_DIR)  { $env:LEGION_DIR }  else { Join-Path $HOME '.legion\repo' }
$Ref     = if ($env:LEGION_REF)  { $env:LEGION_REF }  else { 'v2.4.1' }

if (-not (Get-Command git  -ErrorAction SilentlyContinue)) { Write-Host 'Legion needs git: https://git-scm.com/download/win'; exit 1 }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host 'Legion needs Node.js 18+: https://nodejs.org'; exit 1 }

if (Test-Path (Join-Path $Dest '.git')) {
  Write-Host "Updating Legion in $Dest to $Ref"
  git -C $Dest fetch --depth 1 --quiet origin tag $Ref
  if ($LASTEXITCODE -ne 0) { git -C $Dest fetch --depth 1 --quiet origin $Ref }
  git -C $Dest checkout --quiet FETCH_HEAD
} else {
  Write-Host "Downloading Legion $Ref to $Dest"
  New-Item -ItemType Directory -Force -Path (Split-Path $Dest) | Out-Null
  git -c advice.detachedHead=false clone --depth 1 --branch $Ref --quiet $RepoUrl $Dest
}
node (Join-Path $Dest 'install.js') @args
