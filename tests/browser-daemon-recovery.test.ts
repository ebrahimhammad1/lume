import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentBrowserComputer } from '../src/providers/agent-browser/index.ts';
import { DaemonTransportError } from '../src/providers/agent-browser/screens.ts';
import { liveDebuggerEndpoint } from '../src/providers/agent-browser/network.ts';
import { createBrowserFixture } from './browser-fixture.ts';
import { stagedLoginBrowser } from './login-fixture.ts';

/* A browser Lume is attached to comes and goes: it closes, it crashes, it comes back on the port
   it chose. The daemon used to be handed the address Lume remembered, so the next action after a
   restart could only fail to connect; and a session whose daemon stopped answering stayed marked
   expired, so nothing could open it again until Lume restarted. */

function portOf(server: Server) {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function liveBrowser(): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    if (request.url !== '/json/version') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        Browser: 'Chrome/144.0.0.0',
        webSocketDebuggerUrl: `ws://localhost:${portOf(server)}/devtools/browser/live-one`,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: portOf(server) };
}

test('the endpoint is read from the browser, on the loopback address that answered', async () => {
  const { server, port } = await liveBrowser();
  try {
    assert.equal(
      await liveDebuggerEndpoint(`http://127.0.0.1:${port}`),
      `ws://127.0.0.1:${port}/devtools/browser/live-one`,
    );
  } finally {
    server.close();
  }
});

test('a browser that answers nothing gives no endpoint at all', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = portOf(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(await liveDebuggerEndpoint(`http://127.0.0.1:${port}`, { attempts: 1 }), undefined);
  assert.equal(await liveDebuggerEndpoint('http://127.0.0.1:0', { attempts: 1 }), undefined);
});

test('the daemon is handed the endpoint the browser is on now', async () => {
  const { server, port } = await liveBrowser();
  const dataRoot = await mkdtemp(join(tmpdir(), 'nod-daemon-endpoint-'));
  const cdp: string[] = [];
  const computer = createAgentBrowserComputer({
    dataRoot,
    sandbox: false,
    headless: true,
    cdpUrl: `http://127.0.0.1:${port}`,
    run: async (_executable, args) => {
      const at = args.indexOf('--cdp');
      if (at >= 0) cdp.push(String(args[at + 1]));
      return { exitCode: 1, stderr: 'connection attempt failed', stdout: '' };
    },
  });
  try {
    await computer.act('endpoint', { action: 'open', url: 'https://example.com' }).catch(() => {});
    assert.deepEqual(cdp, [`ws://127.0.0.1:${port}/devtools/browser/live-one`]);
  } finally {
    server.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('an endpoint given as a function is asked for its address when the session starts', async () => {
  const { server, port } = await liveBrowser();
  const dataRoot = await mkdtemp(join(tmpdir(), 'nod-daemon-lazy-'));
  const cdp: string[] = [];
  let asked = 0;
  const computer = createAgentBrowserComputer({
    dataRoot,
    sandbox: false,
    headless: true,
    cdpUrl: async () => {
      asked += 1;
      return `http://127.0.0.1:${port}`;
    },
    run: async (_executable, args) => {
      const at = args.indexOf('--cdp');
      if (at >= 0) cdp.push(String(args[at + 1]));
      return { exitCode: 1, stderr: 'connection attempt failed', stdout: '' };
    },
  });
  try {
    await computer.act('lazy', { action: 'open', url: 'https://example.com' }).catch(() => {});
    assert.equal(asked, 1);
    assert.deepEqual(cdp, [`ws://127.0.0.1:${port}/devtools/browser/live-one`]);
  } finally {
    server.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("a daemon that answers nothing leaves its own words in the log", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'nod-daemon-stderr-'));
  const computer = createAgentBrowserComputer({
    dataRoot,
    sandbox: false,
    headless: true,
    run: async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'connection attempt failed: ECONNREFUSED 127.0.0.1:9222',
    }),
  });
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((value) => String(value)).join(' '));
  };
  try {
    await assert.rejects(computer.act('stderr', { action: 'open', url: 'https://example.com' }));
    const logged = lines.filter((line) => line.includes('browser_daemon_no_response'));
    assert.equal(logged.length >= 1, true);
    assert.equal(logged[0]!.includes('ECONNREFUSED 127.0.0.1:9222'), true);
  } finally {
    console.warn = original;
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('a daemon that stopped answering is replaced, not left failing the page', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-daemon-recovery-'));
  const fixture = stagedLoginBrowser();
  let dead = false;
  const computer = createBrowserFixture(
    {
      dataRoot: directory,
      run: async (executable, args, input) => fixture.run(executable, args, input),
      onDaemonCommand: () => {
        if (!dead) return;
        /* The daemon the socket belongs to is gone: the write reads back as nothing at all.
           The next daemon to answer is a new one, and it works. */
        dead = false;
        throw new DaemonTransportError('socket_closed');
      },
    },
    true,
  );
  try {
    const opened = await computer.act('recovery', {
      action: 'open',
      url: 'https://1.1.1.1/login',
    });
    assert.equal(opened.url, 'https://1.1.1.1/login');

    /* The remembered socket is a file nothing listens on. Opening the page again must not be
       handed to it: the dead socket is dropped and a new daemon answers. */
    dead = true;
    const again = await computer.act('recovery', {
      action: 'open',
      url: 'https://1.1.1.1/login',
    });
    assert.equal(again.url, 'https://1.1.1.1/login');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
