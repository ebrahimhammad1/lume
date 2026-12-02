import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  writePatchAssets,
  patchBlobName,
  patchIndexName,
} from '../scripts/windows-patch-build.mjs';
import {
  mergeRanges,
  parseIndex,
  planPatch,
  safeRelativePath,
  stagePatch,
} from '../runtime/windows-patch.mjs';
import { patchScript, windowsInstallCommand } from '../main/windows-update.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');

async function app(root, files) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

// A host that serves a folder and honours Range, as a release asset host does.
async function host(folder, { ranges = true } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const data = await readFile(join(folder, decodeURIComponent(request.url.slice(1)))).catch(
      () => null,
    );
    if (!data) return response.writeHead(404).end();
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    requests.push(request.headers.range ?? 'full');
    if (range && ranges) {
      const [start, end] = [Number(range[1]), Number(range[2])];
      response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${data.length}` });
      return response.end(data.subarray(start, end + 1));
    }
    response.writeHead(200).end(data);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}/`,
    requests,
    close: () => server.close(),
  };
}

async function scenario(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'patch-'));
  const oldApp = join(dir, 'old');
  const newApp = join(dir, 'new');
  const out = join(dir, 'out');
  const installed = join(dir, 'installed');
  await mkdir(out, { recursive: true });
  const big = 'x'.repeat(400_000);
  const common = {
    'lume.exe': big,
    'resources/engine/a.js': 'same a',
    'resources/app/package.json': '{"version":"2.0.1"}',
  };
  await app(oldApp, {
    ...common,
    'resources/engine/old-only.js': 'gone',
    'resources/engine/b.js': 'old b',
  });
  await app(newApp, {
    ...common,
    'resources/app/package.json': '{"version":"2.0.2"}',
    'resources/engine/b.js': 'new b',
    'resources/engine/c.js': 'added c',
  });
  const oldOut = join(dir, 'oldout');
  await mkdir(oldOut);
  await writePatchAssets(oldApp, oldOut, { version: '2.0.1' });
  await writePatchAssets(newApp, out, { version: '2.0.2' });
  // The installer lays down the old app plus its embedded index.
  await app(installed, {});
  await mkdir(installed, { recursive: true });
  const { cp } = await import('node:fs/promises');
  await cp(oldApp, installed, { recursive: true });
  const served = await host(out, options);
  const indexBytes = await readFile(join(out, patchIndexName));
  const blobBytes = (await stat(join(out, patchBlobName))).size;
  const candidate = {
    version: '2.0.2',
    installer: { bytes: 5_000_000 },
    patch: {
      index: {
        url: `${served.base}${patchIndexName}`,
        bytes: indexBytes.length,
        sha256: sha(indexBytes),
      },
      blob: { url: `${served.base}${patchBlobName}`, bytes: blobBytes },
    },
  };
  return { dir, installed, out, served, candidate, target: join(dir, 'target') };
}

test('the index lists every file with a hash and a byte range', async () => {
  const s = await scenario();
  try {
    const index = parseIndex(await readFile(join(s.out, patchIndexName), 'utf8'));
    assert.equal(index.files.length, 5);
    assert.ok(index.files.every((f) => f.length > 0 && f.sha256.length === 64));
  } finally {
    s.served.close();
    await rm(s.dir, { recursive: true, force: true });
  }
});

test('a patch fetches only the changed files and plans the removals', async () => {
  const s = await scenario();
  try {
    await mkdir(s.target, { recursive: true });
    const result = await stagePatch(s.candidate, { target: s.target, installRoot: s.installed });
    assert.equal(result.files, 3); // package.json, b.js, c.js
    assert.equal(result.removed, 1);
    const plan = JSON.parse(await readFile(join(s.target, 'patch.json'), 'utf8'));
    assert.deepEqual(plan.removed, ['resources/engine/old-only.js']);
    assert.deepEqual(plan.files.map((f) => f.path).sort(), [
      'resources/app/package.json',
      'resources/engine/b.js',
      'resources/engine/c.js',
    ]);
    assert.equal(await readFile(join(s.target, 'patch/resources/engine/b.js'), 'utf8'), 'new b');
    assert.equal(await readFile(join(s.target, 'patch/resources/engine/c.js'), 'utf8'), 'added c');
    // The 400 kB unchanged file is never requested: the downloaded bytes stay small.
    assert.ok(result.bytes < 2000, `patch bytes ${result.bytes}`);
    assert.ok(s.served.requests.length >= 1);
  } finally {
    s.served.close();
    await rm(s.dir, { recursive: true, force: true });
  }
});

