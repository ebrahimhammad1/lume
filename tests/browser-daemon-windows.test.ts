import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { createAgentBrowserComputer } from '../src/providers/agent-browser/index.ts';
import {
  DaemonTransportError,
  daemonAddressFor,
  daemonFiles,
  existingDaemonCommand,
} from '../src/providers/agent-browser/screens.ts';

/* A daemon the way Windows runs it: TCP loopback, newline-delimited JSON, its port written to
   <session>.port beside the pid instead of a socket file (agent-browser cli/src/native/daemon.rs:
   "On Unix the daemon listens on a Unix domain socket; on Windows it uses TCP, so there is no .sock
   file - only a .port file written by the server"). */
async function tcpDaemon(
  dir: string,
  session: string,
  reply: (command: Record<string, unknown>) => Record<string, unknown>,
) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let received = '';
    socket.on('data', (chunk: string) => {
      received += chunk;
      for (let end = received.indexOf('\n'); end >= 0; end = received.indexOf('\n')) {
        const line = received.slice(0, end);
        received = received.slice(end + 1);
        if (!line.trim()) continue;
        const command = JSON.parse(line) as Record<string, unknown>;
        if (command.action === 'close') void rm(resolve(dir, `${session}.port`), { force: true });
        socket.write(`${JSON.stringify({ success: true, data: reply(command) })}\n`);
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  await writeFile(resolve(dir, `${session}.port`), String(port));
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

test('a daemon address is the socket path on Unix and the port it wrote on Windows', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'lume-daemon-address-'));
  try {
    assert.equal(await daemonAddressFor(dir, 'session-a', 'linux'), resolve(dir, 'session-a.sock'));
    assert.equal(await daemonAddressFor(dir, 'session-a', 'darwin'), resolve(dir, 'session-a.sock'));
    await assert.rejects(
      () => daemonAddressFor(dir, 'session-a', 'win32'),
      (error: unknown) => error instanceof DaemonTransportError && error.kind === 'socket_error',
    );
    await writeFile(resolve(dir, 'session-a.port'), '51234\n');
    assert.equal(await daemonAddressFor(dir, 'session-a', 'win32'), 'tcp://127.0.0.1:51234');
    assert.deepEqual(daemonFiles(dir, 'session-a', 'win32'), {
      address: resolve(dir, 'session-a.port'),
      pid: resolve(dir, 'session-a.pid'),
    });
    assert.deepEqual(daemonFiles(dir, 'session-a', 'linux'), {
      address: resolve(dir, 'session-a.sock'),
      pid: resolve(dir, 'session-a.pid'),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a command reaches a daemon that answers on TCP loopback', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'lume-daemon-tcp-'));
  const daemon = await tcpDaemon(dir, 'session-b', (command) =>
    command.action === 'url' ? { url: 'https://example.com/' } : { snapshot: 'Example Domain' },
  );
  try {
    const address = await daemonAddressFor(dir, 'session-b', 'win32');
    assert.equal(address, `tcp://127.0.0.1:${daemon.port}`);
    assert.deepEqual(await existingDaemonCommand(address, { action: 'url' }), {
      url: 'https://example.com/',
    });
    assert.deepEqual(await existingDaemonCommand(address, { action: 'snapshot' }), {
      snapshot: 'Example Domain',
    });
  } finally {
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* The -17 failure on Windows, reproduced: the address Lume used to build was always
   <socketDir>/<session>.sock, and a Windows daemon leaves no such file, so every command after the
   page opened died as a transport error and the session was torn down. */
test('a socket path cannot reach a Windows daemon, and the port it wrote can', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'lume-daemon-windows-'));
  const daemon = await tcpDaemon(dir, 'session-c', () => ({ url: 'https://example.com/' }));
  try {
    await assert.rejects(
      () => existingDaemonCommand(resolve(dir, 'session-c.sock'), { action: 'url' }),
      (error: unknown) => error instanceof DaemonTransportError,
    );
    assert.deepEqual(
      await existingDaemonCommand(await daemonAddressFor(dir, 'session-c', 'win32'), {
        action: 'url',
      }),
      { url: 'https://example.com/' },
    );
  } finally {
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('on Windows a page opens and is read back through the port the daemon wrote', async () => {
  const dataRoot = await mkdtemp(resolve(tmpdir(), 'lume-daemon-open-'));
  const sessionDir = resolve(dataRoot, 'daemon');
  await rm(sessionDir, { recursive: true, force: true });
  const { mkdir } = await import('node:fs/promises');
  await mkdir(sessionDir, { recursive: true });
  let daemon: Awaited<ReturnType<typeof tcpDaemon>> | undefined;
  const commands: string[] = [];
  const computer = createAgentBrowserComputer({
    dataRoot,
    platform: 'win32',
    headless: true,
    sandbox: false,
    run: async (_executable: string, args: string[]) => {
      const session = args[args.indexOf('--session') + 1];
      const namespace = args[args.indexOf('--namespace') + 1];
      if (args.includes('info'))
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            success: true,
            data: { active: true, namespace, session, socketDir: sessionDir },
          }),
        };
      if (args.includes('open')) {
        daemon ??= await tcpDaemon(sessionDir, session, (command) => {
          commands.push(String(command.action));
          return command.action === 'url'
            ? { url: 'https://example.com/' }
            : { snapshot: 'Page (0-14 of 14 characters):\nExample Domain', refs: {} };
        });
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            success: true,
            data: { url: 'https://example.com/', title: 'Example Domain' },
          }),
        };
      }
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ success: true, data: {} }) };
    },
  });
  try {
    const opened = await computer.act('thread-a', { action: 'open', url: 'https://example.com' });
    assert.equal(opened.url, 'https://example.com/');
    assert.match(opened.text, /Example Domain/);
    assert.doesNotMatch(opened.text, /could not be read yet/);
    const read = await computer.act('thread-a', { action: 'snapshot' });
    assert.match(read.text, /Example Domain/);
    assert.ok(commands.includes('url'), 'the daemon was asked for the page address');
    assert.ok(commands.includes('snapshot'), 'the daemon was asked for the page');
  } finally {
    await computer.close('thread-a').catch(() => undefined);
    await daemon?.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
