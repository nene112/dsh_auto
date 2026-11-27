#Requires -Version 5.1
<#
.SYNOPSIS
  Detect environment, install npm deps if needed, apply LAN patches, start DeepSeek Harness.

.DESCRIPTION
  Cross-machine bootstrap for this repo:
  - Checks Node.js / npm and downloads a private compatible Node runtime when needed
  - Prefers China-accessible Node/npm mirrors and falls back to official sources
  - Runs npm ci / npm install when node_modules is missing
  - Re-applies local UI patches after install
  - Exposes the UI over Tailscale by default when tailscale is installed
    (tailnet-only HTTPS through `tailscale serve`; the process itself stays on
    127.0.0.1, so no inbound firewall rule is needed)
  - Verifies the tailnet URL after start so a broken remote entry is reported,
    not silently printed as if it worked
  - Prints local + Tailscale URLs with the process token

  Tailscale exposure is ON by default because a launcher that only listens on
  loopback looks "broken" from every other machine. Pass -NoTailscale to keep
  the UI local to this machine, or -Background so the server keeps running
  after this console is closed.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start.ps1 -CheckOnly

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start.ps1 -NoTailscale

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start.ps1 -Background

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start.ps1 -Tailscale
#>
[CmdletBinding()]
param(
  [int]$Port = $(if ($env:DSH_PORT) { [int]$env:DSH_PORT } else { 3080 }),
  [int]$TsHttpsPort = $(if ($env:DSH_TS_HTTPS_PORT) { [int]$env:DSH_TS_HTTPS_PORT } else { 8443 }),
  [ValidateSet("auto", "china", "official")]
  [string]$Mirror = $(if ($env:DSH_MIRROR) { $env:DSH_MIRROR } else { "auto" }),
  [string]$NodePrefix = $(if ($env:DSH_NODE_PREFIX) { $env:DSH_NODE_PREFIX } else { "" }),
  [switch]$CheckOnly,
  [switch]$ForceNode,
  [switch]$Tailscale,
  # Kept for compatibility and to make the intent explicit in scripts; the
  # Tailscale entry is enabled by default now.
  [switch]$NoTailscale,
  # Leave the server running after this console closes (start.ps1 returns).
  [switch]$Background,
  # Keep the server alive: a detached watchdog restarts it when it exits
  # (crash, OOM kill, task-manager kill) and re-verifies the tailnet entry.
  [switch]$Supervise,
  # Register / remove the logon autostart (supervised) scheduled task.
  [switch]$InstallTask,
  [switch]$UninstallTask,
  # Internal: the detached watchdog body. Not meant to be typed by hand.
  [switch]$SuperviseLoop
)

if ($Tailscale -and $NoTailscale) {
  throw "Pass either -Tailscale (default) or -NoTailscale, not both."
}
$UseTailscale = -not $NoTailscale
$RunInBackground = [bool]$Background


Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not $NodePrefix) { $NodePrefix = Join-Path $PSScriptRoot ".runtime\node" }

# Official dsh: Node ^22.19.0 || >=24
$MinNodeMajor = 22
$MinNodeMinorIf22 = 19
$NodeMajorTarget = 24
$ChinaNodeMirror = "https://npmmirror.com/mirrors/node"
$OfficialNodeMirror = "https://nodejs.org/dist"
$ChinaNpmRegistry = "https://registry.npmmirror.com"
$OfficialNpmRegistry = "https://registry.npmjs.org"

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "OK  $Message" -ForegroundColor Green }
function Write-WarnLine([string]$Message) { Write-Host "WARN $Message" -ForegroundColor Yellow }

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($Path, $Content, $utf8)
}

function Test-Command([string]$Name) {
  return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Get-OSArchitectureName {
  # Windows PowerShell 5.1 + StrictMode can throw PropertyNotFoundException on
  # RuntimeInformation.OSArchitecture even when the process is 64-bit. Prefer
  # the property, then the process environment, which is always present.
  try {
    $value = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    if ($value) { return [string]$value }
  } catch { }
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  switch ($arch) {
    "AMD64" { return "X64" }
    "ARM64" { return "Arm64" }
    default { if ($arch) { return [string]$arch } }
  }
  return "X64"
}

function Test-HttpUrl([string]$Url, [int]$TimeoutSeconds = 8) {
  try {
    $request = [System.Net.HttpWebRequest]::Create($Url)
    $request.Method = "HEAD"
    $request.Timeout = $TimeoutSeconds * 1000
    $request.AllowAutoRedirect = $true
    $response = $request.GetResponse()
    try { return [int]$response.StatusCode -ge 200 -and [int]$response.StatusCode -lt 400 }
    finally { $response.Dispose() }
  } catch {
    return $false
  }
}

function Get-MirrorCandidates([string]$ChinaUrl, [string]$OfficialUrl) {
  switch ($Mirror) {
    "china" { return @($ChinaUrl, $OfficialUrl) }
    "official" { return @($OfficialUrl) }
    default { return @($ChinaUrl, $OfficialUrl) }
  }
}

function Invoke-DownloadWithFallback([string[]]$Urls, [string]$Destination) {
  foreach ($url in $Urls) {
    try {
      Write-Host "    download: $url" -ForegroundColor DarkGray
      Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $Destination -TimeoutSec 60
      return $url
    } catch {
      Write-WarnLine "download failed from $url"
      Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
    }
  }
  throw "All download sources failed: $($Urls -join ', ')"
}

function Add-PrivateNodeToPath {
  $bin = $NodePrefix
  if (Test-Path (Join-Path $bin "node.exe")) {
    $env:Path = "$bin;$env:Path"
  }
}

function Clear-OwnedNodePrefix {
  $full = [System.IO.Path]::GetFullPath($NodePrefix)
  $root = [System.IO.Path]::GetPathRoot($full)
  if ($full.TrimEnd('\') -eq $root.TrimEnd('\')) { throw "Refusing to use a drive root as NodePrefix: $full" }
  if (-not (Test-Path -LiteralPath $full)) { return }
  $marker = Join-Path $full ".dsh-auto-node-runtime"
  if (-not (Test-Path -LiteralPath $marker)) {
    throw "Refusing to replace non-owned directory $full. Choose an empty -NodePrefix or remove it yourself."
  }
  Remove-Item -LiteralPath $full -Recurse -Force
}

function Invoke-Native([string]$File, [string[]]$Arguments) {
  # Run a native tool without letting its stderr abort the script. npm 11 warns
  # about unknown .npmrc keys on every invocation, PowerShell 5.1 surfaces
  # native stderr as a NativeCommandError, and this script sets
  # ErrorActionPreference=Stop - so a mere warning killed the bootstrap right
  # after "Environment check" (exit 1). stdout streams through as it arrives,
  # stderr is dropped. Returns the exit code.
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $File @Arguments 2>&1 | ForEach-Object {
      if (-not ($_ -is [System.Management.Automation.ErrorRecord])) { Write-Host $_ }
    }
    return $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
}

function Invoke-NativeQuiet([string]$File, [string[]]$Arguments) {
  # Same guard, for a call whose output does not matter: returns the exit code.
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $null = & $File @Arguments 2>&1
    return $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
}

function Get-NativeOutput([string]$File, [string[]]$Arguments) {
  # Same guard, for a call whose stdout is a value: returns its stdout lines.
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    return @(& $File @Arguments 2>&1 | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] })
  } finally {
    $ErrorActionPreference = $previous
  }
}

