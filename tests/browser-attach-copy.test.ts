import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createChromeAttach } from '../src/providers/agent-browser/network.ts';

/* A browser answering on its debugging port the way Chrome does. */
async function cdpServer() {
  const server = createServer((request, response) => {
    if (request.url !== '/json/version') return void response.writeHead(404).end();
    const port = (server.address() as AddressInfo).port;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fixture` }),
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/* A port that was written down by a browser that is no longer there. */
async function deadPort() {
  const server = await cdpServer();
  await server.close();
  return server.port;
}

async function fakeChrome(root: string, body: string) {
  const path = join(root, 'chrome.exe');
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

async function profileRoot(root: string) {
  const source = join(root, 'source-profile');
  await mkdir(join(source, 'Default'), { recursive: true });
  await writeFile(join(source, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' } }));
  return source;
}

test('a copy left running by an earlier Lume is used as it is, without a second Chrome', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lume-copy-live-'));
  const cdp = await cdpServer();
  const launchRoot = join(root, 'chrome-launch');
  const copy = join(launchRoot, 'profile-copy');
  await mkdir(copy, { recursive: true });
  await writeFile(join(copy, 'DevToolsActivePort'), `${cdp.port}\n/devtools/browser/fixture`);
  const marker = join(root, 'launched');
  const executable = await fakeChrome(root, `echo run >> ${marker}\nexit 0`);
  const attach = createChromeAttach({
    env: { NOD_CHROME_EXECUTABLE: executable },
    platform: 'linux',
    launchRoot,
  });
  try {
    const status = await attach.status();
    assert.equal(status.available, true);
    assert.equal(status.connected, true);
    assert.equal(status.copied, true);
    assert.equal(status.port, cdp.port);
    assert.equal(status.userDataDir, copy);
    assert.equal(await attach.endpoint(), `ws://127.0.0.1:${cdp.port}/devtools/browser/fixture`);
    await assert.rejects(stat(marker), 'nothing was launched on a copy that answers');
  } finally {
    await cdp.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a copy that left a dead port is cleared, and a launch that stops fails fast', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lume-copy-handoff-'));
  const launchRoot = join(root, 'chrome-launch');
  const copy = join(launchRoot, 'profile-copy');
  await mkdir(copy, { recursive: true });
  const dead = await deadPort();
  await writeFile(join(copy, 'DevToolsActivePort'), `${dead}\n/devtools/browser/gone`);
  await writeFile(join(launchRoot, 'profile-copy.pid'), '999999');
  const marker = join(root, 'launched');
  const args = join(root, 'args');
  const executable = await fakeChrome(
    root,
    `echo run >> ${marker}\nprintf '%s\\n' "$@" > ${args}\necho "Opening in existing browser session." >&2\nexit 0`,
  );
  const attach = createChromeAttach({
    env: { NOD_CHROME_EXECUTABLE: executable, NOD_CHROME_USER_DATA_DIR: await profileRoot(root) },
    platform: 'linux',
    launchRoot,
  });
  try {
    const started = Date.now();
    await assert.rejects(
      () => attach.endpoint(),
      (error: Error) => {
        assert.match(error.message, /did not answer on its debugging port/);
        assert.match(error.message, /Chrome said: .*Opening in existing browser session/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 30_000, 'a launch that stops is not waited on for a minute');
    assert.equal((await stat(marker)).isFile(), true, 'a launch was attempted');
    /* Chrome chooses the port and writes it down, which is the only record of it that outlives the
       engine process. */
    assert.match(await readFile(args, 'utf8'), /--remote-debugging-port=0/);
    await assert.rejects(stat(join(copy, 'DevToolsActivePort')), 'the dead port file was cleared');
    /* The dead pid is not left behind as the record of the copy. */
    const recorded = await readFile(join(launchRoot, 'profile-copy.pid'), 'utf8').catch(() => '');
    assert.notEqual(recorded.trim(), '999999');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a copy an earlier engine started, holding the folder without answering, is ended first', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lume-copy-stale-'));
  const launchRoot = join(root, 'chrome-launch');
  const copy = join(launchRoot, 'profile-copy');
  await mkdir(copy, { recursive: true });
  const dead = await deadPort();
  await writeFile(join(copy, 'DevToolsActivePort'), `${dead}\n/devtools/browser/gone`);
  /* A process that holds the folder, started the way Lume starts its copy: its command line names
     the folder, and its pid is the one Lume wrote down. */
  const holder = spawn('bash', ['-c', 'sleep 60; :', 'bash', `--user-data-dir=${copy}`], {
    stdio: 'ignore',
  });
  await new Promise((done) => setTimeout(done, 300));
  /* The record belongs to another engine's launch, so the pid it names is not the one holding the
     folder: the holder is found by the folder on its own command line. */
  await writeFile(join(launchRoot, 'profile-copy.pid'), '999999');
  const marker = join(root, 'launched');
  const executable = await fakeChrome(root, `echo run >> ${marker}\nexit 0`);
  const attach = createChromeAttach({
    env: { NOD_CHROME_EXECUTABLE: executable, NOD_CHROME_USER_DATA_DIR: await profileRoot(root) },
    platform: 'linux',
    launchRoot,
  });
  try {
    await attach.endpoint().catch(() => undefined);
    assert.equal((await stat(marker)).isFile(), true, 'a launch was attempted');
    assert.throws(
      () => process.kill(holder.pid!, 0),
      'the copy that could not be talked to was ended even though the pid file named another process',
    );
  } finally {
    try {
      process.kill(holder.pid!, 'SIGKILL');
    } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test('a launch that stops takes the port file it wrote with it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lume-copy-exit-'));
  const launchRoot = join(root, 'chrome-launch');
  const copy = join(launchRoot, 'profile-copy');
  await mkdir(copy, { recursive: true });
  const dead = await deadPort();
  const executable = await fakeChrome(
    root,
    `printf '%s\\n%s\\n' '${dead}' /devtools/browser/gone > '${copy}/DevToolsActivePort'\nexit 0`,
  );
  const attach = createChromeAttach({
    env: { NOD_CHROME_EXECUTABLE: executable, NOD_CHROME_USER_DATA_DIR: await profileRoot(root) },
    platform: 'linux',
    launchRoot,
  });
  try {
    await attach.endpoint().catch(() => undefined);
    assert.equal((await stat(join(copy, 'DevToolsActivePort')).catch(() => undefined))?.isFile(), undefined);
    await new Promise((done) => setTimeout(done, 1000));
    assert.equal(
      (await stat(join(copy, 'DevToolsActivePort')).catch(() => undefined))?.isFile(),
      undefined,
      'the port a browser that stopped wrote is removed',
    );
    assert.equal(
      (await stat(join(launchRoot, 'profile-copy.pid')).catch(() => undefined))?.isFile(),
      undefined,
      'and the record of its pid with it',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the last line Chrome wrote is read in the code page it wrote in', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lume-copy-log-'));
  const launchRoot = join(root, 'chrome-launch');
  const copy = join(launchRoot, 'profile-copy');
  await mkdir(copy, { recursive: true });
  /* Chrome's own words in the code page an Arabic Windows hands it, which is not UTF-8. */
  const executable = await fakeChrome(root, `printf '\\312\\332\\320\\321\\n' >&2\nexit 0`);
  const attach = createChromeAttach({
    env: { NOD_CHROME_EXECUTABLE: executable, NOD_CHROME_USER_DATA_DIR: await profileRoot(root) },
    platform: 'linux',
    launchRoot,
  });
  try {
    await assert.rejects(
      () => attach.endpoint(),
      (error: Error) => {
        assert.match(error.message, /Chrome said: .*\u062a\u0639\u0630\u0631/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
