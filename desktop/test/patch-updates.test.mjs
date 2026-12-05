import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPatchUpdater, parseManifest } from '../main/patch-updates.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const before = Buffer.from('export const version = 1;\n');
const after = Buffer.from('export const version = 2;\n');

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lume-patch-'));
  const file = join(root, 'resources', 'engine', 'src', 'server', 'app.ts');
  await mkdir(join(root, 'resources', 'engine', 'src', 'server'), { recursive: true });
  await writeFile(file, before);
  const manifest = {
    version: '2026.12.05-1',
    notes: 'Keeps sign-ins.',
    entries: [
      {
        path: 'resources/engine/src/server/app.ts',
        size: after.length,
        sha256: sha256(after),
        from: { size: before.length, sha256: sha256(before) },
        reload: 'engine',
      },
    ],
  };
  return { root, file, manifest, statePath: join(root, 'state.json') };
}

function updater(f, { manifest, bytes = after, onStatus } = {}) {
  const calls = { text: 0, binary: 0 };
  const instance = createPatchUpdater({
    appRoot: f.root,
    statePath: f.statePath,
    fetchText: async () => {
      calls.text += 1;
      return JSON.stringify(manifest ?? f.manifest);
    },
    fetchBinary: async () => {
      calls.binary += 1;
      return bytes;
    },
    onStatus,
  });
  return { instance, calls };
}

test('a patch installs the new file, keeps a backup, and records the version', async () => {
  const f = await fixture();
  try {
    const { instance } = updater(f);
    assert.equal((await instance.check()).phase, 'available');
    const status = await instance.install();
    assert.equal(status.phase, 'installed');
    assert.deepEqual(await readFile(f.file), after);
    assert.deepEqual(await readFile(`${f.file}.bak`), before);
    assert.equal(await instance.installedVersion(), '2026.12.05-1');
    assert.equal((await instance.check()).phase, 'idle');
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('a file that is not the version the patch was built for is left alone', async () => {
  const f = await fixture();
  try {
    await writeFile(f.file, Buffer.from('something else entirely\n'));
    const { instance } = updater(f);
    const status = await instance.install();
    assert.equal(status.phase, 'failed');
    assert.match(status.failure.message, /not the version this update was built for/);
    assert.equal(
      (await readFile(f.file, 'utf8')).includes('something else entirely'),
      true,
      'the installed file must not be touched',
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('a download that does not match its checksum replaces nothing', async () => {
  const f = await fixture();
  try {
    const { instance } = updater(f, { bytes: Buffer.from('tampered\n') });
    const status = await instance.install();
    assert.equal(status.phase, 'failed');
    assert.match(status.failure.message, /did not download correctly/);
    assert.deepEqual(await readFile(f.file), before);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('a second install while one is running joins it instead of starting again', async () => {
  const f = await fixture();
  try {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const calls = { binary: 0 };
    const instance = createPatchUpdater({
      appRoot: f.root,
      statePath: f.statePath,
      fetchText: async () => JSON.stringify(f.manifest),
      fetchBinary: async () => {
        calls.binary += 1;
        await gate;
        return after;
      },
    });
    const first = instance.install();
    const second = instance.install();
    assert.equal(first, second, 'the second trigger must get the same work');
    release();
    assert.equal((await first).phase, 'installed');
    assert.equal(calls.binary, 1);
    assert.equal((await second).phase, 'installed');
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('the status a window shows never reports progress it has not made', async () => {
  const f = await fixture();
  try {
    const phases = [];
    const { instance } = updater(f, { onStatus: (status) => phases.push(status.phase) });
    await instance.install();
    assert.deepEqual(phases, ['downloading', 'downloading', 'applying', 'installed']);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test('a manifest that names a file outside the app is refused', () => {
  const base = {
    version: '1',
    entries: [
      {
        path: 'resources/engine/../../Windows/System32/x.dll',
        size: 1,
        sha256: sha256(Buffer.from('x')),
        from: { size: 1, sha256: sha256(Buffer.from('x')) },
      },
    ],
  };
  assert.throws(() => parseManifest(base), /outside the app/);
  assert.throws(
    () => parseManifest({ ...base, entries: [{ ...base.entries[0], path: 'C:/Windows/x.dll' }] }),
    /outside the app/,
  );
});

test('no manifest published yet is not an error', async () => {
  const f = await fixture();
  try {
    const instance = createPatchUpdater({
      appRoot: f.root,
      statePath: f.statePath,
      fetchText: async () => {
        throw Object.assign(new Error('The update server answered 404.'), { status: 404 });
      },
      fetchBinary: async () => {
        throw new Error('nothing to download');
      },
    });
    const status = await instance.check();
    assert.equal(status.phase, 'idle');
    assert.equal(status.failure, undefined);
    assert.equal((await instance.install()).phase, 'idle');
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
