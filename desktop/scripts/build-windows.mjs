// Modified November 23, 2026: opt-in, non-release Windows 10 experiment.
import { windowsCompatibilityBuild } from './windows-compatibility.mjs';
import { copyEngineSource } from './engine-source.mjs';
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { assetHash } from '../runtime/assets.mjs';
import { copyBundleSource, copyEngineDependencies } from './engine-dependencies.mjs';
import { bundleInstinctBridge } from './instinct-bridge-bundle.mjs';
import { buildDesktopUI } from './build-ui.mjs';
import { copyAgentDesktop, desktopBuildOptions, hardenElectron, run } from './release-tools.mjs';
import { signWindowsFiles, windowsCodeFiles } from './windows-signing.mjs';
import { patchBlobName, patchIndexName, writePatchAssets } from './windows-patch-build.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Build the Windows app on Windows x64.');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = resolve(process.env.NOD_OUTPUT_DIR || join(root, 'dist/windows'));
const stage = join(root, 'dist/windows-staging');
const source = join(stage, 'app');
const engine = join(stage, 'engine');
const assets = resolve(
  process.env.NOD_RUNTIME_ASSETS || join(root, '.local/windows-runtime-assets'),
);
const configuration = JSON.parse(await readFile(join(root, 'desktop/package.json'), 'utf8'));
const electronChecksums = JSON.parse(
  await readFile(join(root, 'desktop/node_modules/electron/checksums.json')),
);
const signed = process.env.NOD_RELEASE_BUILD === 'true';
const compatibilityFlags = windowsCompatibilityBuild();
const buildOptions = desktopBuildOptions();
const updateSourceUrl = process.env.NOD_DESKTOP_UPDATE_SOURCE_URL;
if (
  updateSourceUrl &&
  (!URL.canParse(updateSourceUrl) ||
    new URL(updateSourceUrl).protocol !== 'https:' ||
    new URL(updateSourceUrl).username ||
    new URL(updateSourceUrl).password ||
    /[?#]/.test(updateSourceUrl))
)
  throw new Error('The desktop update source must be a credential-free HTTPS URL.');
// The address of the manifest this build publishes beside its own installer. The app reads
// it to learn whether a newer build exists; it names the release assets, so nothing else
// about the feed has to be baked into the binary.
const updateManifestUrl = process.env.NOD_DESKTOP_UPDATE_MANIFEST_URL;
if (
  updateManifestUrl &&
  (!URL.canParse(updateManifestUrl) ||
    new URL(updateManifestUrl).protocol !== 'https:' ||
    new URL(updateManifestUrl).username ||
    new URL(updateManifestUrl).password ||
    /[?#]/.test(updateManifestUrl) ||
    !new URL(updateManifestUrl).pathname.endsWith('/release-win32-x64.json'))
)
  throw new Error('The desktop update manifest must be a credential-free HTTPS URL.');
const manifest = JSON.parse(await readFile(join(assets, 'manifest.json'), 'utf8'));
if (
  manifest.platform !== 'win32-x64' ||
  (await stat(join(assets, 'guest.tar.gz'))).size !== manifest.guest.bytes ||
  (await assetHash(join(assets, 'guest.tar.gz'))) !== manifest.guest.sha256
)
  throw new Error('The Windows runtime failed its integrity check.');
await rm(stage, { recursive: true, force: true });
await mkdir(source, { recursive: true });
await mkdir(engine, { recursive: true });
await mkdir(output, { recursive: true });
await copyEngineSource({ root, target: engine, platform: 'win32' });
await copyEngineDependencies({ root, target: engine, platform: 'win32', arch: 'x64' });
/* agent-browser 0.43.0's postinstall leaves the Windows binary inside its platform package
   instead of linking it into agent-browser/bin, so the engine copy above has nothing to pick
   up. Place it where the engine expects it before the check below. */
const platformBrowser = join(
  root,
  'node_modules/@agent-browser/cli-win32-x64-msvc/bin/agent-browser.exe',
);
const platformBrowserBytes = await stat(platformBrowser).catch(() => null);
if (platformBrowserBytes && platformBrowserBytes.size >= 1_000_000) {
  const destination = join(
    engine,
    'node_modules/agent-browser/bin/agent-browser-win32-x64.exe',
  );
  await mkdir(dirname(destination), { recursive: true });
  await cp(platformBrowser, destination);
}
/* The engine spawns agent-browser's native binary for every browser session, and that file
   comes from a platform optional dependency rather than from this repository. A build that
   misses it ships a browser that answers "The required runtime executable is unavailable."
   the first time someone opens a page, so the build stops here instead. */
const browserBinary = join(engine, 'node_modules/agent-browser/bin/agent-browser-win32-x64.exe');
const browserBytes = await stat(browserBinary).catch(() => null);
if (!browserBytes || browserBytes.size < 1_000_000)
  throw new Error(
    `The Windows engine is missing agent-browser's native binary at ${browserBinary}. Install with the win32-x64 optional dependency present before building.`,
  );
console.log(
  `agent-browser binary: ${browserBytes.size} bytes sha256 ${await assetHash(browserBinary)}`,
);
await bundleInstinctBridge({ root, engine });
console.log('Windows engine files prepared.');
for (const path of ['main', 'preload', 'runtime'])
  await copyBundleSource(join(root, 'desktop', path), join(source, path));
await buildDesktopUI(join(source, 'ui'));
const runtime = join(engine, 'windows-runtime');
await mkdir(join(runtime, 'bin'), { recursive: true });
await run(
  'go',
  [
    'build',
    '-trimpath',
    '-ldflags=-s -w -H=windowsgui',
    '-o',
    join(runtime, 'bin/docker.exe'),
    join(root, 'desktop/runtime/wsl-docker_windows.go'),
  ],
  { env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' }, timeout: 300_000 },
);
console.log('Windows transport built.');
configuration.version = process.env.NOD_DESKTOP_VERSION || configuration.version;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(configuration.version))
  throw new Error('The Windows release version is invalid.');
manifest.releaseTag = `nod-v${configuration.version}`;
const electronVersion = configuration.devDependencies.electron;
configuration.nodBuild = {
  experimentalWindows10: compatibilityFlags.length > 0,
  source: await run('git', ['-C', root, 'rev-parse', 'HEAD'], { output: 'stdout' }),
  builtAt: new Date().toISOString(),
  platform: 'win32-x64',
  ...(updateSourceUrl ? { updateSourceUrl } : {}),
  ...(updateManifestUrl ? { updateManifestUrl } : {}),
  ...buildOptions,
};
delete configuration.devDependencies;
delete configuration.scripts;
await writeFile(join(source, 'package.json'), JSON.stringify(configuration, null, 2));
const [application] = await packager({
  dir: source,
  out: output,
  name: configuration.productName,
  executableName: 'lume',
  appVersion: configuration.version,
  electronVersion,
  download: { checksums: electronChecksums },
  platform: 'win32',
  arch: 'x64',
  win32metadata: { CompanyName: 'n8n GmbH', ProductName: 'Lume', FileDescription: 'Lume' },
  icon: join(root, 'desktop/assets/lume.ico'),
  asar: false,
  prune: false,
  overwrite: true,
});
console.log('Windows application packaged.');
await rename(engine, join(application, 'resources/engine'));
await hardenElectron(join(application, 'lume.exe'));
await copyAgentDesktop(application, 'win32', 'x64');
if (signed) await signWindowsFiles(await windowsCodeFiles(application));
const installedRuntime = join(application, 'resources/engine/windows-runtime');
manifest.transport = {
  file: 'bin/docker.exe',
  sha256: await assetHash(join(installedRuntime, 'bin/docker.exe')),
};
await writeFile(join(installedRuntime, 'manifest.json'), JSON.stringify(manifest, null, 2));
await cp(join(assets, 'guest.tar.gz'), join(output, 'lume-Runtime-win32-x64.tar.gz'));
// The partial update: every app file in one blob plus an index, and a copy of the index inside
// the app so an installed build knows which files it has. Written after signing and hardening so
// the hashes are those of the files users get.
const patchAssets = await writePatchAssets(application, output, {
  version: configuration.version,
});
console.log(
  `Partial update written: ${patchAssets.files} files, ${patchAssets.blobBytes} bytes of file data.`,
);
// Baked in at build time so the installer can point at any host. A build with no
// hosting address keeps today's behaviour: the runtime comes from beside the exe, or
// the app asks for it on first run.
const runtimeFile = 'lume-Runtime-win32-x64.tar.gz';
const runtimeUrl = process.env.NOD_RUNTIME_DOWNLOAD_URL || '';
if (runtimeUrl) {
  if (!URL.canParse(runtimeUrl)) throw new Error('The Windows runtime download URL is invalid.');
  const parsed = new URL(runtimeUrl);
  const insecure = process.env.NOD_ALLOW_INSECURE_RUNTIME_URL === 'true';
  if (parsed.protocol !== 'https:' && !(insecure && parsed.protocol === 'http:'))
    throw new Error('The Windows runtime download URL must use HTTPS.');
  if (parsed.username || parsed.password || /[?#]/.test(runtimeUrl))
    throw new Error('The Windows runtime download URL must not carry credentials or parameters.');
}
console.log(
  runtimeUrl
    ? `The installer downloads the runtime from ${runtimeUrl}`
    : 'The installer has no runtime download URL; the runtime comes from beside the exe or on first run.',
);
const installer = join(output, 'lume-Setup-x64.exe');
const nsis =
  process.env.NOD_NSIS ||
  join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'NSIS/makensis.exe');
console.log('Building the Windows installer.');
await run(
  nsis,
  [
    `/DAPP_DIR=${application}`,
    ...compatibilityFlags,
    `/DOUTPUT=${installer}`,
    `/DVERSION=${configuration.version}`,
    `/DICON=${join(root, 'desktop/assets/lume.ico')}`,
    `/DRUNTIME_FILE=${runtimeFile}`,
    `/DRUNTIME_DOWNLOAD_URL=${runtimeUrl}`,
    `/DRUNTIME_SHA256=${manifest.guest.sha256}`,
    `/DRUNTIME_BYTES=${manifest.guest.bytes}`,
    `/DRUNTIME_DOWNLOAD_SCRIPT=${join(root, 'desktop/scripts/guest-download.ps1')}`,
    `/DRUNTIME_REUSE_SCRIPT=${join(root, 'desktop/scripts/guest-reuse.ps1')}`,
    ...(process.env.NOD_ALLOW_ANY_WINDOWS === 'true' ? ['/DNOD_ALLOW_ANY_WINDOWS'] : []),
    ...(process.env.NOD_INSTALLER_TRACE === 'true' ? ['/DNOD_INSTALLER_TRACE'] : []),
    ...(signed
      ? [
          `/DNODE=${process.execPath}`,
          `/DSIGNER=${join(root, 'desktop/scripts/windows-signing.mjs')}`,
        ]
      : []),
    join(root, 'desktop/scripts/windows-installer.nsi'),
  ],
  { timeout: 1_200_000 },
);
if (signed) await signWindowsFiles([installer]);
await writeFile(
  join(output, 'SHA256SUMS'),
  `${await assetHash(installer)}  lume-Setup-x64.exe\n${await assetHash(join(output, 'lume-Runtime-win32-x64.tar.gz'))}  lume-Runtime-win32-x64.tar.gz\n`,
);
console.log(`Windows installer ready: ${installer}`);

const guest = join(output, 'lume-Runtime-win32-x64.tar.gz');
await writeFile(
  join(output, 'release-win32-x64.json'),
  JSON.stringify(
    {
      version: configuration.version,
      source: configuration.nodBuild.source,
      platform: 'win32-x64',
      ...(updateSourceUrl ? { updateSourceUrl } : {}),
      ...(updateManifestUrl ? { updateManifestUrl } : {}),
      signing: { mode: signed ? 'artifact-signing' : 'unsigned' },
      installer: {
        file: 'lume-Setup-x64.exe',
        bytes: (await stat(installer)).size,
        sha256: await assetHash(installer),
      },
      runtime: {
        file: 'lume-Runtime-win32-x64.tar.gz',
        bytes: (await stat(guest)).size,
        sha256: await assetHash(guest),
      },
      patch: {
        index: {
          file: patchIndexName,
          bytes: (await stat(join(output, patchIndexName))).size,
          sha256: await assetHash(join(output, patchIndexName)),
        },
        blob: {
          file: patchBlobName,
          bytes: (await stat(join(output, patchBlobName))).size,
          sha256: await assetHash(join(output, patchBlobName)),
        },
      },
    },
    null,
    2,
  ) + '\n',
);
