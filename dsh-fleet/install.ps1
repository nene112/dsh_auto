#Requires -Version 5.1
<#
.SYNOPSIS
  Install this kit into a DSH profile and point it at the fixed fleet relay.

.DESCRIPTION
  Copies the plugin to $DSH_HOME\plugins\dsh-fleet, writes the per-machine
  $DSH_HOME\fleet.json (relay URL, token, automatic node name), installs the
  package into the profile and selects the bundle. Re-running is safe.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -DshBin 'D:\deepseek-harness\node_modules\@deepseek-ai\dsh\lib\bin.js'
#>
[CmdletBinding()]
param(
  [string]$Profile = 'web',
  [string]$HubUrl = '',
  [string]$Token = '',
  [string]$Name = '',
  [string]$DshBin = $env:DSH_BIN,
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'

# --- the fixed relay; every machine uses this same address ---
$DefaultHub = 'https://39-107-32-117.sslip.io'
$DefaultToken = $env:DSH_FLEET_TOKEN

if (-not $HubUrl) { $HubUrl = $DefaultHub }
if (-not $Token) { $Token = $DefaultToken }
$HubUrl = $HubUrl.TrimEnd('/')

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$profileDir = Join-Path (Join-Path $dshHome 'profiles') $Profile
$target = Join-Path (Join-Path $dshHome 'plugins') 'dsh-fleet'
$fleetFile = Join-Path $dshHome 'fleet.json'
if (-not $Token -and (Test-Path $fleetFile)) {
    try {
        $existingToken = (Get-Content $fleetFile -Raw | ConvertFrom-Json).token
        if ($existingToken) { $Token = [string]$existingToken }
    } catch { }
}

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "OK  $Message" -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host "WARN $Message" -ForegroundColor Yellow }

# JSON files must be BOM-free: DSH parses them with JSON.parse, which rejects a
# UTF-8 BOM. Windows PowerShell's Set-Content -Encoding UTF8 writes one.
function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $utf8)
}

if (-not (Test-Path -LiteralPath $profileDir)) {
  throw "DSH profile '$Profile' not found at $profileDir. Start DSH once on this machine, or pass -Profile."
}

# --- 1. put the plugin somewhere stable (the profile links this path) ---
Write-Step "Copying the plugin to $target"
New-Item -ItemType Directory -Force -Path $target | Out-Null
# Keep the installed copy self-sufficient: whoever grabs this folder later can
# install it on another machine without hunting for the original kit.
foreach ($item in @('index.js', 'client.js', 'provision.js', 'package.json', 'cordis.patch.yml', 'README.md', 'LICENSE', 'install.ps1', 'doctor.ps1', 'install.sh', 'doctor.sh', 'fleet-hub.mjs')) {
  $source = Join-Path $here $item
  if (-not (Test-Path -LiteralPath $source)) { continue }
  if ($source -eq (Join-Path $target $item)) { continue }
  Copy-Item -LiteralPath $source -Destination $target -Force
}
foreach ($dir in @('locale')) {
  $source = Join-Path $here $dir
  if (Test-Path -LiteralPath $source) {
    Copy-Item -LiteralPath $source -Destination $target -Recurse -Force
  }
}
$icon = Join-Path $here 'icon.svg'
if (Test-Path -LiteralPath $icon) { Copy-Item -LiteralPath $icon -Destination $target -Force }
Write-Ok "plugin files in $target"

# --- 2. per-machine settings: relay address, shared token, automatic name ---
# Repair a BOM left by older Windows PowerShell installers before reading.
foreach ($jsonFile in @($fleetFile, (Join-Path (Join-Path (Join-Path $dshHome 'profiles') $Profile) 'package.json'))) {
  if (Test-Path -LiteralPath $jsonFile) {
    $raw = [System.IO.File]::ReadAllText($jsonFile)
    if ($raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF) {
      Write-Utf8NoBom $jsonFile $raw.TrimStart([char]0xFEFF)
      Write-Ok "removed UTF-8 BOM from $jsonFile"
    }
  }
}
$current = $null
if (Test-Path -LiteralPath $fleetFile) {
  try { $current = Get-Content -LiteralPath $fleetFile -Raw | ConvertFrom-Json } catch { $current = $null }
}
$effectiveName = if ($Name) { $Name } elseif ($current -and $current.name) { [string]$current.name } else { '' }
$settings = [ordered]@{
  hubUrl  = $HubUrl
  hubUrls = @($HubUrl, 'http://100.105.75.71:8787')
  token   = $Token
  name    = $effectiveName
  serve   = $false
}
Write-Utf8NoBom $fleetFile ($settings | ConvertTo-Json)
Write-Ok "settings written to $fleetFile (name: $(if ($effectiveName) { $effectiveName } else { 'automatic: hostname-port' }))"