function Get-NativeLine([string]$File, [string[]]$Arguments) {
  return (Get-NativeOutput $File $Arguments | Select-Object -Last 1)
}

function Get-NodeVersionParts {
  $raw = (Get-NativeLine "node" @("-v")).Trim().TrimStart("v")
  $parts = $raw.Split(".")
  return [pscustomobject]@{
    Raw = $raw
    Major = [int]$parts[0]
    Minor = [int]$parts[1]
  }
}

function Test-NodeVersion {
  if (-not (Test-Command node)) { return $false }
  $v = Get-NodeVersionParts
  $ok = ($v.Major -gt 22) -or ($v.Major -eq 22 -and $v.Minor -ge $MinNodeMinorIf22) -or ($v.Major -ge 24)
  # Also accept 23? Official says ^22.19 || >=24, so 23 is outside. Reject 23.
  if ($v.Major -eq 23) { $ok = $false }
  return $ok
}

function Install-PrivateNode {
  $arch = switch (Get-OSArchitectureName) {
    "X64" { "x64" }
    "Arm64" { "arm64" }
    default { throw "No supported Node.js Windows build for $(Get-OSArchitectureName)" }
  }
  $latestPath = "latest-v$NodeMajorTarget.x"
  $checksumName = "SHASUMS256.txt"
  $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-node-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
  try {
    $checksumPath = Join-Path $tempRoot $checksumName
    $bases = Get-MirrorCandidates "$ChinaNodeMirror/$latestPath" "$OfficialNodeMirror/$latestPath"
    $checksumUrls = @($bases | ForEach-Object { "$_/$checksumName" })
    $usedChecksumUrl = Invoke-DownloadWithFallback $checksumUrls $checksumPath
    $line = Get-Content -LiteralPath $checksumPath | Where-Object { $_ -match "node-v[0-9.]+-win-$arch\.zip$" } | Select-Object -First 1
    if (-not $line) { throw "Could not find a win-$arch archive in $usedChecksumUrl" }
    $parts = $line -split '\s+', 2
    $expectedHash = $parts[0].Trim()
    $archiveName = $parts[1].Trim()
    $archivePath = Join-Path $tempRoot $archiveName
    $baseUsed = $usedChecksumUrl.Substring(0, $usedChecksumUrl.LastIndexOf('/'))
    $archiveUrls = @("$baseUsed/$archiveName")
    foreach ($base in $bases) {
      $candidate = "$base/$archiveName"
      if ($archiveUrls -notcontains $candidate) { $archiveUrls += $candidate }
    }
    $null = Invoke-DownloadWithFallback $archiveUrls $archivePath
    $actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash
    if ($actualHash -ne $expectedHash) { throw "Checksum mismatch for $archiveName" }
    $extractPath = Join-Path $tempRoot "extract"
    Expand-Archive -LiteralPath $archivePath -DestinationPath $extractPath -Force
    $sourceDir = Get-ChildItem -LiteralPath $extractPath -Directory | Select-Object -First 1
    if (-not $sourceDir) { throw "Downloaded Node.js archive has no top-level directory" }
    Clear-OwnedNodePrefix
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $NodePrefix) | Out-Null
    Move-Item -LiteralPath $sourceDir.FullName -Destination $NodePrefix
    New-Item -ItemType File -Force -Path (Join-Path $NodePrefix ".dsh-auto-node-runtime") | Out-Null
  } finally {
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
  Add-PrivateNodeToPath
  if (-not (Test-NodeVersion)) { throw "Private Node.js install in $NodePrefix is unusable" }
  Write-Ok "Node.js $((Get-NativeLine 'node' @('-v'))) installed in $NodePrefix"
}

function Ensure-Node {
  Add-PrivateNodeToPath
  if ((Test-NodeVersion) -and -not $ForceNode) {
    Write-Ok "Node.js $((Get-NativeLine 'node' @('-v')))"
    return
  }
  if ($ForceNode -and (Test-NodeVersion)) { Write-WarnLine "private Node.js reinstall requested" }
  elseif (Test-Command node) { Write-WarnLine "Node.js $((Get-NativeLine 'node' @('-v'))) is outside ^22.19.0 or >=24.0.0" }
  else { Write-WarnLine "Node.js not found" }
  if ($CheckOnly) {
    Write-WarnLine "would install a private Node.js v$NodeMajorTarget runtime in $NodePrefix"
    return
  }
  Write-Step "Installing a private Node.js v$NodeMajorTarget runtime"
  Install-PrivateNode
}

function Configure-NpmRegistry {
  $candidates = Get-MirrorCandidates $ChinaNpmRegistry $OfficialNpmRegistry
  $selected = $null
  foreach ($candidate in $candidates) {
    if (Test-HttpUrl $candidate) { $selected = $candidate; break }
  }
  if (-not $selected) {
    $selected = $candidates[0]
    Write-WarnLine "npm registries did not answer the probe; installation will still try $selected"
  }
  $env:npm_config_registry = $selected
  Write-Ok "npm registry $selected (current run only)"
}

function Ensure-NpmDeps {
  $dshJs = Join-Path $PSScriptRoot "node_modules\@deepseek-ai\dsh\lib\bin.js"
  $lock = Join-Path $PSScriptRoot "package-lock.json"
  $pkg = Join-Path $PSScriptRoot "package.json"
  if (-not (Test-Path $pkg)) { throw "Missing package.json in $PSScriptRoot" }

  $needInstall = -not (Test-Path $dshJs)
  if (-not $needInstall) {
    try {
      Push-Location $PSScriptRoot
      $lsExit = Invoke-NativeQuiet "npm" @("ls", "@deepseek-ai/dsh", "--depth=0")
      if ($lsExit -ne 0) { $needInstall = $true }
    } finally {
      Pop-Location
    }
  }

  if (-not $needInstall) {
    Write-Ok "Dependencies present (@deepseek-ai/dsh)"
    return $dshJs
  }

  Write-Step "Installing npm dependencies..."
  Push-Location $PSScriptRoot
  try {
    if (Test-Path $lock) {
      $ciExit = Invoke-Native "npm" @("ci", "--no-fund", "--no-audit")
      if ($ciExit -ne 0) {
        Write-WarnLine "npm ci failed; falling back to npm install"
        $null = Invoke-Native "npm" @("install", "--no-fund", "--no-audit")
      }
    } else {
      $null = Invoke-Native "npm" @("install", "--no-fund", "--no-audit")
    }
    if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)" }
  } finally {
    Pop-Location
  }

  if (-not (Test-Path $dshJs)) { throw "Install finished but missing $dshJs" }
  Write-Ok "Dependencies installed"
  return $dshJs
}

function Patch-File([string]$Path, [string]$Old, [string]$New, [string]$AlreadyMarker, [string]$Label) {
  # Returns $true when the file carries the patch afterwards, $false when it
  # could not be applied (missing file or a pattern that moved upstream).
  if (-not (Test-Path $Path)) { Write-WarnLine "$Label missing (skip)"; return $false }
  $s = [System.IO.File]::ReadAllText($Path)
  if ($s.Contains($AlreadyMarker)) { Write-Ok "$Label already patched"; return $true }
  if (-not $s.Contains($Old)) { Write-WarnLine "$Label pattern changed upstream (skip)"; return $false }
  Write-Utf8NoBom $Path ($s.Replace($Old, $New))
  Write-Ok "patched $Label"
  return $true
}

