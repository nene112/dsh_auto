#Requires -Version 5.1
<#
.SYNOPSIS
  Build dist/deepseek-harness.zip for one-click setup on another machine.

.DESCRIPTION
  The zip contains only the launcher and the locked dependency manifest.
  node_modules, logs, .runtime, and local Tailscale notes stay out: the
  target machine creates them on first run.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$files = @(
  "start.bat",
  "start.ps1",
  "start.sh",
  "package.json",
  "package-lock.json",
  "README-linux.md",
  ".gitattributes"
)

foreach ($name in $files) {
  $path = Join-Path $PSScriptRoot $name
  if (-not (Test-Path -LiteralPath $path)) { throw "Missing $name" }
}

$dist = Join-Path $PSScriptRoot "dist"
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$zipPath = Join-Path $dist "deepseek-harness.zip"
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-ZipBytes([string]$Name, [string]$Path) {
  $bytes = [System.IO.File]::ReadAllBytes($Path)
  $text = [System.Text.Encoding]::UTF8.GetString($bytes)
  $utf8 = New-Object System.Text.UTF8Encoding $false
  if ($Name -eq "start.sh") {
    $text = $text -replace "`r`n", "`n" -replace "`r", "`n"
    return $utf8.GetBytes($text)
  }
  if ($Name -eq "start.bat") {
    $text = $text -replace "`r`n", "`n" -replace "`r", "`n"
    $text = $text -replace "`n", "`r`n"
    return $utf8.GetBytes($text)
  }
  return $bytes
}

$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($name in $files) {
    $entryName = ($name -replace '\\', '/')
    $entry = $zip.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
    $payload = Get-ZipBytes $name (Join-Path $PSScriptRoot $name)
    $stream = $entry.Open()
    try { $stream.Write($payload, 0, $payload.Length) }
    finally { $stream.Dispose() }
  }
} finally {
  $zip.Dispose()
}

$info = Get-Item -LiteralPath $zipPath
Write-Host ("Packed {0} ({1:N0} bytes)" -f $info.FullName, $info.Length)
$read = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  foreach ($entry in $read.Entries) {
    Write-Host ("  {0,-24} {1,8:N0}" -f $entry.FullName, $entry.Length)
  }
} finally {
  $read.Dispose()
}
