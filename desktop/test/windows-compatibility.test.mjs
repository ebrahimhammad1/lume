// Experimental compatibility tests, added November 23, 2026.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { windowsCompatibilityBuild } from '../scripts/windows-compatibility.mjs';

test('normal builds retain the upstream installer policy', () => {
  for (const value of [undefined, '', 'false']) {
    assert.deepEqual(windowsCompatibilityBuild({ NOD_EXPERIMENTAL_WINDOWS10: value }), []);
  }
});
test('experimental admission is explicit and cannot be an official release', () => {
  assert.deepEqual(windowsCompatibilityBuild({ NOD_EXPERIMENTAL_WINDOWS10: 'true' }), [
    '/DNOD_EXPERIMENTAL_WINDOWS10',
  ]);
  assert.throws(() => windowsCompatibilityBuild({ NOD_EXPERIMENTAL_WINDOWS10: '1' }));
  assert.throws(() =>
    windowsCompatibilityBuild({
      NOD_EXPERIMENTAL_WINDOWS10: 'true',
      NOD_RELEASE_BUILD: 'true',
    }),
  );
});
test('installer preserves architecture and build floors and defaults to cancel', async () => {
  const script = await readFile(
    new URL('../scripts/windows-installer.nsi', import.meta.url),
    'utf8',
  );
  assert.ok(script.includes('${IsNativeAMD64}'));
  assert.ok(script.includes('!ifdef NOD_EXPERIMENTAL_WINDOWS10'));
  assert.ok(script.includes('${If} $0 < 19045'));
  assert.ok(script.includes('${If} $0 < 22000'));
  assert.ok(script.includes('/SD IDCANCEL IDOK experimental_continue'));
  assert.ok(script.includes('WSL 2 is still required'));
});
test('normal builds admit Windows 10 2004 with no prompt and refuse below it', async () => {
  const script = await readFile(
    new URL('../scripts/windows-installer.nsi', import.meta.url),
    'utf8',
  );
  assert.ok(!script.includes('Lume needs Windows 11 or later.'));
  const onInit = script.indexOf('Function .onInit');
  const start = script.indexOf('!else', onInit);
  const normal = script.slice(start, script.indexOf('!endif', start));
  assert.ok(normal.includes('${If} $0 < 19041'));
  assert.ok(normal.includes('Lume needs Windows 10 version 2004 (build 19041) or later.'));
  assert.equal(normal.match(/MessageBox/g).length, 1);
  assert.ok(!normal.includes('MB_OKCANCEL'));
  assert.ok(!normal.includes('WSL 2 is still required'));
  assert.ok(!normal.includes('22000'));
});

test('build propagates opt-in and packaged app blocks upstream automatic updates', async () => {
  const build = await readFile(new URL('../scripts/build-windows.mjs', import.meta.url), 'utf8');
  const main = await readFile(new URL('../main/main.mjs', import.meta.url), 'utf8');
  assert.ok(build.includes('...compatibilityFlags'));
  assert.ok(build.includes('experimentalWindows10: compatibilityFlags.length > 0'));
  assert.ok(main.includes('!compatibilityBuild?.experimentalWindows10'));
});

test('experiment isolates installation and profile and keeps official downloader strict', async () => {
  const script = await readFile(
    new URL('../scripts/windows-installer.nsi', import.meta.url),
    'utf8',
  );
  const main = await readFile(new URL('../main/main.mjs', import.meta.url), 'utf8');
  const downloader = await readFile(
    new URL('../../deployment/n8n/install.ps1', import.meta.url),
    'utf8',
  );
  assert.ok(script.includes('NOD_INSTALL_KEY "lume-win10-experiment"'));
  assert.ok(script.includes('NOD_PUBLISHER "Lume"'));
  assert.ok(script.includes('!ifndef NOD_EXPERIMENTAL_WINDOWS10'));
  assert.ok(main.includes("'lume-win10-experiment'"));
  assert.ok(main.includes("appName !== 'Lume Windows 10 Experiment'"));
  assert.ok(downloader.includes("$env:NOD_EXPERIMENTAL_WINDOWS10 -eq 'true'"));
  assert.ok(downloader.includes('CurrentBuildNumber -lt 22000'));
  assert.ok(downloader.includes("$signature.Status -ne 'Valid'"));
});