# Re-verified against @deepseek-ai/dsh 0.2.1-rc.3 (2026-10-24). Each patch
# tries the 0.2.x spelling first and falls back to the 0.1.x one, so a version
# bump degrades to a reported SKIP instead of a silent no-op.
function Apply-LanPatches {
  Write-Step "Applying LAN / Tailscale patches..."
  $root = Join-Path $PSScriptRoot "node_modules\@deepseek-ai"
  $report = New-Object System.Collections.Generic.List[string]

  # Settings documents (the settings screen's read/write actions) are gated on
  # loopback. 0.2.x renamed the argument to ctx.configForms.describe().
  $settingsGeneral = Join-Path $root "dsh-client-ui-settings-general\lib\client.js"
  $ok = Patch-File $settingsGeneral `
    'const documentController = ctx.remote.$host.isLoopback ? new SettingsDocumentStore(ctx, ctx.configForms.describe()) : void 0;' `
    'const documentController = new SettingsDocumentStore(ctx, ctx.configForms.describe()); // LAN/Tailscale: enable settings document actions' `
    "LAN/Tailscale: enable settings document" "settings-general (0.2.x form)"
  if (-not $ok) {
    $ok = Patch-File $settingsGeneral `
      'const documentController = ctx.remote.$host.isLoopback ? new SettingsDocumentStore(ctx, ctx.settingsScope.describe()) : void 0;' `
      'const documentController = new SettingsDocumentStore(ctx, ctx.settingsScope.describe()); // LAN/Tailscale: enable settings document actions' `
      "LAN/Tailscale: enable settings document" "settings-general (0.1.x form)"
  }
  $report.Add("settings-general: " + $(if ($ok) { "applied" } else { "SKIPPED - check upstream" }))

  # Host-backed settings (models / credentials) used to fall back to memory off
  # loopback. 0.2.x has no isLoopback gate left in this file, so the patch is
  # obsolete there and this only succeeds on 0.1.x.
  $settings = Join-Path $root "dsh-client-ui-settings\lib\client.js"
  $ok2 = Patch-File $settings `
    'const persistence = ctx.remote.$host.isLoopback ? "host" : "memory";' `
    'const persistence = "host"; // LAN/Tailscale: enable Host-backed settings (models/credentials)' `
    "LAN/Tailscale: enable Host-backed settings" "ui-settings (0.1.x form)"
  $report.Add("ui-settings: " + $(if ($ok2) { "applied" } else { "not needed on this version (upstream removed the loopback gate)" }))

  # A native file dialog cannot appear on the machine serving the page, so a
  # remote browser must get the in-page picker.
  $picker = Join-Path $root "dsh-host-directory-picker-auto\lib\index.js"
  $ok3 = Patch-File $picker `
    'if (facts.platform === "darwin" || facts.platform === "win32") return "native";' `
    'if (facts.platform === "darwin" || facts.platform === "win32") return "browse"; // Tailscale/LAN' `
    'return "browse"; // Tailscale/LAN' "directory-picker"
  $report.Add("directory-picker: " + $(if ($ok3) { "applied" } else { "SKIPPED - check upstream" }))

  # Blank "New Session" no-op: NOT applied. 0.2.x rewrote createInWorkspace -
  # `sessions` there is a list snapshot (no `.current`), and reusing a blank
  # member is deliberate upstream behaviour now. Re-deriving this needs a
  # runtime check of the New Session button while sitting in a blank session.
  $report.Add("workspace-new-session: NOT APPLIED (no equivalent in 0.2.x; verify the New Session button by hand)")

  foreach ($line in $report) { Write-Host ("     - " + $line) -ForegroundColor DarkGray }
}

function Get-TailscaleSelf {
  if (-not (Test-Command tailscale)) { return $null }
  try {
    $j = (Get-NativeOutput "tailscale" @("status", "--json") -join "`n") | ConvertFrom-Json
    if (-not $j.Self) { return $null }
    $dns = [string]$j.Self.DNSName
    if ($dns.EndsWith(".")) { $dns = $dns.TrimEnd(".") }
    $ip4 = @($j.Self.TailscaleIPs | Where-Object { $_ -notmatch ":" } | Select-Object -First 1)
    if (-not $dns -or -not $ip4) { return $null }
    return [pscustomobject]@{ DnsName = $dns; IPv4 = [string]$ip4[0] }
  } catch {
    return $null
  }
}

