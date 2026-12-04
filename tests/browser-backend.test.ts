import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readBrowserBackend, writeBrowserBackend } from '../src/server/browser-backend.ts';
import { createSelectableBrowserComputer } from '../src/providers/kasmvnc-browser/index.ts';

test('the browser choice is remembered, and Lume is the default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lume-backend-'));
  assert.equal(await readBrowserBackend(root), 'lume');
  assert.equal(await writeBrowserBackend(root, 'kasm'), 'kasm');
  assert.equal(await readBrowserBackend(root), 'kasm');
  assert.deepEqual(JSON.parse(await readFile(join(root, 'browser-backend.json'), 'utf8')), {
    backend: 'kasm',
  });
  assert.equal(await writeBrowserBackend(root, 'lume'), 'lume');
  assert.equal(await readBrowserBackend(root), 'lume');
});

test('a stored file that makes no sense falls back to Lume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lume-backend-'));
  await writeBrowserBackend(root, 'kasm');
  await (await import('node:fs/promises')).writeFile(join(root, 'browser-backend.json'), 'not json');
  assert.equal(await readBrowserBackend(root), 'lume');
});

const computer = (name: string) => {
  const calls: string[] = [];
  const base = {
    name,
    calls,
    act: async () => ({ text: name, url: '' }),
  };
  return base as unknown as ReturnType<typeof createSelectableBrowserComputer> & { name: string };
};

test('the switch decides which browser a new session uses', async () => {
  const nod = computer('lume');
  const kasm = computer('kasm');
  let wanted: 'nod' | 'kasmvnc' = 'nod';
  let probeCalls = 0;
  const selected = createSelectableBrowserComputer({
    nod: nod as never,
    kasmvnc: kasm as never,
    probe: async () => {
      probeCalls += 1;
      return { ok: true as const };
    },
    preferred: async () => wanted,
  });
  assert.equal(await selected.act('thread-a', { action: 'snapshot' }).then((page) => page.text), 'lume');
  assert.equal(probeCalls, 0, 'the probe is not run when Lume is chosen');

  wanted = 'kasmvnc';
  assert.equal(await selected.act('thread-b', { action: 'snapshot' }).then((page) => page.text), 'kasm');
  assert.equal(probeCalls, 1);

  /* A session already under way keeps its browser even after the switch moves. */
  assert.equal(await selected.act('thread-a', { action: 'snapshot' }).then((page) => page.text), 'lume');
});

test('choosing the Kasm browser when it is not running falls back to Lume', async () => {
  const reasons: string[] = [];
  const selected = createSelectableBrowserComputer({
    nod: computer('lume') as never,
    kasmvnc: computer('kasm') as never,
    probe: async () => ({ ok: false as const, reason: 'not running' }),
    preferred: async () => 'kasmvnc',
    onFallback: (reason) => reasons.push(reason),
  });
  assert.equal(await selected.act('thread-c', { action: 'snapshot' }).then((page) => page.text), 'lume');
  assert.deepEqual(reasons, ['not running']);
});
