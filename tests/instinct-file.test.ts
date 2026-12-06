/* File transfer: Instinct asks for a file from the shared folder, Lume stages it and the
   bridge uploads it. Binary is allowed here, unlike READ, and the owner approves each file. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import test from 'node:test';
import type { InstinctTransport } from '../src/ports/instinct-link.ts';
import { createInstinctLink } from '../src/server/instinct-link/link.ts';
import { createProjectFiles } from '../src/server/instinct-link/project-files.ts';
import { formatFrame, maxFrameBytes, parseFrame } from '../src/server/instinct-link/protocol.ts';

function mockTransport() {
  const sent: string[] = [];
  const listeners = new Set<(line: string) => void>();
  const transport: InstinctTransport = {
    send: async (line) => {
      sent.push(line);
    },
    onLine: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {},
  };
  return { transport, sent, receive: (line: string) => listeners.forEach((l) => l(line)) };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const idOf = (line: string) => parseFrame(line)!.id;
const signal = () => new AbortController().signal;

async function project() {
  const root = await mkdtemp(nodePath.join(tmpdir(), 'nod-file-'));
  const outside = await mkdtemp(nodePath.join(tmpdir(), 'nod-file-outside-'));
  await writeFile(nodePath.join(root, 'a.txt'), 'hello world');
  await writeFile(nodePath.join(outside, 'secret.txt'), 'outside');
  await writeFile(nodePath.join(root, '.env'), 'KEY=1');
  await mkdir(nodePath.join(root, 'sub'));
  await symlink(outside, nodePath.join(root, 'escape'));
  return { root, outside };
}

test('a file request stages the bytes and needs approval', async () => {
  const mock = mockTransport();
  const { root } = await project();
  const bytes = Buffer.from([0, 1, 2, 250, 251, 252]);
  await writeFile(nodePath.join(root, 'scan.bin'), bytes);
  let allow = false;
  const kinds: string[] = [];
  const files = await createProjectFiles({
    root,
    approve: async (request) => {
      kinds.push(request.kind);
      return allow;
    },
  });
  const link = createInstinctLink({ transport: mock.transport, files });
  const pending = link.ask('take the scan', signal());
  await tick();
  const id = idOf(mock.sent[0]!);

  mock.receive(`NOD#${id} FILE scan.bin`);
  await tick();
  assert.match(mock.sent[1]!, /DENIED The owner did not approve sending this file/);

  allow = true;
  mock.receive(`NOD#${id} FILE scan.bin`);
  await tick();
  const frame = parseFrame(mock.sent[2]!);
  assert.equal(frame!.kind, 'FILE');
  const staged = JSON.parse(frame!.payload) as { path: string; name: string; size: number };
  assert.equal(staged.name, 'scan.bin');
  assert.equal(staged.size, bytes.byteLength);
  assert.deepEqual([...(await readFile(staged.path))], [...bytes]);
  assert.deepEqual(kinds, ['file', 'file']);

  mock.receive(`NOD#${id} FILE ../escape/secret.txt`);
  await tick();
  assert.match(mock.sent[3]!, /DENIED .*outside the project folder/);
  mock.receive(`NOD#${id} FILE .env`);
  await tick();
  assert.match(mock.sent[4]!, /DENIED .*hidden/);
  mock.receive(`NOD#${id} FILE sub`);
  await tick();
  assert.match(mock.sent[5]!, /DENIED Name a file, not a folder/);

  mock.receive(`NOD#${id} TEXT done`);
  assert.equal(await pending, 'done');

  await link.close();
  await assert.rejects(readFile(staged.path));
});

test('FILE frames round trip and stay inside one frame', () => {
  const payload = JSON.stringify({ path: '/tmp/x/scan.bin', name: 'scan.bin', size: 6 });
  assert.deepEqual(parseFrame(formatFrame('0123abcd', 'FILE', payload)), {
    id: '0123abcd',
    kind: 'FILE',
    payload,
  });
  assert.ok(Buffer.byteLength(formatFrame('0123abcd', 'FILE', payload)) <= maxFrameBytes);
});
