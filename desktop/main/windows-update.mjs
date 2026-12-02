import { spawn } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { join, win32 } from 'node:path';

export async function clearInstalledWindowsUpdates(directory, version) {
  const names = await readdir(directory).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const name of names)
    if (/^\d+\.\d+\.\d+$/.test(name) && name.localeCompare(version, 'en', { numeric: true }) <= 0)
      await rm(join(directory, name), { recursive: true, force: true });
}

// Copies the staged files over the install folder. Every file it replaces is first moved to a
// backup folder; if anything fails (a locked file, a wrong hash) it puts them all back, leaves
// a marker so the next check downloads the full installer, and starts the old app again.
export const patchScript = [
  "$ErrorActionPreference = 'Stop'",
  'Wait-Process -Id ([int]$env:NOD_UPDATE_PID) -Timeout 300 -ErrorAction SilentlyContinue',
  '$target = $env:NOD_UPDATE_TARGET',
  "$stage = Join-Path $env:NOD_UPDATE_DIRECTORY 'patch'",
  "$backup = Join-Path $env:NOD_UPDATE_DIRECTORY 'previous'",
  "$plan = Get-Content -LiteralPath (Join-Path $env:NOD_UPDATE_DIRECTORY 'patch.json') -Raw | ConvertFrom-Json",
  'Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue',
  '$moved = @(); $added = @()',
  'try {',
  '  foreach ($file in $plan.files) {',
  "    $relative = $file.path -replace '/', '\\'",
  '    $destination = Join-Path $target $relative',
  '    $save = Join-Path $backup $relative',
  '    New-Item -ItemType Directory -Force -Path (Split-Path $destination) | Out-Null',
  '    if (Test-Path -LiteralPath $destination) {',
  '      New-Item -ItemType Directory -Force -Path (Split-Path $save) | Out-Null',
  '      Move-Item -LiteralPath $destination -Destination $save -Force',
  '      $moved += $relative',
  '    } else { $added += $relative }',
  '    Copy-Item -LiteralPath (Join-Path $stage $relative) -Destination $destination -Force',
  '    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLower() -ne $file.sha256) { throw "hash mismatch: $relative" }',
  '  }',
  '  foreach ($path in $plan.removed) {',
  "    $relative = $path -replace '/', '\\'",
  '    $destination = Join-Path $target $relative',
  '    if (Test-Path -LiteralPath $destination) {',
  '      $save = Join-Path $backup $relative',
  '      New-Item -ItemType Directory -Force -Path (Split-Path $save) | Out-Null',
  '      Move-Item -LiteralPath $destination -Destination $save -Force',
  '      $moved += $relative',
  '    }',
  '  }',
  "  Copy-Item -LiteralPath (Join-Path $env:NOD_UPDATE_DIRECTORY 'files.json') -Destination (Join-Path $target 'resources\\lume-files.json') -Force",
  '} catch {',
  '  foreach ($relative in $added) { Remove-Item -LiteralPath (Join-Path $target $relative) -Force -ErrorAction SilentlyContinue }',
  '  foreach ($relative in $moved) { Move-Item -LiteralPath (Join-Path $backup $relative) -Destination (Join-Path $target $relative) -Force -ErrorAction SilentlyContinue }',
  "  Set-Content -LiteralPath (Join-Path $env:NOD_UPDATE_DIRECTORY 'patch-failed') -Value ([string]$_)",
  "  if ($env:NOD_UPDATE_RELAUNCH -eq '1') { Start-Process -FilePath (Join-Path $target 'lume.exe') }",
  '  exit 1',
  '}',
  'Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue',
  "if ($env:NOD_UPDATE_RELAUNCH -eq '1') { Start-Process -FilePath (Join-Path $target 'lume.exe') }",
].join('\n');

export function windowsInstallCommand({
  directory,
  appPath,
  pid,
  systemRoot = 'C:\\Windows',
  relaunch = true,
  patch = false,
}) {
  const script = patch
    ? patchScript
    : [
        "$ErrorActionPreference = 'Stop'",
        'Wait-Process -Id ([int]$env:NOD_UPDATE_PID) -Timeout 300 -ErrorAction SilentlyContinue',
        `$installer = Start-Process -FilePath (Join-Path $env:NOD_UPDATE_DIRECTORY 'lume-Setup-x64.exe') -ArgumentList ('/S /D=' + $env:NOD_UPDATE_TARGET) -Wait -PassThru`,
        'if ($installer.ExitCode -ne 0) { exit $installer.ExitCode }',
        "if ($env:NOD_UPDATE_RELAUNCH -eq '1') { Start-Process -FilePath (Join-Path $env:NOD_UPDATE_TARGET 'lume.exe') }",
      ].join('\n');
  return {
    command: win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    env: {
      NOD_UPDATE_PID: String(pid),
      NOD_UPDATE_DIRECTORY: directory,
      NOD_UPDATE_TARGET: win32.dirname(appPath),
      NOD_UPDATE_RELAUNCH: relaunch ? '1' : '0',
    },
  };
}

export function startWindowsInstall(options) {
  const { command, args, env } = windowsInstallCommand(options);
  return new Promise((resolve, reject) => {
    const launcher = spawn(
      command,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:NOD_UPDATE_POWERSHELL -WindowStyle Hidden -ArgumentList $env:NOD_UPDATE_ARGUMENTS",
      ],
      {
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          ...env,
          NOD_UPDATE_POWERSHELL: command,
          NOD_UPDATE_ARGUMENTS: args.join(' '),
        },
      },
    );
    launcher.once('error', reject);
    launcher.once('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`Lume could not start the Windows installer (${code}).`)),
    );
  });
}
