param([string]$mode, [string]$e, [string]$s, [string]$b)
$ErrorActionPreference = 'Continue'
$known = @('b0ffd4fb37fea0c6f6136be5fc0cd4bb5dfd21f7d49c3fb003ce3d2c6ff5a8c0', '78256ec8dc5329f682c107958222d7ce5580ff0ec946711890fc46bfb82d16f1', '986fcf1c42e2559bdbae3c178c57eaff5baaac025773cdff5d17ac563cf9744e')
$installed = Join-Path $e 'dist\web'
$staged = Join-Path $s 'dist\web'
$manifest = Join-Path $s 'web-manifest.txt'
if ($mode -eq 'check') {
  $js = @(Get-ChildItem (Join-Path $installed 'assets') -Filter 'index-*.js' -ErrorAction SilentlyContinue)
  if ($js.Count -ne 1) { Write-Host ('UI check: expected one index-*.js in the installed UI, found ' + $js.Count + ' - nothing changed.'); return }
  $h = (Get-FileHash $js[0].FullName -Algorithm SHA256).Hash.ToLower()
  if ($known -notcontains $h) { Write-Host ('UI check: the installed UI is a different version (' + $h.Substring(0, 16) + ') - nothing changed.'); return }
  $lines = @(Get-Content $manifest)
  if ($lines.Count -ne 130) { Write-Host ('UI check: manifest has ' + $lines.Count + ' lines - nothing changed.'); return }
  foreach ($l in $lines) {
    $k, $p = $l -split "`t", 2
    $f = Join-Path $staged ($p.Replace('/', '\'))
    if (-not (Test-Path $f) -or (Get-FileHash $f -Algorithm SHA256).Hash.ToLower() -ne $k) { Write-Host ('UI check: bad staged file ' + $p + ' - nothing changed.'); return }
  }
  Write-Output 'LUME-OK'
  return
}
# apply: replace the UI folder (old one kept in the backup folder)
$ok = $true
$keep = Join-Path $b 'dist'
New-Item -ItemType Directory -Force -Path $keep | Out-Null
if (Test-Path $installed) { Copy-Item $installed $keep -Recurse -Force; Remove-Item $installed -Recurse -Force }
Copy-Item $staged (Join-Path $e 'dist') -Recurse -Force
foreach ($l in @(Get-Content $manifest)) {
  $k, $p = $l -split "`t", 2
  $f = Join-Path $installed ($p.Replace('/', '\'))
  if (-not (Test-Path $f) -or (Get-FileHash $f -Algorithm SHA256).Hash.ToLower() -ne $k) { Write-Host ('UI file did not land: ' + $p); $ok = $false }
}
# browser screen size: a script kept in the Lume computer replaces the one in the image
$st = @(Get-ChildItem $env:APPDATA, $env:LOCALAPPDATA -Recurse -Depth 6 -Filter state.json -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like '*desktop-runtime*' } | Sort-Object LastWriteTime -Descending)
if ($st.Count -eq 0) { Write-Host 'screen size: no state.json found, not changed' }
else {
  $d = (Get-Content $st[0].FullName -Raw | ConvertFrom-Json).distribution
  $x = @(
  '#!/bin/sh',
  'for argument do',
  '  shift',
  '  case "$argument" in',
  '  [0-9]*x[0-9]*x[0-9]*) argument=1440x900x24 ;;',
  '  esac',
  '  set -- "$@" "$argument"',
  'done',
  'exec /usr/bin/Xvfb "$@"'
  ) -join "`n"
  $x | wsl --distribution $d --user root --exec /bin/sh -c 'cat > /var/lib/nod/Xvfb && chmod 555 /var/lib/nod/Xvfb'
  Write-Host ('screen size: script written for ' + $d + ', lines with 1440x900x24:')
  wsl --distribution $d --user root --exec /bin/sh -c 'grep -c 1440x900x24 /var/lib/nod/Xvfb; ls -l /var/lib/nod/Xvfb'
  wsl --terminate $d
}
if ($ok) { Write-Output 'LUME-OK' }