function Get-TailscaleServeConfig {
  # `tailscale serve status --json` is the only way to see which HTTPS port is
  # already spent. Never throws: an old/new/absent daemon degrades to $null and
  # the caller falls back to the plain port checks.
  try {
    $raw = ((Get-NativeOutput "tailscale" @("serve", "status", "--json")) -join "`n").Trim()
    if (-not $raw) { return $null }
    return ($raw | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Get-TailscaleServeMap($Config) {
  # listen port -> { Authority, Proxy target } for every Web (HTTPS) entry.
  $map = @{}
  if ($null -eq $Config) { return $map }
  $webProp = $Config.PSObject.Properties["Web"]
  if ($null -eq $webProp -or $null -eq $webProp.Value) { return $map }
  foreach ($entry in $webProp.Value.PSObject.Properties) {
    $name = [string]$entry.Name
    $colon = $name.LastIndexOf(":")
    if ($colon -lt 1) { continue }
    $listenPort = 0
    if (-not [int]::TryParse($name.Substring($colon + 1), [ref]$listenPort)) { continue }
    $target = $null
    $handlersProp = $entry.Value.PSObject.Properties["Handlers"]
    if ($null -ne $handlersProp -and $null -ne $handlersProp.Value) {
      $rootProp = $handlersProp.Value.PSObject.Properties["/"]
      if ($null -ne $rootProp -and $null -ne $rootProp.Value) {
        $proxyProp = $rootProp.Value.PSObject.Properties["Proxy"]
        if ($null -ne $proxyProp) { $target = [string]$proxyProp.Value }
      }
    }
    $map[$listenPort] = [pscustomobject]@{ Authority = $name; Target = $target }
  }
  return $map
}

function Select-TsHttpsPort([int]$Preferred, [int]$DshPort, $ServeMap) {
  # A tailnet HTTPS port is a tailnet-wide singleton: binding one that already
  # serves another app silently steals its URL. So: reuse our own mapping, skip
  # anything else's, and only then take a free port.
  $want = "http://127.0.0.1:$DshPort"
  $candidates = New-Object System.Collections.Generic.List[int]
  foreach ($candidate in @($Preferred, 8443, 8444, 8445, 8446, 8447, 8448, 8449, 8450, 9443, 443)) {
    if ($candidate -ge 1 -and $candidate -le 65535 -and -not $candidates.Contains($candidate)) {
      $candidates.Add($candidate)
    }
  }
  foreach ($candidate in $candidates) {
    if ($ServeMap.ContainsKey($candidate)) {
      if ($ServeMap[$candidate].Target -eq $want) {
        return [pscustomobject]@{ Port = $candidate; Mode = "reuse" }
      }
      continue
    }
    if (@(Get-PortListenerPids $candidate).Count -eq 0) {
      return [pscustomobject]@{ Port = $candidate; Mode = "new" }
    }
  }
  throw "No free Tailscale HTTPS port for dsh port $DshPort (tried 8443-8450, 9443, 443). Pass -TsHttpsPort <port>."
}

function Get-TsAuthority([string]$DnsName, [int]$HttpsPort) {
  if ($HttpsPort -eq 443) { return $DnsName }
  return ("{0}:{1}" -f $DnsName, $HttpsPort)
}

function Ensure-DshTrustRow([string]$Authority) {
  # tailscale serve forwards the ORIGINAL Host header, so dsh's /api browser
  # fence answers 403 (a blank UI) unless this tailnet authority is trusted.
  # --trusted-host covers the process this script launches; the profile row
  # covers every other launch path (a fleet restart, a hand-run `dsh web`).
  $homeDir = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }
  $patchPath = Join-Path (Join-Path (Join-Path $homeDir "profiles") "web") "cordis.patch.yml"
  $dir = Split-Path -Parent $patchPath
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  if (-not (Test-Path -LiteralPath $patchPath)) {
    Write-Utf8NoBom $patchPath "# dsh profile patch layer, written by start.ps1`r`n[]`r`n"
  }
  $text = [System.IO.File]::ReadAllText($patchPath)
  if ($text -match ("(?m)^\s*-\s+" + [regex]::Escape($Authority) + "\s*$")) {
    Write-Ok "trust row already lists $Authority"
    return
  }
  $nl = "`r`n"
  $lines = New-Object System.Collections.Generic.List[string]
  foreach ($line in ($text -split "`r?`n")) { $lines.Add($line) }

  $rowIndex = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i].Trim() -eq "- id: connection") { $rowIndex = $i; break }
  }
  if ($rowIndex -ge 0) {
    $trustedIndex = -1
    $indent = "      "
    $limit = [Math]::Min($lines.Count, $rowIndex + 20)
    for ($j = $rowIndex + 1; $j -lt $limit; $j++) {
      if ($lines[$j] -match '^(\s*)trustedHosts\s*:') {
        $trustedIndex = $j
        $indent = $Matches[1] + "  "
        break
      }
    }
    if ($trustedIndex -ge 0) {
      $lines.Insert($trustedIndex + 1, "$indent- $Authority")
      Write-Utf8NoBom $patchPath (($lines -join $nl).TrimEnd() + $nl)
      Write-Ok "added $Authority to the connection trust row"
      return
    }
  }

  # No connection row yet: drop the empty [] placeholder and append one.
  $kept = New-Object System.Collections.Generic.List[string]
  foreach ($line in $lines) {
    if ($line.Trim() -eq "[]") { continue }
    $kept.Add($line)
  }
  foreach ($line in @(
      "",
      "# Tailscale entry (added by start.ps1): tailscale serve forwards the",
      "# original tailnet Host header, so dsh's /api browser-trust fence rejects",
      "# every request with 403 unless that authority is declared here.",
      "- id: connection",
      "  config:",
      "    trustedHosts:",
      "      - $Authority"
    )) {
    $kept.Add($line)
  }
  Write-Utf8NoBom $patchPath (($kept -join $nl).TrimEnd() + $nl)
  Write-Ok "wrote the connection trust row for $Authority"
}

function Assert-NativeDeps {
  # npm 11 gates dependency install scripts behind approval ("allow-scripts").
  # node-pty and koffi are native, so a tree installed without those scripts
  # looks fine and then fails later inside the UI. Probe it and repair it here.
  $probe = Invoke-NativeQuiet "node" @("-e", "require('node-pty');require('koffi')")
  if ($probe -eq 0) { Write-Ok "native modules load (node-pty, koffi)"; return }
  Write-WarnLine "native modules do not load; approving install scripts and rebuilding"
  $null = Invoke-NativeQuiet "npm" @("approve-scripts", "--all")
  $rebuild = Invoke-NativeQuiet "npm" @("rebuild")
  if ($rebuild -ne 0) { Write-WarnLine "npm rebuild exited $rebuild" }
  $again = Invoke-NativeQuiet "node" @("-e", "require('node-pty');require('koffi')")
  if ($again -eq 0) { Write-Ok "native modules rebuilt" }
  else { Write-WarnLine "native modules still fail to load; terminal features may be unavailable" }
}

function Get-PortListenerPids([int]$ListenPort) {
  # netstat, not Get-NetTCPConnection: the latter often returns nothing unless
  # the shell is elevated, which looks like a free port and then EADDRINUSE.
  $found = New-Object System.Collections.Generic.List[int]
  $portRe = ":$([regex]::Escape([string]$ListenPort))$"
  $lines = @(& "$env:SystemRoot\System32\netstat.exe" -ano -p tcp)
  foreach ($line in $lines) {
    if ($line -is [System.Management.Automation.ErrorRecord]) { continue }
    $parts = ([string]$line).Trim() -split '\s+'
    if ($parts.Count -lt 5 -or $parts[0] -ne 'TCP') { continue }
    if ($parts[1] -notmatch $portRe) { continue }
    $procId = 0
    if (-not [int]::TryParse([string]$parts[$parts.Count - 1], [ref]$procId)) { continue }
    if ($procId -le 4 -or $procId -eq $PID) { continue }
    if (-not $found.Contains($procId)) { $found.Add($procId) }
  }
  return @($found)
}

function Get-InstanceRecordPath {
  return (Join-Path $PSScriptRoot "dsh-instance.txt")
}

function Read-RememberedPort {
  $path = Get-InstanceRecordPath
  if (-not (Test-Path -LiteralPath $path)) { return 0 }
  $text = [System.IO.File]::ReadAllText($path)
  if ($text -match '(?m)^port=(\d+)\s*$') {
    $parsed = [int]$Matches[1]
    if ($parsed -ge 1 -and $parsed -le 65535) { return $parsed }
  }
  return 0
}

function Get-LiveInstance {
  # The record file is what a second launch reads: if the pid in it still owns
  # the recorded port, that instance is the service - starting another copy on
  # the next port would only split the UI (and re-point the tailnet at a blank).
  $path = Get-InstanceRecordPath
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $text = [System.IO.File]::ReadAllText($path)
  if ($text -notmatch '(?m)^state=up\s*$') { return $null }
  if ($text -notmatch '(?m)^port=(\d+)\s*$') { return $null }
  $listenPort = [int]$Matches[1]
  if ($text -notmatch '(?m)^pid=(\d+)\s*$') { return $null }
  $instancePid = [int]$Matches[1]
  if ($listenPort -lt 1 -or $instancePid -le 4) { return $null }
  $proc = Get-Process -Id $instancePid -ErrorAction SilentlyContinue
  if ($null -eq $proc -or $proc.ProcessName -ne "node") { return $null }
  if (-not (@(Get-PortListenerPids $listenPort) -contains $instancePid)) { return $null }
  $url = ""
  if ($text -match '(?m)^url=(.+?)\s*$') { $url = $Matches[1] }
  $tailnetUrl = ""
  if ($text -match '(?m)^tailnet=(.+?)\s*$') { $tailnetUrl = $Matches[1] }
  return [pscustomobject]@{
    Port = $listenPort
    ProcessId = $instancePid
    Url = $url
    TailnetUrl = $tailnetUrl
  }
}