# --- 3. install the package and select the bundle ---
function Resolve-DshBin {
  param([string]$Given)
  if ($Given -and (Test-Path -LiteralPath $Given)) { return $Given }
  $candidates = New-Object System.Collections.Generic.List[string]
  $candidates.Add((Join-Path (Split-Path -Parent $here) 'node_modules\@deepseek-ai\dsh\lib\bin.js'))
  $candidates.Add((Join-Path $PWD 'node_modules\@deepseek-ai\dsh\lib\bin.js'))
  foreach ($base in @($PWD, (Split-Path -Parent $PWD))) {
    if ($base) { $candidates.Add((Join-Path $base 'node_modules\@deepseek-ai\dsh\lib\bin.js')) }
  }
  # Common portable-deploy locations for this fleet.
  foreach ($base in @((Join-Path $HOME 'deepseek-harness'), 'D:\deepseek-harness', 'C:\deepseek-harness')) {
    $candidates.Add((Join-Path $base 'node_modules\@deepseek-ai\dsh\lib\bin.js'))
  }
  $globalRoot = $null
  try { $globalRoot = (& npm root -g 2>$null | Select-Object -Last 1) } catch { }
  if ($globalRoot) { $candidates.Add((Join-Path $globalRoot '@deepseek-ai\dsh\lib\bin.js')) }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
  }
  return $null
}

$bin = Resolve-DshBin $DshBin
$dshCommand = Get-Command dsh -ErrorAction SilentlyContinue

# The package link and the bundle selection are what the profile actually reads;
# pnpm is only a convenience. Install them directly so this works even where pnpm
# is missing or the launcher cannot be found.
function Connect-ProfilePackage {
  $scope = Join-Path $profileDir 'node_modules\@local'
  New-Item -ItemType Directory -Force -Path $scope | Out-Null
  $linkPath = Join-Path $scope 'dsh-fleet'
  if (-not (Test-Path -LiteralPath $linkPath)) {
    New-Item -ItemType Junction -Path $linkPath -Target $target | Out-Null
    Write-Ok "linked @local/dsh-fleet into profile '$Profile'"
  } else {
    Write-Ok "profile link already present"
  }
}

if ($SkipInstall) {
  Write-Warn "skipping package installation (-SkipInstall)"
  Connect-ProfilePackage
} elseif ($bin) {
  Write-Step "Installing the package into profile '$Profile'"
  & node $bin plugin --profile $Profile add $target
  if ($LASTEXITCODE -ne 0) {
    Write-Warn "plugin add exited $LASTEXITCODE; linking the package directly instead"
    Connect-ProfilePackage
  } else {
    Write-Ok "package installed"
  }
} elseif ($dshCommand) {
  Write-Step "Installing the package into profile '$Profile' via dsh"
  & dsh plugin --profile $Profile add $target
  if ($LASTEXITCODE -ne 0) {
    Write-Warn "plugin add exited $LASTEXITCODE; linking the package directly instead"
    Connect-ProfilePackage
  }
} else {
  Write-Warn "DSH launcher not found; linking the package directly (a DSH restart is still required)"
  Connect-ProfilePackage
}

# Select the bundle even when the package installer only added the dependency.
$profileManifest = Join-Path $profileDir 'package.json'
if (Test-Path -LiteralPath $profileManifest) {
  try {
    $manifest = Get-Content -LiteralPath $profileManifest -Raw | ConvertFrom-Json
    if (-not $manifest.dsh) { $manifest | Add-Member -MemberType NoteProperty -Name dsh -Value ([pscustomobject]@{}) }
    if (-not $manifest.dsh.profile) { $manifest.dsh | Add-Member -MemberType NoteProperty -Name profile -Value ([pscustomobject]@{}) }
    $bundles = @()
    if ($manifest.dsh.profile.bundles) { $bundles = @($manifest.dsh.profile.bundles) }
    $changed = $false
    if ($bundles -notcontains '@local/dsh-fleet') {
      $bundles += '@local/dsh-fleet'
      $manifest.dsh.profile | Add-Member -MemberType NoteProperty -Name bundles -Value $bundles -Force
      $changed = $true
    }
    if (-not $manifest.dependencies) {
      $manifest | Add-Member -MemberType NoteProperty -Name dependencies -Value ([pscustomobject]@{}) -Force
    }
    $expected = "link:$($target -replace '\\', '/')"
    if (-not $manifest.dependencies.'@local/dsh-fleet') {
      $manifest.dependencies | Add-Member -MemberType NoteProperty -Name '@local/dsh-fleet' -Value $expected -Force
      $changed = $true
    }
    if ($changed) {
      Write-Utf8NoBom $profileManifest ($manifest | ConvertTo-Json -Depth 20)
      Write-Ok "bundle selected in $profileManifest"
    } else {
      Write-Ok "bundle already selected"
    }
  } catch {
    Write-Warn "could not update $profileManifest automatically: $($_.Exception.Message)"
  }
}

# --- 4. quick reachability check (does not fail the install) ---
Write-Step "Checking the relay"
try {
  $health = Invoke-RestMethod -Uri "$HubUrl/fleet/health" -TimeoutSec 10
  if ($health.ok) { Write-Ok "relay reachable: $HubUrl ($($health.instances) instance(s) connected)" }
  else { Write-Warn "relay answered unexpectedly: $($health | ConvertTo-Json -Compress)" }
} catch {
  Write-Warn "relay not reachable from this machine yet: $($_.Exception.Message)"
  Write-Warn "Make sure the relay host runs fleet-hub.mjs and exposes it publicly (Tailscale Funnel or TLS proxy)."
}

Write-Host ""
Write-Host "Restart DSH on this machine, then ask the agent: 'list the DSH hosts in the fleet'." -ForegroundColor Yellow
Write-Host "Node name is automatic (hostname-port); override with -Name." -ForegroundColor DarkGray