// Execute the real startup wiring, not a synthetic copy of its condition.
test('packaged Win10 keeps pinned runtime resolver without enabling app updates', async () => {
  const { runInNewContext } = await import('node:vm');
  const { createUpdateSource } = await import('../main/updates.mjs');
  const main = await readFile(new URL('../main/main.mjs', import.meta.url), 'utf8');
  const start = main.indexOf('      const { nodBuild: compatibilityBuild }');
  const stop = main.indexOf("      nativeTheme.on('updated', publishPreferences);", start);
  assert.ok(start > 0 && stop > start);
  const wiring = main.slice(start, stop);
  const guest = { sha256: '8'.repeat(64), bytes: 1332119078 };
  const manifestUrl =
    'https://github.com/ebrahimhammad1/lume-downloads/releases/download/v2/release-win32-x64.json';
  const runtimeUrl =
    'https://github.com/ebrahimhammad1/lume-downloads/releases/download/v2/lume-Runtime-win32-x64.tar.gz';
  // called: createUpdateSource runs; active: it returns a source; expectedUpdater: checks run.
  for (const [platform, packaged, profile, experimental, called, active, expectedUpdater] of [
    ['win32', true, false, true, 1, 1, 0],
    ['win32', true, false, false, 1, 1, 1],
    ['darwin', true, false, false, 1, 0, 0],
    ['win32', false, false, true, 0, 0, 0],
    ['win32', true, true, true, 0, 0, 0],
    ['linux', true, false, true, 0, 0, 0],
  ]) {
    let sources = 0,
      updaters = 0,
      timers = 0,
      network = 0;
    const fixtureProcess = { platform };
    Object.defineProperty(fixtureProcess, 'getSystemVersion', {
      get() {
        throw Error('Windows10 fixture must not consult an OS admission gate');
      },
    });
    const context = {
      app: { isPackaged: packaged, getVersion: () => '0.9.4' },
      process: fixtureProcess,
      testInstall: profile,
      desktopRoot: '/fixture',
      join: (...x) => x.join('/'),
      readFile: async () =>
        JSON.stringify({
          nodBuild: {
            experimentalWindows10: experimental,
            // Only the Windows build carries the feed it publishes beside its installer.
            ...(platform === 'win32' ? { updateManifestUrl: manifestUrl } : {}),
          },
        }),
      createUpdateSource: (options) => {
        sources++;
        return createUpdateSource({
          ...options,
          os: platform,
          arch: 'x64',
          fetch: async () => {
            network++;
            throw Error('Runtime resolution must not fetch app update metadata');
          },
        });
      },
      createDesktopUpdater: () => {
        updaters++;
        return {};
      },
      startDesktopUpdateChecks: () => {
        timers++;
      },
      clearInstalledWindowsUpdates: async () => {},
      windowsUpdates: '/fixture/updates',
      autoUpdater: { on() {} },
      restartForUpdate() {},
      reportUpdateStatus() {},
      powerMonitor: {},
      macInstallerBusy: false,
      checkForUpdates() {},
      updateEvent() {},
    };
    const sandbox = {
      ...context,
      updateSource: undefined,
      updates: undefined,
      stopUpdateChecks: undefined,
    };
    sources = updaters = timers = 0;
    const result = await runInNewContext(
      '(async () => {' + wiring + '; return {updateSource, updates}; })()',
      sandbox,
    );
    assert.equal(sources, called);
    assert.equal(updaters, expectedUpdater);
    assert.equal(timers, expectedUpdater);
    assert.equal(Boolean(result.updateSource), active === 1);
    if (active) {
      assert.equal(await result.updateSource.runtimeDownloadUrl({ guest }), runtimeUrl);
    }
    assert.equal(network, 0);
  }
});

