// Client side of the partial updater: work out which installed files differ from the new
// build, fetch only those from the published blob with Range requests, check every file's
// hash, and leave them staged for the apply step. Any problem throws or returns undefined, and
// the caller then falls back to the full installer.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';

const inflate = promisify(inflateRaw);
const hash = /^[a-f0-9]{64}$/;
// Two changed files closer than this are fetched as one range, to keep the request count low.
const gapBytes = 256 * 1024;
const maxFiles = 200_000;
export const installedIndexFile = 'resources/lume-files.json';
export const patchFolder = 'patch';
export const patchPlanFile = 'patch.json';
export const patchFailedFile = 'patch-failed';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function safeRelativePath(path) {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length < 400 &&
    !path.startsWith('/') &&
    !/[\\:\0]/.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

export function parseIndex(text) {
  const index = JSON.parse(text);
  if (
    index?.format !== 1 ||
    !/^\d+\.\d+\.\d+$/.test(index.version) ||
    !Array.isArray(index.files) ||
    index.files.length < 1 ||
    index.files.length > maxFiles
  )
    throw new Error('The Lume patch index is invalid.');
  const seen = new Set();
  for (const file of index.files) {
    if (
      !safeRelativePath(file.path) ||
      seen.has(file.path.toLowerCase()) ||
      !hash.test(file.sha256) ||
      ![file.size, file.offset, file.length].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      file.length < 1
    )
      throw new Error('The Lume patch index is invalid.');
    seen.add(file.path.toLowerCase());
  }
  return index;
}

// Which files must be fetched, and which installed files the new build no longer has.
export async function planPatch({ index, installedIndex, root, stat: statFile = stat }) {
  const old = new Map((installedIndex?.files ?? []).map((file) => [file.path, file]));
  const changed = [];
  for (const file of index.files) {
    const known = old.get(file.path);
    if (known?.sha256 === file.sha256 && known.size === file.size) {
      const disk = await statFile(join(root, ...file.path.split('/'))).catch(() => undefined);
      if (disk?.isFile() && disk.size === file.size) continue;
    }
    changed.push(file);
  }
  const next = new Set(index.files.map((file) => file.path));
  const removed = [...old.keys()].filter((path) => !next.has(path));
  return { changed, removed, bytes: changed.reduce((sum, file) => sum + file.length, 0) };
}

export function mergeRanges(files) {
  const sorted = [...files].sort((a, b) => a.offset - b.offset);
  const ranges = [];
  for (const file of sorted) {
    const last = ranges.at(-1);
    if (last && file.offset - last.end <= gapBytes) {
      last.end = Math.max(last.end, file.offset + file.length);
      last.files.push(file);
    } else ranges.push({ start: file.offset, end: file.offset + file.length, files: [file] });
  }
  return ranges;
}

async function fetchRange(url, start, end, { fetch: request = fetch, signal }) {
  const response = await request(url, {
    headers: { Range: `bytes=${start}-${end - 1}` },
    signal,
  });
  if (response.status !== 206)
    throw new Error('The update host does not support partial downloads.');
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length !== end - start) throw new Error('A partial download had the wrong length.');
  return data;
}

async function fetchText(url, bytes, digest, { fetch: request = fetch, signal }) {
  const response = await request(url, { signal });
  if (!response.ok) throw new Error('The patch index could not be downloaded.');
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length !== bytes || sha256(data) !== digest)
    throw new Error('The patch index failed its integrity check.');
  return data.toString('utf8');
}

// Returns the staged patch folder's plan, or undefined when a patch is not worth it.
export async function stagePatch(
  candidate,
  {
    target,
    installRoot,
    fetch: request = fetch,
    signal,
    onProgress = () => {},
    unsigned = async () => [],
  },
) {
  const patch = candidate.patch;
  if (!patch) return undefined;
  const installedPath = join(installRoot, ...installedIndexFile.split('/'));
  let installedIndex;
  try {
    installedIndex = parseIndex(await readFile(installedPath, 'utf8'));
  } catch {
    // An installed copy without an index (an older build) cannot be compared file by file.
    return undefined;
  }
  const index = parseIndex(
    await fetchText(patch.index.url, patch.index.bytes, patch.index.sha256, {
      fetch: request,
      signal,
    }),
  );
  if (index.version !== candidate.version)
    throw new Error('The Lume patch index is for another version.');
  const plan = await planPatch({ index, installedIndex, root: installRoot });
  // A patch that is most of the installer saves nothing and has more ways to fail.
  if (plan.bytes >= candidate.installer.bytes * 0.7) return undefined;
  const folder = join(target, patchFolder);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const ranges = mergeRanges(plan.changed);
  let done = 0;
  for (const range of ranges) {
    signal?.throwIfAborted();
    const data = await fetchRange(patch.blob.url, range.start, range.end, {
      fetch: request,
      signal,
    });
    for (const file of range.files) {
      const raw = await inflate(
        data.subarray(file.offset - range.start, file.offset - range.start + file.length),
      );
      if (raw.length !== file.size || sha256(raw) !== file.sha256)
        throw new Error('A patched file failed its integrity check.');
      const path = join(folder, ...file.path.split('/'));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, raw);
    }
    done += range.end - range.start;
    onProgress(plan.bytes ? Math.min(1, done / plan.bytes) : 1);
  }
  const code = plan.changed
    .filter((file) => /\.(exe|dll|node)$/i.test(file.path))
    .map((file) => join(folder, ...file.path.split('/')));
  if (code.length && (await unsigned(code)).length)
    throw new Error('A patched file is not signed by the Lume publisher.');
  await writeFile(
    join(target, patchPlanFile),
    JSON.stringify({
      version: candidate.version,
      files: plan.changed.map(({ path, sha256, size }) => ({ path, sha256, size })),
      removed: plan.removed,
      indexSha256: patch.index.sha256,
    }),
  );
  await writeFile(join(target, 'files.json'), JSON.stringify(index) + '\n');
  return { files: plan.changed.length, removed: plan.removed.length, bytes: plan.bytes };
}
