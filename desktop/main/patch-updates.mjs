import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

/*
 * Small patch releases for Lume.
 *
 * A patch is a list of files under resources/engine or resources/app, each with the size and
 * sha256 it must have when downloaded and the size and sha256 it must already have on disk. The
 * second half is what keeps a patch from landing on a build it was not made for: if the installed
 * file is not exactly the one the patch was built against, nothing is replaced.
 *
 * Nothing here runs on its own. The main process decides when to check and when to install; this
 * module only fetches, verifies, replaces and rolls back, and reports a status the window can show.
 */

export const PATCH_MANIFEST_URL =
  'https://github.com/ebrahimhammad1/lume-downloads/releases/download/patches/manifest.json';

/* A patch may only write inside these two trees of the install. Anything else is refused before a
   byte is downloaded. */
const ALLOWED_ROOTS = ['resources/engine/', 'resources/app/'];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
/* No manifest published yet is not a failure: it means there is nothing to install. */
const missing = (error) => error?.status === 404;
const failure = (phase, error) => ({
  phase,
  message: error instanceof Error ? error.message : String(error),
});

function relativePath(entry) {
  const path = String(entry?.path ?? '').replaceAll('\\', '/');
  if (!path || path.startsWith('/') || path.includes('..')) return undefined;
  if (!ALLOWED_ROOTS.some((root) => path.startsWith(root))) return undefined;
  return path;
}

function fileEntry(value) {
  const size = Number(value?.size);
  const hash = String(value?.sha256 ?? '');
  if (!Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
  return { size, sha256: hash };
}

/* The manifest is untrusted input from the network. Anything malformed rejects the whole patch
   rather than installing the part that happened to parse. */
export function parseManifest(value) {
  if (!value || typeof value !== 'object') throw new Error('The update manifest is not readable.');
  const version = String(value.version ?? '');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(version)) throw new Error('The update has no version.');
  const notes = typeof value.notes === 'string' ? value.notes.slice(0, 2000) : '';
  if (!Array.isArray(value.entries) || value.entries.length === 0)
    throw new Error('The update names no files.');
  if (value.entries.length > 50) throw new Error('The update names too many files.');
  const entries = value.entries.map((entry) => {
    const path = relativePath(entry);
    const to = fileEntry(entry);
    const from = fileEntry(entry?.from);
    if (!path) throw new Error('The update names a file outside the app.');
    if (!to) throw new Error(`The update has no checksum for ${path}.`);
    if (!from) throw new Error(`The update does not say what ${path} should be now.`);
    const reload = entry?.reload === 'engine' ? 'engine' : 'restart';
    return { path, to, from, reload };
  });
  return { version, notes, entries };
}

