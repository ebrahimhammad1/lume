import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { browserSessionId } from '../src/providers/agent-browser/index.ts';
import { createBrowserFixture } from './browser-fixture.ts';
import { stagedLoginBrowser } from './login-fixture.ts';

/* Windows refuses to delete a file a running browser still holds, and Lume used to run that
   delete inside close, after it had already marked the session closed. One refused delete then
   left a session that answered "expired" to everything until the app was restarted, and every
   later open failed on the same delete. The delete is cleanup: it may be given up on, it may not
   close the session for good. */
test('a cache directory the system will not delete does not close the session for good', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-cache-busy-'));
  const fixture = stagedLoginBrowser();
  const sockets = join(directory, 'fixture-sockets');
  const profile = join(directory, 'runtime', 'profiles', 'fixture');
  const daemon = spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, AGENT_BROWSER_SESSION: browserSessionId('fixture') },
  });
  const display = Number(String((await once(daemon.stdout, 'data'))[0]).trim());
  const chrome = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', `--user-data-dir=${profile}`],
    { detached: true, stdio: 'ignore' },
  );
  const namespace = `sk-${createHash('sha256')
    .update(join(directory, 'runtime'))
    .digest('hex')
    .slice(0, 12)}`;
  const cacheRoot = join('/tmp/nod-browser-cache', namespace);
  const cache = join(cacheRoot, 'fixture');
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (executable, args, input) => fixture.run(executable, args, input),
  });
  try {
    await mkdir(sockets, { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(join(sockets, `${browserSessionId('fixture')}.pid`), String(daemon.pid));
    await symlink(`${hostname()}-${chrome.pid}`, join(profile, 'SingletonLock'));
    const opened = await computer.act('fixture', {
      action: 'open',
      url: 'https://1.1.1.1/login',
    });
    assert.equal(opened.url, 'https://1.1.1.1/login');

    /* The directory Chrome writes its cache into, and a parent that refuses the delete the way
       Windows does while the browser still holds a file in it. */
    await mkdir(join(cache, 'Default', 'Cache'), { recursive: true });
    await writeFile(join(cache, 'Default', 'Cache', 'journal.baj'), 'held');
    await chmod(cacheRoot, 0o500);

    await computer.close('fixture');
    await chmod(cacheRoot, 0o700);

    const reopened = await computer.act('fixture', {
      action: 'open',
      url: 'https://1.1.1.1/login',
    });
    assert.equal(reopened.url, 'https://1.1.1.1/login');
  } finally {
    await chmod(cacheRoot, 0o700).catch(() => {});
    for (const pid of [daemon.pid, display, chrome.pid])
      try {
        process.kill(pid!, 'SIGKILL');
      } catch {}
    await computer.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true });
    await rm(cacheRoot, { recursive: true, force: true });
    await delay(0);
  }
});
