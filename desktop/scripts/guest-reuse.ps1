# Decides whether the installer can reuse a private computer that is already on this
# machine, so it does not download the runtime again.
#
# -PreparedOnly  exit 0 when the app would skip its own install step for this exact
#                runtime: the state file names this runtime's sha256, the WSL
#                distribution is registered, and the state is not mid-initialisation.
# Otherwise      exit 0 when an archive the app already downloaded matches the sha256
#                and the size; it is copied to -Destination when one is given.
#
# Exit codes: 0 reusable, 1 nothing to reuse, 3 a file was there but did not match.
param(
  [string]$Sha256 = '',
  [long]$Bytes = 0,
  [string]$ProfileRoot = '',
  [string]$Destination = '',
  [switch]$PreparedOnly,
  [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'

# The installer runs this script from its own process, where the module that provides
# Get-FileHash is not always available, so the hash comes straight from .NET.
function Get-Sha256([string]$path) {
  $algorithm = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::OpenRead($path)
    try {
      return ([BitConverter]::ToString($algorithm.ComputeHash($stream)) -replace '-', '').ToLowerInvariant()
    } finally {
      $stream.Close()
    }
  } finally {
    $algorithm.Dispose()
  }
}

function Test-Archive([string]$path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
  if ($Bytes -gt 0 -and (Get-Item -LiteralPath $path).Length -ne $Bytes) { return $false }
  return ((Get-Sha256 $path) -eq $Sha256.ToLowerInvariant())
}

function Get-StateFile([string]$root) {
  $candidates = New-Object System.Collections.ArrayList
  if ($root) { [void]$candidates.Add((Join-Path $root 'desktop-runtime\state.json')) }
  if ($env:APPDATA -and (Test-Path -LiteralPath $env:APPDATA)) {
    foreach ($folder in [IO.Directory]::GetDirectories($env:APPDATA)) {
      [void]$candidates.Add((Join-Path $folder 'profiles\local\desktop-runtime\state.json'))
    }
  }
  foreach ($path in $candidates) {
    if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
  }
  return ''
}

function Test-Prepared([string]$statePath) {
  if (-not $statePath) { return $false }
  try {
    $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  } catch {
    return $false
  }
  if ($null -eq $state) { return $false }
  if ($state.version -ne 1) { return $false }
  if (-not $state.distribution) { return $false }
  if ("$($state.password)" -notmatch '^[a-f0-9]{64}$') { return $false }
  if ($state.initializing) { return $false }
  if ("$($state.guest)" -ne $Sha256.ToLowerInvariant()) { return $false }
  $wsl = Join-Path $env:SYSTEMROOT 'System32\wsl.exe'
  if (-not (Test-Path -LiteralPath $wsl -PathType Leaf)) { return $false }
  $listed = ((& $wsl --list --quiet 2>$null | Out-String) -replace "`0", '')
  foreach ($line in ($listed -split "`r?`n")) {
    if ($line.Trim() -eq "$($state.distribution)") { return $true }
  }
  return $false
}

if (-not $Sha256) { exit 1 }

if ($VerifyOnly) {
  if (Test-Archive $Destination) { exit 0 }
  exit 3
}

if ($PreparedOnly) {
  if (Test-Prepared (Get-StateFile $ProfileRoot)) { exit 0 }
  exit 1
}

$searchRoot = ''
if ($ProfileRoot) { $searchRoot = Join-Path $ProfileRoot 'desktop-runtime' }
if ($searchRoot -and (Test-Path -LiteralPath $searchRoot -PathType Container)) {
  $archives = Get-ChildItem -LiteralPath $searchRoot -Filter 'guest-*.tar.gz' -File -ErrorAction SilentlyContinue
  foreach ($archive in $archives) {
    if (-not (Test-Archive $archive.FullName)) { continue }
    if ($Destination) {
      Copy-Item -LiteralPath $archive.FullName -Destination $Destination -Force
    } else {
      Write-Output $archive.FullName
    }
    exit 0
  }
}
exit 1
