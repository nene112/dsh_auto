#Requires -Version 5.1
<#
.SYNOPSIS
  Diagnose and repair a DSH Fleet install on this machine.

.DESCRIPTION
  Checks the profile, the plugin link, both JSON files (including a stray UTF-8
  BOM), the bundle selection, and relay reachability. Fixes what it can and
  prints what still needs a DSH restart or a network change.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\doctor.ps1 -CheckOnly
#>
[CmdletBinding()]
param(
  [string]$Profile = 'web',
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$profileDir = Join-Path (Join-Path $dshHome 'profiles') $Profile
$profileManifest = Join-Path $profileDir 'package.json'
$target = Join-Path (Join-Path $dshHome 'plugins') 'dsh-fleet'
$fleetFile = Join-Path $dshHome 'fleet.json'
$linkPath = Join-Path (Join-Path $profileDir 'node_modules\@local') 'dsh-fleet'
$DefaultHub = 'https://39-107-32-117.sslip.io'
$TailnetHub = 'http://100.105.75.71:8787'
$DefaultToken = $env:DSH_FLEET_TOKEN

$script:problems = 0
function Good([string]$m) { Write-Host "OK    $m" -ForegroundColor Green }
function Fixed([string]$m) { Write-Host "FIXED $m" -ForegroundColor Cyan }
function Bad([string]$m)   { Write-Host "FAIL  $m" -ForegroundColor Red; $script:problems += 1 }

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $utf8)
}

function Repair-Bom([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  $raw = [System.IO.File]::ReadAllText($Path)
  if ($raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF) {
    if ($CheckOnly) { Bad "$Path has a UTF-8 BOM (would remove)"; return $false }
    Write-Utf8NoBom $Path $raw.TrimStart([char]0xFEFF)
    Fixed "removed UTF-8 BOM from $Path"
    return $true
  }
  return $false
}

Write-Host "DSH Fleet doctor" -ForegroundColor Cyan
if (-not (Test-Path -LiteralPath $profileDir)) {
  Bad "profile '$Profile' not found at $profileDir (start DSH once on this machine)"
  exit 1
}
Good "profile: $profileDir"

# --- plugin files ---
foreach ($file in @('index.js', 'client.js', 'package.json', 'cordis.patch.yml')) {
  if (Test-Path -LiteralPath (Join-Path $target $file)) { Good "plugin file: $file" }
  else { Bad "missing $target\$file (re-run install.ps1)" }
}
if (Test-Path -LiteralPath (Join-Path $target 'index.js')) {
  $probe = & node --check (Join-Path $target 'index.js') 2>&1
  if ($LASTEXITCODE -eq 0) { Good 'index.js parses' } else { Bad "index.js does not parse: $probe" }
}

# --- fleet.json ---
Repair-Bom $fleetFile | Out-Null
if (-not (Test-Path -LiteralPath $fleetFile)) {
  if ($CheckOnly) { Bad "missing $fleetFile (would create defaults)" }
  else {
    $json = [ordered]@{ hubUrl = $DefaultHub; hubUrls = @($DefaultHub, $TailnetHub); token = $DefaultToken; name = ''; serve = $false } | ConvertTo-Json
    Write-Utf8NoBom $fleetFile $json
    Fixed "created $fleetFile with default relay"
  }
}
$fleet = $null
if (Test-Path -LiteralPath $fleetFile) {
  try { $fleet = Get-Content -LiteralPath $fleetFile -Raw | ConvertFrom-Json; Good 'fleet.json is valid JSON' }
  catch { Bad "fleet.json is not valid JSON: $($_.Exception.Message)" }
}
$urls = @()
if ($fleet) {
  if ($fleet.hubUrls) { $urls = @($fleet.hubUrls) }
  if (-not $urls -and $fleet.hubUrl) { $urls = @($fleet.hubUrl) }
  if (-not $urls) { Bad 'fleet.json has no hubUrl/hubUrls (re-run install.ps1)' }
  if (-not $fleet.token) { Bad 'fleet.json has no token (re-run install.ps1)' }
  if ($urls -and $fleet.token) { Good "relay targets: $($urls -join ', ')" }
}

# --- profile manifest, link and bundle ---
Repair-Bom $profileManifest | Out-Null
$manifest = $null
try { $manifest = Get-Content -LiteralPath $profileManifest -Raw | ConvertFrom-Json; Good 'profile package.json is valid JSON' }
catch { Bad "profile package.json is not valid JSON: $($_.Exception.Message)" }

if ($manifest) {
  $bundles = @()
  if ($manifest.dsh -and $manifest.dsh.profile -and $manifest.dsh.profile.bundles) { $bundles = @($manifest.dsh.profile.bundles) }
  if ($bundles -contains '@local/dsh-fleet') { Good 'bundle is selected' }
  elseif ($CheckOnly) { Bad 'bundle @local/dsh-fleet is not selected (would add)' }
  else {
    $manifest.dsh.profile | Add-Member -MemberType NoteProperty -Name bundles -Value (@($bundles) + '@local/dsh-fleet') -Force
    Write-Utf8NoBom $profileManifest ($manifest | ConvertTo-Json -Depth 20)
    Fixed 'selected bundle @local/dsh-fleet'
  }
}

if (Test-Path -LiteralPath $linkPath) { Good "profile link: $linkPath" }
elseif ($CheckOnly) { Bad "missing profile link $linkPath (would create)" }
else {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $linkPath) | Out-Null
  New-Item -ItemType Junction -Path $linkPath -Target $target | Out-Null
  Fixed "created profile link to $target"
}

# --- relay reachability (Node, because Windows curl/schannel may fail on its own) ---
if ($urls.Count -gt 0) {
  Write-Host ""
  Write-Host "Relay reachability:" -ForegroundColor Cyan
  $probeFile = Join-Path $env:TEMP 'dsh-fleet-probe.mjs'
  $probe = @'
const urls = process.argv.slice(2)
for (const u of urls) {
  const started = Date.now()
  try {
    const r = await fetch(u + '/fleet/health', { signal: AbortSignal.timeout(8000) })
    const t = await r.text()
    console.log('OK   ' + u + ' ' + r.status + ' ' + t.trim() + ' (' + (Date.now() - started) + 'ms)')
  } catch (e) {
    console.log('FAIL ' + u + ' ' + e.message + ' (' + (Date.now() - started) + 'ms)')
  }
}
'@
  Write-Utf8NoBom $probeFile $probe
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $results = & node $probeFile @urls 2>&1 } finally { $ErrorActionPreference = $previous }
  foreach ($line in @($results)) { Write-Host "  $line" }
  if (-not (@($results) | Where-Object { "$_" -like 'OK*' })) {
    Bad 'no relay URL answered; the DSH client will keep retrying'
    Write-Host "  If this machine is on the tailnet, the second URL should work." -ForegroundColor DarkGray
    Write-Host "  Otherwise check the relay: systemctl status dsh-fleet caddy-fleet (on 39.107.32.117)." -ForegroundColor DarkGray
  }
}

Write-Host ""
if ($script:problems -eq 0) {
  Write-Host "All checks passed." -ForegroundColor Green
} else {
  Write-Host "$($script:problems) problem(s) remain; see FAIL lines above." -ForegroundColor Yellow
}
Write-Host "After installing or repairing, restart DSH so the plugin reloads." -ForegroundColor DarkGray
Write-Host "Inside DSH, fleet_relay reports the live connection and fleet_reconnect re-reads fleet.json." -ForegroundColor DarkGray
