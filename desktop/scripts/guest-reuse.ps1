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

# Every decision is written down, so a download that should not have happened can be
# explained afterwards. The file sits in the profile when there is one, else in TEMP.
$logPath = Join-Path $env:TEMP 'lume-runtime-check.log'
if ($ProfileRoot -and (Test-Path -LiteralPath (Join-Path $ProfileRoot 'desktop-runtime') -PathType Container)) {
  $logPath = Join-Path $ProfileRoot 'desktop-runtime\installer-check.log'
}
function Write-Reason([string]$text) {
  try {
    Add-Content -LiteralPath $logPath -Value ("{0} {1}" -f (Get-Date).ToString('s'), $text)
  } catch {}
  [Console]::Out.WriteLine($text)
}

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
  if (-not $statePath) { Write-Reason 'no state file found'; return $false }
  try {
    $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  } catch {
    Write-Reason 'state file unreadable'; return $false
  }
  if ($null -eq $state) { Write-Reason 'state file empty'; return $false }
  if ($state.version -ne 1) { Write-Reason 'state version differs'; return $false }
  if (-not $state.distribution) { Write-Reason 'state has no computer name'; return $false }
  if ("$($state.password)" -notmatch '^[a-f0-9]{64}$') { Write-Reason 'state has no password'; return $false }
  if ($state.initializing) { Write-Reason 'setup was interrupted (initializing)'; return $false }
  if ("$($state.guest)" -ne $Sha256.ToLowerInvariant()) { Write-Reason ('state names another runtime: ' + "$($state.guest)"); return $false }
  # The installer is a 32-bit program, so this script runs in 32-bit PowerShell, where
  # System32 is redirected to SysWOW64 and wsl.exe is not there. Sysnative is the real
  # System32 for such a process.
  $wsl = Join-Path $env:SYSTEMROOT 'Sysnative\wsl.exe'
  if (-not (Test-Path -LiteralPath $wsl -PathType Leaf)) { $wsl = Join-Path $env:SYSTEMROOT 'System32\wsl.exe' }
  if (-not (Test-Path -LiteralPath $wsl -PathType Leaf)) { Write-Reason 'wsl.exe missing'; return $false }
  $name = "$($state.distribution)"
  $listed = ((& $wsl --list --quiet 2>$null | Out-String) -replace "`0", '')
  foreach ($line in ($listed -split "`r?`n")) {
    if ($line.Trim() -eq $name) { Write-Reason "computer $name is listed"; return $true }
  }
  # Registered but not listed as ready: try to start it before giving up on it.
  $all = ((& $wsl --list --all --quiet 2>$null | Out-String) -replace "`0", '')
  $registered = $false
  foreach ($line in ($all -split "`r?`n")) {
    if ($line.Trim() -eq $name) { $registered = $true }
  }
  if (-not $registered) { Write-Reason "computer $name is not registered"; return $false }
  try {
    $process = Start-Process -FilePath $wsl -ArgumentList @('--distribution', $name, '--user', 'root', '--exec', '/bin/true') -WindowStyle Hidden -PassThru
    if (-not $process.WaitForExit(120000)) { try { $process.Kill() } catch {}; Write-Reason "computer $name did not start in time"; return $false }
    if ($process.ExitCode -eq 0) { Write-Reason "computer $name started"; return $true }
    Write-Reason "computer $name failed to start (exit $($process.ExitCode))"
  } catch {
    Write-Reason "computer $name could not be started"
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
    if (-not (Test-Archive $archive.FullName)) { Write-Reason ("archive does not match: " + $archive.Name); continue }
    if ($Destination) {
      Copy-Item -LiteralPath $archive.FullName -Destination $Destination -Force
    } else {
      Write-Output $archive.FullName
    }
    Write-Reason ("reusing archive " + $archive.Name)
    exit 0
  }
  if (-not $archives) { Write-Reason 'no kept archive in the profile' }
} else {
  Write-Reason 'no desktop-runtime folder in the profile'
}
exit 1