// Cross-packaging must resolve the target optional dependency, not the host binary.
test('Windows esbuild loader fails closed when target binary is absent', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { checkWindowsEsbuild } = await import('../scripts/check-windows-esbuild.mjs');
  const root = await mkdtemp(join(tmpdir(), 'nod-missing-esbuild-'));
  try {
    await writeFile(join(root, 'package.json'), '{}');
    await mkdir(join(root, 'node_modules/esbuild'), { recursive: true });
    await writeFile(
      join(root, 'node_modules/esbuild/package.json'),
      JSON.stringify({ name: 'esbuild', version: '0.28.2', main: 'index.js' }),
    );
    await writeFile(join(root, 'node_modules/esbuild/index.js'), 'module.exports = {};');
    await assert.rejects(checkWindowsEsbuild(root), /@esbuild\/win32-x64/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('installer downloads the runtime from the address baked into it', async () => {
  const script = await readFile(
    new URL('../scripts/windows-installer.nsi', import.meta.url),
    'utf8',
  );
  const build = await readFile(new URL('../scripts/build-windows.mjs', import.meta.url), 'utf8');
  const downloader = await readFile(
    new URL('../scripts/guest-download.ps1', import.meta.url),
    'utf8',
  );
  // The file beside the installer still wins.
  assert.ok(script.includes('IfFileExists "$EXEDIR\\${RUNTIME_FILE}"'));
  assert.ok(script.includes('guest-download.ps1'));
  assert.ok(script.includes('MB_RETRYCANCEL'));
  assert.ok(script.includes('${RUNTIME_SHA256}'));
  assert.ok(script.includes('${RUNTIME_DOWNLOAD_URL}'));
  // The address is a build-time define, not derived from the repository or the release.
  assert.ok(build.includes('/DRUNTIME_DOWNLOAD_URL=${runtimeUrl}'));
  assert.ok(build.includes("process.env.NOD_RUNTIME_DOWNLOAD_URL || ''"));
  assert.ok(!build.includes('releases/download/${'));
  // Verification and cleanup live in the downloader.
  assert.ok(downloader.includes('Get-Sha256'));
  assert.ok(downloader.includes('Remove-Item -LiteralPath $Destination -Force'));
  assert.ok(downloader.includes('exit 3'));
});

test('the installer reuses a private computer already on the machine', async () => {
  const script = await readFile(
    new URL('../scripts/windows-installer.nsi', import.meta.url),
    'utf8',
  );
  const build = await readFile(new URL('../scripts/build-windows.mjs', import.meta.url), 'utf8');
  const reuser = await readFile(new URL('../scripts/guest-reuse.ps1', import.meta.url), 'utf8');
  // Both checks run before the download is offered, so a machine that already has the
  // runtime never fetches it again.
  assert.ok(script.includes('guest-reuse.ps1'));
  assert.ok(script.indexOf('-PreparedOnly') > 0);
  assert.ok(script.indexOf('-PreparedOnly') < script.indexOf('/oname=guest-download.ps1'));
  assert.ok(script.includes('guest_prepared'));
  assert.ok(script.includes('guest_reused'));
  // A copy is only trusted once it verifies in place, and a bad one still downloads.
  assert.ok(script.includes('-VerifyOnly -Sha256 "${RUNTIME_SHA256}"'));
  assert.ok(script.includes('Goto guest_no_reuse'));
  assert.ok(build.includes('/DRUNTIME_REUSE_SCRIPT='));
  assert.ok(build.includes('guest-reuse.ps1'));
  // The decision mirrors the app: the state file names this runtime, the distribution
  // is registered, and the app is not halfway through an import.
  assert.ok(reuser.includes('desktop-runtime\\state.json'));
  assert.ok(reuser.includes("$state.guest"));
  assert.ok(reuser.includes('initializing'));
  assert.ok(reuser.includes('--list'));
  assert.ok(reuser.includes('Get-Sha256'));
  assert.ok(reuser.includes('exit 3'));
});

test('the hosted runtime replaces the built one and its checksum is baked in', async () => {
  const { createHash } = await import('node:crypto');
  const { createServer } = await import('node:http');
  const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { spawn } = await import('node:child_process');
  const { gunzipSync } = await import('node:zlib');
  const { c: createArchive } = await import('tar');

  // The images the archive carries, which are not the ones this build produced.
  const hosted = [
    {
      name: 'workspace',
      reference: 'nod-desktop-workspace:experiment',
      id: `sha256:${'1'.repeat(64)}`,
      file: 'images/workspace.tar.zst',
      sha256: '2'.repeat(64),
      size: 2033928799,
    },
    {
      name: 'browser',
      reference: 'nod-desktop-browser:experiment',
      id: `sha256:${'3'.repeat(64)}`,
      file: 'images/browser.tar.zst',
      sha256: '4'.repeat(64),
      size: 1293597639,
    },
    {
      name: 'postgres',
      reference: 'postgres:17-alpine',
      id: `sha256:${'5'.repeat(64)}`,
      file: 'images/postgres.tar.zst',
      sha256: '6'.repeat(64),
      size: 297521485,
    },
  ];
  const staging = await mkdtemp(join(tmpdir(), 'lume-guest-'));
  await mkdir(join(staging, 'opt/nod-assets'), { recursive: true });
  await writeFile(
    join(staging, 'opt/nod-assets/manifest.json'),
    JSON.stringify({ version: 1, platform: 'win32-x64', images: hosted }),
  );
  const archivePath = join(staging, 'guest.tar.gz');
  await createArchive({ gzip: true, file: archivePath, cwd: staging }, [
    'opt/nod-assets/manifest.json',
  ]);
  const archive = await readFile(archivePath);
  const expanded = gunzipSync(archive);
  const directory = await mkdtemp(join(tmpdir(), 'lume-runtime-'));
  const write = (name, body) => writeFile(join(directory, name), body);
  const transport = { file: 'bin/docker.exe', sha256: 'a'.repeat(64) };
  await write(
    'manifest.json',
    JSON.stringify({
      images: [{ name: 'workspace', id: `sha256:${'9'.repeat(64)}` }],
      transport,
      guest: { file: 'guest.tar.gz', bytes: 1 },
    }),
  );
  await write(
    'runtime-win32-x64-abc.json',
    JSON.stringify({ fingerprint: 'abc', guest: { file: 'guest.tar.gz', bytes: 1 } }),
  );
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-length': archive.length });
    response.end(archive);
  });
  await new Promise((accept) => server.listen(0, '127.0.0.1', accept));
  const url = `http://127.0.0.1:${server.address().port}/lume-Runtime-win32-x64.tar.gz`;
  try {
    const script = fileURLToPath(new URL('../scripts/fetch-runtime.mjs', import.meta.url));
    const code = await new Promise((accept, reject) => {
      const child = spawn(process.execPath, [script], {
        env: { ...process.env, NOD_RUNTIME_ASSETS: directory, NOD_RUNTIME_DOWNLOAD_URL: url },
        stdio: 'ignore',
      });
      child.once('error', reject);
      child.once('close', accept);
    });
    assert.equal(code, 0);
    const expected = {
      file: 'guest.tar.gz',
      bytes: archive.length,
      sha256: createHash('sha256').update(archive).digest('hex'),
      expandedBytes: expanded.length,
    };
    for (const name of ['manifest.json', 'runtime-win32-x64-abc.json']) {
      const document = JSON.parse(await readFile(join(directory, name), 'utf8'));
      assert.deepEqual(document.guest, expected, name);
    }
    // The images come from the archive, not from the manifest this build produced, so
    // the installer names the images the guest actually carries.
    assert.deepEqual(await readFile(join(directory, 'manifest.json'), 'utf8').then(JSON.parse), {
      images: hosted,
      transport,
      guest: expected,
    });
    assert.deepEqual(await readFile(join(directory, 'guest.tar.gz')), archive);
    await assert.rejects(stat(join(directory, 'guest.tar.gz.part')));
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
  }
});

// The build writes the manifest and the app reads it: the two must name the same fields.
test('the release manifest the build writes is the one the app reads', async () => {
  const build = await readFile(new URL('../scripts/build-windows.mjs', import.meta.url), 'utf8');
  for (const field of [
    'version: configuration.version',
    "platform: 'win32-x64'",
    'source: configuration.nodBuild.source',
    "file: 'lume-Setup-x64.exe'",
    "file: 'lume-Runtime-win32-x64.tar.gz'",
  ])
    assert.ok(build.includes(field), `build-windows.mjs no longer writes ${field}`);
  assert.ok(build.includes('updateManifestUrl ? { updateManifestUrl } : {}'));
  assert.ok(build.includes('release-win32-x64.json'));

  const workflow = await readFile(
    new URL('../../.github/workflows/nod-v2-windows.yml', import.meta.url),
    'utf8',
  );
  // The manifest goes up with the installer it names, and is read back to prove it.
  assert.ok(workflow.includes("'dist/windows/release-win32-x64.json'"));
  assert.ok(workflow.includes("--pattern 'release-win32-x64.json'"));
  assert.ok(workflow.includes('$feed.installer.sha256'));
  assert.ok(workflow.includes('NOD_DESKTOP_UPDATE_MANIFEST_URL: ${{ inputs.feed_url }}'));
  assert.ok(workflow.includes('NOD_DESKTOP_VERSION: 2.0.${{ github.run_number }}'));
});

test('a reinstall keeps the verified runtime and says why it downloads', async () => {
  const app = await readFile(new URL('../runtime/windows.mjs', import.meta.url), 'utf8');
  const reuser = await readFile(new URL('../scripts/guest-reuse.ps1', import.meta.url), 'utf8');
  const script = await readFile(
    new URL('../scripts/windows-installer.nsi', import.meta.url),
    'utf8',
  );
  // The archive stays in the profile after setup; only another runtime's archive goes.
  assert.ok(app.includes('const kept = join(controlRoot, archiveName)'));
  assert.ok(!/await rm\(archive, \{ force: true \}\);\n  \}\n  progress.step = 'start'/.test(app));
  // A registered computer that is not listed is started before it is removed.
  assert.ok(app.indexOf("'/bin/true'") > 0);
  assert.ok(app.indexOf("'/bin/true'") < app.indexOf("host(['--unregister', distribution]"));
  assert.ok(reuser.includes("'/bin/true'"));
  // Reasons are logged by the app and by the installer script.
  assert.ok(app.includes('runtime-check.log'));
  assert.ok(reuser.includes('installer-check.log'));
  assert.ok(script.includes('No private computer to reuse'));
  // The reason helper must not write to the pipeline, or Test-Prepared would always be true.
  assert.ok(reuser.includes('[Console]::Out.WriteLine($text)'));
});