export function createPatchUpdater({
  appRoot,
  statePath,
  fetchText,
  fetchBinary,
  writeFile: write = writeFile,
  onStatus = () => {},
  now = () => new Date().toISOString(),
}) {
  let status = { phase: 'idle', files: [], total: 0, done: 0 };
  let inFlight = null;
  let installedVersion;

  const publish = (next) => {
    status = { ...status, ...next };
    onStatus(status);
    return status;
  };

  async function readInstalledVersion() {
    if (installedVersion !== undefined) return installedVersion;
    try {
      installedVersion = JSON.parse(await readFile(statePath, 'utf8')).version ?? null;
    } catch {
      installedVersion = null;
    }
    return installedVersion;
  }

  async function writeInstalledVersion(version) {
    installedVersion = version;
    await mkdir(dirname(statePath), { recursive: true });
    await write(statePath, JSON.stringify({ version, at: now() }));
  }

  async function check() {
    if (inFlight) return inFlight;
    publish({ phase: 'checking', failure: undefined });
    try {
      const manifest = parseManifest(JSON.parse(await fetchText(PATCH_MANIFEST_URL)));
      const installed = await readInstalledVersion();
      if (manifest.version === installed)
        return publish({ phase: 'idle', version: manifest.version, notes: '', files: [] });
      return publish({
        phase: 'available',
        version: manifest.version,
        notes: manifest.notes,
        files: manifest.entries.map((entry) => entry.path),
        total: manifest.entries.length,
        done: 0,
      });
    } catch (error) {
      if (missing(error)) return publish({ phase: 'idle', files: [], total: 0, done: 0 });
      return publish({ phase: 'failed', failure: failure('checking', error) });
    }
  }

  /* A second click while a patch is downloading or installing must not start it again: it joins
     the work already running and the window keeps showing that progress. */
  function install() {
    if (inFlight) return inFlight;
    inFlight = runInstall().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function runInstall() {
    let manifest;
    try {
      manifest = parseManifest(JSON.parse(await fetchText(PATCH_MANIFEST_URL)));
    } catch (error) {
      if (missing(error)) return publish({ phase: 'idle', files: [], total: 0, done: 0 });
      return publish({ phase: 'failed', failure: failure('downloading', error) });
    }
    const installed = await readInstalledVersion();
    if (manifest.version === installed)
      return publish({ phase: 'idle', version: manifest.version, files: [], total: 0, done: 0 });

    const targets = manifest.entries.map((entry) => ({
      entry,
      path: resolve(appRoot, entry.path.split('/').join(sep)),
    }));
    for (const target of targets)
      if (!target.path.startsWith(resolve(appRoot) + sep))
        return publish({
          phase: 'failed',
          failure: failure('applying', new Error('Unsafe path.')),
        });

    publish({
      phase: 'downloading',
      version: manifest.version,
      notes: manifest.notes,
      files: manifest.entries.map((entry) => entry.path),
      total: targets.length,
      done: 0,
      failure: undefined,
    });

    /* Every installed file must be the one this patch was built against. One mismatch and the
       patch does not apply at all. */
    for (const target of targets) {
      let current;
      try {
        current = await readFile(target.path);
      } catch {
        return publish({
          phase: 'failed',
          failure: failure('applying', new Error(`${target.entry.path} is missing.`)),
        });
      }
      if (current.length !== target.entry.from.size || sha256(current) !== target.entry.from.sha256)
        return publish({
          phase: 'failed',
          failure: failure(
            'applying',
            new Error(`${target.entry.path} is not the version this update was built for.`),
          ),
        });
    }

    const downloaded = [];
    for (const [index, target] of targets.entries()) {
      let bytes;
      try {
        bytes = await fetchBinary(
          new URL(
            target.entry.path.split('/').pop(),
            PATCH_MANIFEST_URL.slice(0, PATCH_MANIFEST_URL.lastIndexOf('/') + 1),
          ).href,
        );
      } catch (error) {
        return publish({ phase: 'failed', failure: failure('downloading', error) });
      }
      if (bytes.length !== target.entry.to.size || sha256(bytes) !== target.entry.to.sha256)
        return publish({
          phase: 'failed',
          failure: failure(
            'downloading',
            new Error(`${target.entry.path} did not download correctly.`),
          ),
        });
      downloaded.push({ target, bytes });
      publish({ phase: 'downloading', done: index + 1 });
    }

    publish({ phase: 'applying' });
    const written = [];
    try {
      for (const { target, bytes } of downloaded) {
        const backup = `${target.path}.bak`;
        if (!(await stat(backup).catch(() => undefined))) await copyFile(target.path, backup);
        const temporary = `${target.path}.${process.pid}.new`;
        await writeFile(temporary, bytes);
        await rename(temporary, target.path);
        written.push(target);
      }
      await writeInstalledVersion(manifest.version);
    } catch (error) {
      for (const target of written.reverse())
        await copyFile(`${target.path}.bak`, target.path).catch(() => {});
      return publish({ phase: 'failed', failure: failure('applying', error) });
    }

    /* Nothing reloads yet: the engine keeps the code it started with, so every patch needs a
       restart until the live reload has been tested on Windows. Saying so is better than a panel
       that claims an update is live while the old code is still running. */
    return publish({
      phase: 'installed',
      version: manifest.version,
      done: targets.length,
      restart: true,
    });
  }

  return {
    status: () => status,
    installedVersion: readInstalledVersion,
    check,
    install,
  };
}