test('a host without Range support makes the patch fail so the full installer is used', async () => {
  const s = await scenario({ ranges: false });
  try {
    await mkdir(s.target, { recursive: true });
    await assert.rejects(
      () => stagePatch(s.candidate, { target: s.target, installRoot: s.installed }),
      /partial downloads/,
    );
  } finally {
    s.served.close();
    await rm(s.dir, { recursive: true, force: true });
  }
});

test('a tampered index or blob is rejected', async () => {
  const s = await scenario();
  try {
    await mkdir(s.target, { recursive: true });
    await assert.rejects(
      () =>
        stagePatch(
          {
            ...s.candidate,
            patch: {
              ...s.candidate.patch,
              index: { ...s.candidate.patch.index, sha256: '0'.repeat(64) },
            },
          },
          { target: s.target, installRoot: s.installed },
        ),
      /integrity/,
    );
    const blob = join(s.out, patchBlobName);
    const bytes = await readFile(blob);
    bytes.fill(0, 0, bytes.length); // corrupt the data under the hashes
    await writeFile(blob, bytes);
    await assert.rejects(() =>
      stagePatch(s.candidate, { target: s.target, installRoot: s.installed }),
    );
  } finally {
    s.served.close();
    await rm(s.dir, { recursive: true, force: true });
  }
});

test('no patch when the installed copy has no index or the patch is nearly the whole installer', async () => {
  const s = await scenario();
  try {
    await mkdir(s.target, { recursive: true });
    assert.equal(
      await stagePatch(
        { ...s.candidate, installer: { bytes: 40 } },
        { target: s.target, installRoot: s.installed },
      ),
      undefined,
    );
    await rm(join(s.installed, 'resources/lume-files.json'));
    assert.equal(
      await stagePatch(s.candidate, { target: s.target, installRoot: s.installed }),
      undefined,
    );
    assert.equal(
      await stagePatch(
        { ...s.candidate, patch: undefined },
        { target: s.target, installRoot: s.installed },
      ),
      undefined,
    );
  } finally {
    s.served.close();
    await rm(s.dir, { recursive: true, force: true });
  }
});

test('planPatch treats a missing or resized file as changed', async () => {
  const index = {
    files: [
      { path: 'a', size: 1, sha256: 'a'.repeat(64) },
      { path: 'b', size: 1, sha256: 'b'.repeat(64) },
    ],
  };
  const old = { files: index.files };
  const dir = await mkdtemp(join(tmpdir(), 'plan-'));
  try {
    await writeFile(join(dir, 'a'), 'x');
    const plan = await planPatch({ index, installedIndex: old, root: dir });
    assert.deepEqual(
      plan.changed.map((f) => f.path),
      ['b'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ranges merge when files sit close together', () => {
  const merged = mergeRanges([
    { offset: 0, length: 10 },
    { offset: 20, length: 10 },
    { offset: 10_000_000, length: 5 },
  ]);
  assert.equal(merged.length, 2);
  assert.deepEqual([merged[0].start, merged[0].end], [0, 30]);
});

test('paths that could escape the install folder are refused', () => {
  for (const path of ['../x', '/x', 'a/../b', 'a\\b', 'C:x', '', 'a//b'])
    assert.equal(safeRelativePath(path), false, path);
  assert.equal(safeRelativePath('resources/app/package.json'), true);
});

test('the apply step backs up what it replaces and rolls back on failure', () => {
  assert.match(patchScript, /Move-Item/);
  assert.match(patchScript, /Get-FileHash/);
  assert.match(patchScript, /patch-failed/);
  assert.match(patchScript, /exit 1/);
  const patched = windowsInstallCommand({
    directory: 'C:\\u\\2.0.2',
    appPath: 'C:\\app\\lume.exe',
    pid: 1,
    patch: true,
  });
  const full = windowsInstallCommand({
    directory: 'C:\\u\\2.0.2',
    appPath: 'C:\\app\\lume.exe',
    pid: 1,
  });
  const decode = (c) => Buffer.from(c.args.at(-1), 'base64').toString('utf16le');
  assert.match(decode(patched), /patch\.json/);
  assert.match(decode(full), /lume-Setup-x64\.exe/);
});

test('the engine bundle ships every runtime file windows.mjs imports', async () => {
  const { readFile } = await import('node:fs/promises');
  const windows = await readFile(new URL('../runtime/windows.mjs', import.meta.url), 'utf8');
  const bundle = await readFile(new URL('../scripts/engine-source.mjs', import.meta.url), 'utf8');
  for (const [, file] of windows.matchAll(/from '\.\/([\w-]+\.mjs)'/g))
    assert.ok(bundle.includes(`desktop/runtime/${file}`), `${file} is imported but not bundled`);
});