function Get-UrlShortcutPath { return (Join-Path $PSScriptRoot "dsh-url.txt") }

function Set-UrlShortcut([string]$TailnetUrl, [string]$LocalUrl) {
  # A plain file the user can open instead of reading console output: the token
  # changes on every real start, so a bookmarked URL goes stale. This file is
  # rewritten each run and always holds the URL that works right now.
  $lines = @(
    "Open this from another machine (same tailnet):",
    $(if ($TailnetUrl) { $TailnetUrl } else { "(Tailscale entry disabled; loopback only)" }),
    "",
    "Open this on this machine:",
    $LocalUrl,
    "",
    "updated=$([DateTimeOffset]::Now.ToString('o'))",
    "note=The token changes only when dsh restarts; an existing browser cookie keeps working for 30 days."
  )
  try { Write-Utf8NoBom (Get-UrlShortcutPath) (($lines -join "`r`n") + "`r`n") } catch { }
}

function Write-InstanceRecord([int]$ListenPort, [string]$State, [int]$ProcessId, [string]$Url, [string]$TailnetUrl = "") {
  $path = Get-InstanceRecordPath
  $lines = @(
    "state=$State",
    "port=$ListenPort",
    "pid=$ProcessId",
    "started=$([DateTimeOffset]::Now.ToString('o'))",
    "url=$Url"
  )
  if ($TailnetUrl) { $lines += "tailnet=$TailnetUrl" }
  Write-Utf8NoBom $path (($lines -join "`r`n") + "`r`n")
  return $path
}

function Find-FreePort([int]$StartPort) {
  # Never stops the process already listening. The next free port is this run.
  if ($StartPort -lt 1) { $StartPort = 1 }
  for ($offset = 0; $offset -lt 100; $offset++) {
    $candidate = $StartPort + $offset
    if ($candidate -gt 65535) { break }
    if (@(Get-PortListenerPids $candidate).Count -eq 0) { return $candidate }
  }
  throw "No free TCP port from $StartPort through $([Math]::Min(65535, $StartPort + 99))."
}

function Wait-DshReady($Proc, [string]$LogPath, [string]$ErrPath) {
  $readyUrl = $null
  $bindError = $null
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Seconds 1
    $errText = ""
    if (Test-Path -LiteralPath $ErrPath) { $errText = [string](Get-Content -LiteralPath $ErrPath -Raw -ErrorAction SilentlyContinue) }
    if ($errText -match 'EADDRINUSE') { $bindError = "bind failed"; break }
    if ($null -ne $Proc -and $Proc.HasExited) { break }
    $text = ""
    if (Test-Path -LiteralPath $LogPath) { $text = [string](Get-Content -LiteralPath $LogPath -Raw -ErrorAction SilentlyContinue) }
    if ($text -match 'dsh web: (\S+)') { $readyUrl = $Matches[1]; break }
  }
  return [pscustomobject]@{ ReadyUrl = $readyUrl; BindError = $bindError }
}

# --- supervision (Windows has no systemd Restart=always, so build one) ---

function Get-SupervisorRecordPath { return (Join-Path $PSScriptRoot "logs\dsh-supervisor.txt") }
function Get-SupervisorLogPath { return (Join-Path $PSScriptRoot "logs\dsh-supervisor.log") }
function Get-SupervisorArgsPath { return (Join-Path $PSScriptRoot "logs\dsh-supervise-args.txt") }

function Write-SupervisorArgs([string]$Value) {
  $dir = Join-Path $PSScriptRoot "logs"
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  Write-Utf8NoBom (Get-SupervisorArgsPath) ($Value.Trim() + "`r`n")
}

function Get-SupervisorArgs {
  # The watchdog must relaunch dsh with the SAME switches (-NoTailscale,
  # -Port, ...), otherwise a restart quietly changes behaviour.
  $path = Get-SupervisorArgsPath
  if (-not (Test-Path -LiteralPath $path)) { return @() }
  $raw = ([System.IO.File]::ReadAllText($path)).Trim()
  if (-not $raw) { return @() }
  return @($raw -split '\s+' | Where-Object { $_ })
}

function Write-SupervisorLine([string]$Message) {
  $dir = Join-Path $PSScriptRoot "logs"
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  [System.IO.File]::AppendAllText((Get-SupervisorLogPath), $line + "`r`n", (New-Object System.Text.UTF8Encoding $false))
}

function Get-LiveSupervisor {
  # One watchdog only: two of them would race to restart dsh on the same port.
  $path = Get-SupervisorRecordPath
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $text = [System.IO.File]::ReadAllText($path)
  if ($text -notmatch '(?m)^pid=(\d+)\s*$') { return $null }
  $supervisorPid = [int]$Matches[1]
  if ($supervisorPid -le 4) { return $null }
  $proc = Get-Process -Id $supervisorPid -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $null }
  if ($proc.ProcessName -notin @("powershell", "pwsh")) { return $null }
  return $supervisorPid
}

function Invoke-SupervisorLoop([int]$RestartDelay = 5, [int]$MaxDelay = 60) {
  $selfPath = $PSCommandPath
  $dir = Join-Path $PSScriptRoot "logs"
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

  # The logon task starts one of these at every logon; two watchdogs would race
  # to restart dsh, so a newcomer stands down when the recorded one is alive.
  $existing = Get-LiveSupervisor
  if ($null -ne $existing -and $existing -ne $PID) {
    Write-SupervisorLine "another supervisor is alive (pid $existing); this one (pid $PID) exits"
    return
  }

  Write-Utf8NoBom (Get-SupervisorRecordPath) ("pid=$PID`r`nstarted=$([DateTimeOffset]::Now.ToString('o'))`r`n")
  Write-SupervisorLine "supervisor up (pid $PID); restart delay ${RestartDelay}s, cap ${MaxDelay}s"

  $delay = $RestartDelay
  while ($true) {
    $live = Get-LiveInstance
    if ($null -ne $live) {
      Start-Sleep -Seconds $RestartDelay
      continue
    }

    $startedAt = Get-Date
    Write-SupervisorLine "dsh is not running; launching it"
    $childOut = Join-Path $dir "dsh-supervisor-child.out.log"
    $childErr = Join-Path $dir "dsh-supervisor-child.err.log"
    $child = $null
    $forward = Get-SupervisorArgs
    try {
      $childArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $selfPath) + $forward
      $child = Start-Process -FilePath "powershell.exe" `
        -ArgumentList $childArgs `
        -NoNewWindow -PassThru -RedirectStandardOutput $childOut -RedirectStandardError $childErr
      $child.WaitForExit()
      $code = $child.ExitCode
    } catch {
      Write-SupervisorLine "launch failed: $($_.Exception.Message)"
      $code = -1
    }

    $ranSeconds = [int]((Get-Date) - $startedAt).TotalSeconds
    Write-SupervisorLine "dsh launcher exited (code $code) after ${ranSeconds}s"
    if (-not (Test-Path -LiteralPath $childErr) -or (Get-Item $childErr).Length -eq 0) {
      # Nothing to report from stderr; the launcher already logged its own failure.
    } else {
      $tail = (Get-Content -LiteralPath $childErr -Tail 5 -ErrorAction SilentlyContinue) -join " | "
      if ($tail) { Write-SupervisorLine "stderr: $tail" }
    }

    # Crash loop guard: a launcher that dies in seconds waits progressively
    # longer instead of spinning on a permanent misconfiguration.
    if ($ranSeconds -lt 60) { $delay = [Math]::Min($delay * 2, $MaxDelay) }
    else { $delay = $RestartDelay }
    Write-SupervisorLine "next attempt in ${delay}s"
    Start-Sleep -Seconds $delay
  }
}

