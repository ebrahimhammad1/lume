param([string]$e)
$ErrorActionPreference = 'Continue'
# 1. Live view: poll the browser screen every 400 ms instead of 1000 ms (a guess that it feels faster).
$rx = '\|\|\((\w+)=setTimeout\(\(\)=>void (\w+)\(\),1e3\)\)'
$files = @(Get-ChildItem $e -Recurse -Depth 6 -Filter '*.js' -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like '*web*assets*' -and (Select-String -Path $_.FullName -Pattern 'api/browser/screen' -Quiet) })
if ($files.Count -eq 0) { Write-Host 'live view: no web file with the browser screen found, not changed' }
foreach ($f in $files) {
  $t = [IO.File]::ReadAllText($f.FullName)
  $n = [regex]::Matches($t, $rx).Count
  if ($n -eq 2) {
    Copy-Item $f.FullName ($f.FullName + '.bak') -Force
    $o = [regex]::Replace($t, $rx, '||($1=setTimeout(()=>void $2(),400))')
    [IO.File]::WriteAllText($f.FullName, $o, (New-Object Text.UTF8Encoding $false))
    Write-Host ('live view: poll 1000 -> 400 ms in ' + $f.Name)
  } else { Write-Host ('live view: ' + $f.Name + ' has ' + $n + ' matches, not changed') }
}
# 2. Browser screen size: a script kept in the Lume computer replaces the one in the image.
$s = @(Get-ChildItem $env:APPDATA, $env:LOCALAPPDATA -Recurse -Depth 6 -Filter state.json -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like '*desktop-runtime*' } | Sort-Object LastWriteTime -Descending)
if ($s.Count -eq 0) { Write-Host 'screen size: no state.json found, not changed'; return }
$d = (Get-Content $s[0].FullName -Raw | ConvertFrom-Json).distribution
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
Write-Host ('screen size: script written for ' + $d + ':')
wsl --distribution $d --user root --exec /bin/sh -c 'grep -c 1440x900x24 /var/lib/nod/Xvfb; ls -l /var/lib/nod/Xvfb'
wsl --terminate $d