function Start-DetachedSupervisor {
  $selfPath = $PSCommandPath
  $proc = Start-Process -FilePath "powershell.exe" `
    -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $selfPath, "-SuperviseLoop") `
    -WindowStyle Hidden -PassThru
  return $proc
}

function Get-TaskName { return "dsh-harness" }

function Install-LogonTask {
  # Autostart at logon keeps the watchdog alive across reboots; the watchdog in
  # turn keeps dsh alive. Verified to work from a NON-elevated shell on this
  # build, so no Administrator prompt is needed.
  $selfPath = $PSCommandPath
  $ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $task = Get-TaskName
  $argLine = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -SuperviseLoop' -f $selfPath

  Write-Step "Registering logon task '$task' (starts the watchdog at every logon)"
  if (Get-Command Register-ScheduledTask -ErrorAction SilentlyContinue) {
    try {
      $action = New-ScheduledTaskAction -Execute $ps -Argument $argLine
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
      Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings `
        -Description "DeepSeek Harness watchdog ($selfPath)" -Force | Out-Null
      Write-Ok "task '$task' registered (Task Scheduler, runs as $env:USERNAME, no elevation needed)"
      return $true
    } catch {
      Write-WarnLine "Register-ScheduledTask failed: $($_.Exception.Message)"
    }
  }

  $tr = '"{0}" {1}' -f $ps, $argLine
  $create = Invoke-Native "schtasks.exe" @("/create", "/f", "/tn", $task, "/tr", $tr, "/sc", "onlogon", "/rl", "limited")
  if ($create -ne 0) {
    Write-WarnLine "schtasks exited $create"
    Write-WarnLine "register it by hand from an elevated prompt if you want reboot survival:"
    Write-WarnLine "  powershell -ExecutionPolicy Bypass -File `"$selfPath`" -InstallTask"
    return $false
  }
  Write-Ok "task '$task' registered via schtasks"
  return $true
}

function Uninstall-LogonTask {
  $task = Get-TaskName
  if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
    if ($null -eq (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)) {
      Write-Ok "task '$task' is not registered"
      return
    }
    Write-Step "Removing logon task '$task'"
    try {
      Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop
      Write-Ok "task removed (a running watchdog keeps going until you stop it or log off)"
      return
    } catch {
      Write-WarnLine "Unregister-ScheduledTask failed: $($_.Exception.Message)"
    }
  }
  $existing = Invoke-NativeQuiet "schtasks.exe" @("/query", "/tn", $task)
  if ($existing -ne 0) { Write-Ok "task '$task' is not registered"; return }
  Write-Step "Removing logon task '$task'"
  $delete = Invoke-Native "schtasks.exe" @("/delete", "/f", "/tn", $task)
  if ($delete -eq 0) { Write-Ok "task removed" }
  else { Write-WarnLine "schtasks /delete exited $delete" }
}

# --- main ---
Write-Step "Environment check"
Write-Ok "Windows $([System.Environment]::OSVersion.Version) / PowerShell $($PSVersionTable.PSVersion) / $(Get-OSArchitectureName)"
Ensure-Node
Configure-NpmRegistry
if ($CheckOnly) {
  if (Test-Command npm) { Write-Ok "npm $(Get-NativeLine 'npm' @('-v'))" } else { Write-WarnLine "npm unavailable until Node.js is installed" }
  if ($UseTailscale) {
    $tsProbe = if (Test-Command tailscale) { Get-TailscaleSelf } else { $null }
    if ($null -ne $tsProbe) { Write-Ok "Tailscale $($tsProbe.DnsName) ($($tsProbe.IPv4)) will be exposed during a normal run" }
    else { Write-WarnLine "Tailscale is enabled but not usable right now; a normal run falls back to loopback" }
  } else {
    Write-Ok "Tailscale disabled (-NoTailscale)"
  }
  Write-Step "Check-only run finished (nothing was installed, patched or started)"
  exit 0
}

# --- supervision ---
if ($SuperviseLoop) {
  # Body of the detached watchdog. Never returns; Ctrl+C or killing it ends it.
  Invoke-SupervisorLoop | Out-Null
  exit 0
}

if ($UninstallTask) {
  Uninstall-LogonTask
  exit 0
}

if ($InstallTask) {
  Assert-NativeDeps
  $installed = Install-LogonTask
  if (-not $installed) { exit 1 }
  $already = Get-LiveSupervisor
  if ($null -eq $already) {
    $sup = Start-DetachedSupervisor
    Write-Ok "watchdog started (pid $($sup.Id)); it restarts dsh whenever it exits"
  } else {
    Write-Ok "watchdog already running (pid $already)"
  }
  exit 0
}

if ($Supervise) {
  Assert-NativeDeps
  # Persist the switches so every watchdog relaunch behaves like this run.
  $forwardArgs = @()
  if ($PSBoundParameters.ContainsKey("Port") -or ($env:DSH_PORT -match "^\d+$")) { $forwardArgs += @("-Port", "$Port") }
  if ($PSBoundParameters.ContainsKey("TsHttpsPort")) { $forwardArgs += @("-TsHttpsPort", "$TsHttpsPort") }
  if ($PSBoundParameters.ContainsKey("Mirror") -and $Mirror -ne "auto") { $forwardArgs += @("-Mirror", $Mirror) }
  if ($NoTailscale) { $forwardArgs += "-NoTailscale" }
  if ($ForceNode) { $forwardArgs += "-ForceNode" }
  Write-SupervisorArgs ($forwardArgs -join " ")

  $already = Get-LiveSupervisor
  if ($null -ne $already) {
    Write-Ok "watchdog already running (pid $already); it keeps dsh alive"
  } else {
    $sup = Start-DetachedSupervisor
    Write-Ok "watchdog started (pid $($sup.Id)); restarting dsh now"
    # Give the launcher a moment so the address report below is meaningful.
    for ($i = 0; $i -lt 90; $i++) {
      Start-Sleep -Seconds 1
      if ($null -ne (Get-LiveInstance)) { break }
    }
  }
  Write-Host ("  log : " + (Get-SupervisorLogPath)) -ForegroundColor DarkGray
  Write-Host ("  stop: powershell -ExecutionPolicy Bypass -File .\start.ps1 -UninstallTask; Stop-Process -Id " + (Get-LiveSupervisor)) -ForegroundColor DarkGray
  Write-Host ""
}

# A second double-click must not spawn a second dsh (it would listen on the
# next port while the tailnet entry moved to it, leaving two half-used UIs).
# An explicit -Port N is a deliberate request for another listener, so it does
# not take the shortcut.
$explicitPort = $PSBoundParameters.ContainsKey("Port") -or ($env:DSH_PORT -match "^\d+$")
$live = Get-LiveInstance
if ($null -ne $live -and -not ($explicitPort -and $Port -ne $live.Port)) {
  Write-Ok "dsh is already running on 127.0.0.1:$($live.Port) (pid $($live.ProcessId)); not starting a second copy"
  $tokenFromRecord = if ($live.Url -match 'token=([^&\s]+)') { $Matches[1] } else { $null }
  $tailnetVisit = $live.TailnetUrl

  if ($UseTailscale) {
    $liveTs = Get-TailscaleSelf
    if ($null -ne $liveTs) {
      $liveMap = Get-TailscaleServeMap (Get-TailscaleServeConfig)
      $livePick = Select-TsHttpsPort $TsHttpsPort $live.Port $liveMap
      $liveServePort = $livePick.Port
      $liveAuthority = Get-TsAuthority $liveTs.DnsName $liveServePort
      $liveWant = "http://127.0.0.1:$($live.Port)"
      $liveMapped = $liveMap.ContainsKey($liveServePort) -and $liveMap[$liveServePort].Target -eq $liveWant
      if (-not $liveMapped) {
        Write-Step "Tailnet entry missing or stale; mapping HTTPS :$liveServePort -> $liveWant"
        $liveServeExit = Invoke-Native "tailscale" @("serve", "--bg", "--https=$liveServePort", "--yes", $liveWant)
        if ($liveServeExit -ne 0) { Write-WarnLine "tailscale serve exited $liveServeExit; the tailnet URL will NOT work" }
      }
      try { Ensure-DshTrustRow $liveTs.DnsName } catch { Write-WarnLine "trust row not written: $($_.Exception.Message)" }

      $liveCode = ([string](& curl.exe -s -o NUL -w "%{http_code}" --max-time 12 "https://$liveAuthority/" 2>$null)).Trim()
      if ($liveCode -eq "401" -or $liveCode -eq "200") {
        Write-Ok "tailnet entry answers https://$liveAuthority/ -> $liveCode"
        $tailnetVisit = "https://$liveAuthority/"
        if ($null -ne $tokenFromRecord) { $tailnetVisit = "https://$liveAuthority/?token=$tokenFromRecord" }
      } else {
        Write-WarnLine "tailnet entry https://$liveAuthority/ -> '$liveCode' (expected 401)"
        Write-WarnLine "  check: tailscale serve status / tailscale cert $($liveTs.DnsName)"
      }
    } else {
      Write-WarnLine "Tailscale is not usable right now; the running dsh stays loopback-only"
    }
  } else {
    # Honor -NoTailscale for an already-running instance: drop the entry that
    # points at this dsh (and only that one).
    if (Test-Command tailscale) {
      $liveMapOff = Get-TailscaleServeMap (Get-TailscaleServeConfig)
      $liveWantOff = "http://127.0.0.1:$($live.Port)"
      foreach ($servePortOff in @($liveMapOff.Keys)) {
        if ($liveMapOff[$servePortOff].Target -eq $liveWantOff) {
          Write-Step "Removing the tailnet entry on :$servePortOff (-NoTailscale)"
          $null = Invoke-Native "tailscale" @("serve", "--https=$servePortOff", "off")
        }
      }
    }
    $tailnetVisit = ""
  }

  Write-Host ""
  if ($tailnetVisit) { Write-Host ("  other machines : " + $tailnetVisit) -ForegroundColor Yellow }
  if ($live.Url) { Write-Host ("  this machine   : " + $live.Url) -ForegroundColor Yellow }
  Write-Host ("  restart        : Stop-Process -Id {0}; .\start.ps1" -f $live.ProcessId) -ForegroundColor DarkGray
  Set-UrlShortcut $tailnetVisit $live.Url
  Write-Host ("  saved          : " + (Get-UrlShortcutPath)) -ForegroundColor DarkGray
  Write-Host ""
  exit 0
}

if (-not (Test-Command npm)) { throw "npm not found after Node.js setup." }
Write-Ok "npm $(Get-NativeLine 'npm' @('-v'))"

$dshJs = Ensure-NpmDeps
Assert-NativeDeps
Apply-LanPatches

$startAt = $Port
if (-not $explicitPort) {
  $rememberedPort = Read-RememberedPort
  if ($rememberedPort -gt 0) { $startAt = $rememberedPort }
}
$chosenPort = Find-FreePort $startAt
if ($chosenPort -ne $startAt) {
  Write-WarnLine "port $startAt is in use; this run will listen on $chosenPort"
} elseif (-not $explicitPort -and $chosenPort -ne $Port) {
  Write-Ok "reusing remembered port $chosenPort"
}
$Port = $chosenPort
$recordPath = Write-InstanceRecord $Port "starting" 0 ""
Write-Ok "port $Port (recorded in $recordPath)"

$trusted = New-Object System.Collections.Generic.List[string]
$ts = if ($UseTailscale) { Get-TailscaleSelf } else { $null }
$tsAuthority = $null
$publicUrl = $null
$servePort = 0
$serveOk = $false
$serveForPort = 0
if ($UseTailscale -and $null -ne $ts) {
  Write-Ok "Tailscale $($ts.DnsName) ($($ts.IPv4))"

  # `tailscale serve` is a tailnet-wide mapping: :443 may already serve another
  # app (it does on this machine), so pick a port that is ours or free and never
  # rewrite somebody else's entry.
  $serveMap = Get-TailscaleServeMap (Get-TailscaleServeConfig)
  $pick = Select-TsHttpsPort $TsHttpsPort $Port $serveMap
  $servePort = $pick.Port
  if ($servePort -ne $TsHttpsPort) {
    Write-WarnLine "tailnet HTTPS :$TsHttpsPort already serves another app; using :$servePort for dsh"
  }
  $tsAuthority = Get-TsAuthority $ts.DnsName $servePort
  $publicUrl = "https://$tsAuthority/"

  Write-Step "Exposing port $Port on Tailscale HTTPS :$servePort (tailnet only, no Funnel)"
  $serveExit = Invoke-Native "tailscale" @("serve", "--bg", "--https=$servePort", "--yes", "http://127.0.0.1:$Port")
  if ($serveExit -eq 0) {
    $serveOk = $true
    $serveForPort = $Port
  } else {
    Write-WarnLine "tailscale serve exited $serveExit; the tailnet URL will NOT work"
    Write-WarnLine "enable HTTPS certificates for this tailnet, then re-run: tailscale cert $($ts.DnsName)"
  }

  # Trust the tailnet authority in the profile as well as on the command line:
  # the fence sees the forwarded Host header, and any other launch path (fleet
  # restart, hand-run `dsh web`) must still be admitted.
  try { Ensure-DshTrustRow $ts.DnsName } catch { Write-WarnLine "trust row not written: $($_.Exception.Message)" }

  foreach ($h in @($ts.DnsName, $tsAuthority, $ts.IPv4, "$($ts.IPv4):$Port", "$($ts.IPv4):$servePort")) {
    if ($h -and -not $trusted.Contains($h)) { $trusted.Add($h) | Out-Null }
  }
} elseif ($UseTailscale) {
  Write-WarnLine "Tailscale is installed but not usable (not logged in?); continuing on 127.0.0.1 only."
} else {
  Write-Ok "Tailscale disabled (-NoTailscale); listening on 127.0.0.1 only"
  # An entry left over from an earlier run would expose this port anyway.
  if (Test-Command tailscale) {
    $staleMap = Get-TailscaleServeMap (Get-TailscaleServeConfig)
    $staleWant = "http://127.0.0.1:$Port"
    foreach ($stalePort in @($staleMap.Keys)) {
      if ($staleMap[$stalePort].Target -eq $staleWant) {
        Write-WarnLine "removing stale tailnet entry :$stalePort (it pointed at this dsh port)"
        $null = Invoke-Native "tailscale" @("serve", "--https=$stalePort", "off")
      }
    }
  }
}

Write-Step "Starting dsh web on 127.0.0.1:$Port"

# 0.2.x authenticates every request, loopback included: the process prints
# "dsh web: <url>?token=<launch token>", a plain visit answers 401, and the
# token URL mints a 30-day signed cookie scoped to that authority. So the
# first visit from every device must carry the token - capture it here and
# print ready-to-paste URLs instead of leaving the user to find that line.
$logDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$readyUrl = $null
$bindError = $null
$proc = $null
$logPath = $null
$errPath = $null
for ($attempt = 1; $attempt -le 2; $attempt++) {
  $argsList = @($dshJs, "web", "--no-open", "--port", "$Port")
  # Advertise the tailnet root so in-app links (and the Fleet "open DSH"
  # button) hand out an address that other machines can actually reach.
  if ($publicUrl) { $argsList += @("--public-url", $publicUrl) }
  foreach ($h in $trusted) { $argsList += @("--trusted-host", $h) }
  $logPath = Join-Path $logDir "dsh-web-$Port.out.log"
  $errPath = Join-Path $logDir "dsh-web-$Port.err.log"
  Remove-Item $logPath, $errPath -ErrorAction SilentlyContinue
  if ($RunInBackground) {
    # No -NoNewWindow here on purpose: the child gets its own hidden console,
    # so closing this window does not take the server down with it.
    $proc = Start-Process -FilePath "node" -ArgumentList $argsList -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput $logPath -RedirectStandardError $errPath
  } else {
    $proc = Start-Process -FilePath "node" -ArgumentList $argsList -NoNewWindow -PassThru `
      -RedirectStandardOutput $logPath -RedirectStandardError $errPath
  }
  $wait = Wait-DshReady $proc $logPath $errPath
  $readyUrl = $wait.ReadyUrl
  $bindError = $wait.BindError
  if (-not $bindError) { break }
  # Only the process this run just spawned. The listener that already owns the port stays.
  if ($null -ne $proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  if ($attempt -ge 2) { break }
  $Port = Find-FreePort ($Port + 1)
  Write-WarnLine "bind raced; switching to $Port"
  $recordPath = Write-InstanceRecord $Port "starting" 0 "" $publicUrl
}

if ($bindError) {
  throw "Port bind failed twice. Not stopping the existing listener. Recorded port file: $recordPath"
}

# A bind race can move the listener after the tailnet entry was created; a stale
# entry would keep proxying the old port and answer 502 from other machines.
if ($serveOk -and $Port -ne $serveForPort) {
  Write-WarnLine "dsh moved to port $Port; re-pointing tailnet HTTPS :$servePort"
  $serveExit = Invoke-Native "tailscale" @("serve", "--bg", "--https=$servePort", "--yes", "http://127.0.0.1:$Port")
  if ($serveExit -eq 0) { $serveForPort = $Port }
  else { Write-WarnLine "tailscale serve exited $serveExit; the tailnet URL may answer 502" }
}

if ($bindError) {
  throw "Port bind failed twice. Not stopping the existing listener. Recorded port file: $recordPath"
}

if ($null -eq $readyUrl) {
  Write-WarnLine "no 'dsh web:' line after 90s; see $logPath and $errPath"
  if (Test-Path $errPath) { Get-Content $errPath | Select-Object -Last 15 | ForEach-Object { Write-Host ("    " + $_) -ForegroundColor DarkGray } }
} else {
  $token = if ($readyUrl -match 'token=([^&\s]+)') { $Matches[1] } else { $null }
  $probe = (& curl.exe -s -o NUL -w "%{http_code}" --max-time 10 "http://127.0.0.1:$Port/" 2>$null)
  $probe = ([string]$probe).Trim()
  Write-Host ""
  Write-Host "dsh is up (pid $($proc.Id)); a token-less visit to / answers $probe (401 = 0.2.x auth is on, 200 = 0.1.x)." -ForegroundColor DarkGray

  if ($serveOk) {
    # Prove the entry a remote machine would use, not just loopback: the same
    # URL goes out through tailscaled and back, so 502/000 is a real failure.
    $tsProbe = (& curl.exe -s -o NUL -w "%{http_code}" --max-time 12 "https://$tsAuthority/" 2>$null)
    $tsProbe = ([string]$tsProbe).Trim()
    if ($tsProbe -eq "401" -or $tsProbe -eq "200") {
      Write-Ok "tailnet entry answers https://$tsAuthority/ -> $tsProbe (reachable from other machines)"
    } else {
      Write-WarnLine "tailnet entry https://$tsAuthority/ -> '$tsProbe' (expected 401)"
      Write-WarnLine "  check: tailscale serve status / tailscale cert $($ts.DnsName)"
    }
  }

  if ($null -ne $token) {
    Write-Host ""
    Write-Host "FIRST visit from each device must carry the token; afterwards a 30-day cookie carries you." -ForegroundColor Yellow
    if ($serveOk) {
      Write-Host ("  other machines : https://$tsAuthority/?token=$token") -ForegroundColor Yellow
    }
    Write-Host ("  this machine   : http://127.0.0.1:$Port/?token=$token") -ForegroundColor Yellow
    Write-Host ""
    Write-Host "The token is regenerated on every start (an existing cookie keeps working)." -ForegroundColor DarkGray
  } else {
    Write-Host "No token in the ready line (0.1.x style): open http://127.0.0.1:$Port/ directly." -ForegroundColor DarkGray
  }
  Write-Host "Logs: $logPath" -ForegroundColor DarkGray
  $visit = if ($null -ne $token) { "http://127.0.0.1:${Port}/?token=$token" } else { "http://127.0.0.1:${Port}/" }
  $tailnetVisit = if ($serveOk) { "https://$tsAuthority/" } else { "" }
  $recordPath = Write-InstanceRecord $Port "up" $proc.Id $visit $tailnetVisit
  $shortcutTailnet = if ($serveOk -and $null -ne $token) { "https://$tsAuthority/?token=$token" } elseif ($serveOk) { "https://$tsAuthority/" } else { "" }
  Set-UrlShortcut $shortcutTailnet $visit
  Write-Host "Recorded: $recordPath" -ForegroundColor DarkGray
  Write-Host ("Saved   : " + (Get-UrlShortcutPath) + "  (open this file to get the current address)") -ForegroundColor DarkGray
  Write-Host ""
}

if ($RunInBackground) {
  Write-Host "Running in the background: this window can be closed, the server keeps running." -ForegroundColor Green
  Write-Host "  stop : Stop-Process -Id $($proc.Id)" -ForegroundColor DarkGray
  Write-Host "  again: powershell -ExecutionPolicy Bypass -File .\start.ps1" -ForegroundColor DarkGray
  Write-Host ""
  exit 0
}

if ($null -ne $proc) {
  Write-Host "Keep this window open: closing it stops the server (-Background keeps it running)." -ForegroundColor Yellow
  Write-Host ""
  # Foreground wait so Ctrl+C stops the server as before.
  $proc.WaitForExit()
  exit $proc.ExitCode
}
exit 1
