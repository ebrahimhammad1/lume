import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

/* The panel's browser: the routes that open it, report its session and move its window. The
   database is answered at the driver boundary so these run without a Postgres server; everything
   above it, the routes and the session bookkeeping, is the real code. */

type Row = Record<string, unknown>;

/* One data root and one access key for the file: the server reads both when it is first imported,
   so every app in here is built on the same ones. */
const dataRoot = await mkdtemp(join(tmpdir(), 'nod-browser-panel-'));
process.env.NOD_DATA_ROOT = dataRoot;
const db = await import('../src/server/db.ts');
const { createApp } = await import('../src/server/app.ts');
const { port } = await import('../src/server/config.ts');
const { accessCookie, accessKey } = await import('../src/server/access.ts');
const { readBrowserBackend, writeBrowserBackend } = await import('../src/server/browser-backend.ts');
const headers = {
  host: `localhost:${port}`,
  origin: `http://localhost:${port}`,
  cookie: `${accessCookie(port)}=${await accessKey(dataRoot)}`,
};
process.on('exit', () => {
  void rm(dataRoot, { recursive: true, force: true });
});

test('the panel opens a browser, keeps its session, and lets go when the browser goes', async (t) => {

  const threadId = '11111111-1111-4111-8111-111111111111';
  let turnRows: Row[] = [];
  const queries: string[] = [];
  db.pool.query = (async (text: string) => {
    queries.push(text);
    if (/FROM threads WHERE owner_id/.test(text)) return { rows: [{ id: threadId }], rowCount: 1 };
    if (/INSERT INTO threads/.test(text)) return { rows: [], rowCount: 0 };
    if (/FROM turns/.test(text)) return { rows: turnRows, rowCount: turnRows.length };
    throw new Error(`The browser panel asked the database something unexpected: ${text}`);
  }) as never;

  /* The browser Lume started on the copy of the profile, and the computer that opens a page in it. */
  let pid: number | undefined = 4242;
  let visible = false;
  const moved: boolean[] = [];
  const opened: Array<{ threadId: string; action: unknown }> = [];
  const attach = {
    steps: [],
    status: async () => ({ available: true, connected: true, endpoint: 'http://127.0.0.1:9223' }),
    endpoint: async () => 'http://127.0.0.1:9223',
    pid: async () => pid,
    window: async () =>
      pid === undefined
        ? { available: false, reason: 'Chrome is not running.', canStart: true }
        : { available: true, visible },
    setWindow: async (next: boolean) => {
      moved.push(next);
      if (pid === undefined) pid = 5150;
      visible = next;
      return { available: true, visible };
    },
  };
  const computer = {
    act: async (id: string, action: unknown) => {
      opened.push({ threadId: id, action });
      /* Opening a page in the browser means the browser is running from then on. */
      pid = 5150;
      return {};
    },
  };

  const app = await createApp({ chromeAttach: attach as never, computer: computer as never });
  t.after(() => app.close());

  /* Nothing open yet: the panel offers to open the browser. */
  const empty = await app.inject({ method: 'GET', url: '/api/browser', headers });
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(empty.json(), { currentBrowser: null });

  /* Opening it starts the browser and records the session against the thread. */
  const first = await app.inject({ method: 'POST', url: '/api/browser/open', headers });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { backend: 'chrome', browserId: threadId });
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.threadId, threadId);
  assert.deepEqual(opened[0]?.action, { action: 'open', url: 'https://www.google.com/' });
  assert.equal(await readBrowserBackend(dataRoot), 'chrome');

  /* The panel reads that session back, and it is the owner's own Chrome. */
  const open = (await app.inject({ method: 'GET', url: '/api/browser', headers })).json();
  assert.equal(open.currentBrowser.browserId, threadId);
  assert.equal(open.currentBrowser.title, 'Your Chrome');
  assert.equal(open.currentBrowser.status, 'running');

  /* Opening again reuses the session: no second page is taken out from under the owner. */
  const again = await app.inject({ method: 'POST', url: '/api/browser/open', headers });
  assert.deepEqual(again.json(), { backend: 'chrome', browserId: threadId });
  assert.equal(opened.length, 1);

  /* A task's own browser wins over the panel's session, and it is the task's session that shows. */
  turnRows = [
    {
      browserId: '22222222-2222-4222-8222-222222222222',
      title: 'Check the order',
      status: 'running',
      lastActivityAt: '2026-12-11T06:00:00.000Z',
    },
  ];
  const task = (await app.inject({ method: 'GET', url: '/api/browser', headers })).json();
  assert.equal(task.currentBrowser.title, 'Check the order');
  turnRows = [];

  /* The window: the panel asks where it is, then moves it. */
  const window = await app.inject({ method: 'GET', url: '/api/browser/window', headers });
  assert.equal(window.statusCode, 200);
  assert.deepEqual(window.json(), { available: true, visible: false });

  /* Showing the window makes that browser the one a task uses, and hiding it changes no choice. */
  await writeBrowserBackend(dataRoot, 'lume');
  const show = await app.inject({
    method: 'POST',
    url: '/api/browser/window',
    headers,
    payload: { action: 'show' },
  });
  assert.equal(show.statusCode, 200);
  assert.deepEqual(show.json(), { available: true, visible: true });
  assert.equal(await readBrowserBackend(dataRoot), 'chrome');

  await writeBrowserBackend(dataRoot, 'lume');
  const hide = await app.inject({
    method: 'POST',
    url: '/api/browser/window',
    headers,
    payload: { action: 'hide' },
  });
  assert.equal(hide.statusCode, 200);
  assert.deepEqual(hide.json(), { available: true, visible: false });
  assert.equal(await readBrowserBackend(dataRoot), 'lume');
  assert.deepEqual(moved, [true, false]);

  /* An action that is not show or hide is refused before anything moves. */
  const wrong = await app.inject({
    method: 'POST',
    url: '/api/browser/window',
    headers,
    payload: { action: 'close' },
  });
  assert.equal(wrong.statusCode, 400);
  assert.deepEqual(moved, [true, false]);

  /* The browser is gone: the session goes with it and the panel is told to open one again. */
  pid = undefined;
  const gone = (await app.inject({ method: 'GET', url: '/api/browser', headers })).json();
  assert.deepEqual(gone, { currentBrowser: null });
  const noWindow = await app.inject({ method: 'GET', url: '/api/browser/window', headers });
  assert.deepEqual(noWindow.json(), {
    available: false,
    reason: 'Chrome is not running.',
    canStart: true,
  });

  /* And it can be opened again, which starts the browser once more. */
  const reopened = await app.inject({ method: 'POST', url: '/api/browser/open', headers });
  assert.equal(reopened.statusCode, 200);
  assert.equal(opened.length, 2);
  const back = (await app.inject({ method: 'GET', url: '/api/browser', headers })).json();
  assert.equal(back.currentBrowser.browserId, threadId);
  assert.ok(
    queries.some((text) => /FROM turns/.test(text)),
    'the current browser is read out of the turns table',
  );
});

test('a build without the owner’s Chrome answers plainly instead of pretending', async (t) => {

  const threadId = '33333333-3333-4333-8333-333333333333';
  db.pool.query = (async (text: string) => {
    if (/FROM threads WHERE owner_id/.test(text)) return { rows: [{ id: threadId }], rowCount: 1 };
    if (/INSERT INTO threads/.test(text)) return { rows: [], rowCount: 0 };
    if (/FROM turns/.test(text)) return { rows: [], rowCount: 0 };
    throw new Error(`The browser panel asked the database something unexpected: ${text}`);
  }) as never;

  const app = await createApp({});
  t.after(() => app.close());

  const open = await app.inject({ method: 'POST', url: '/api/browser/open', headers });
  assert.equal(open.statusCode, 409);
  assert.match(open.json().error, /not available in this build/);

  const window = await app.inject({ method: 'GET', url: '/api/browser/window', headers });
  assert.deepEqual(window.json(), {
    available: false,
    reason: 'Your Chrome is not available in this build.',
  });

  const move = await app.inject({
    method: 'POST',
    url: '/api/browser/window',
    headers,
    payload: { action: 'show' },
  });
  assert.equal(move.statusCode, 409);
});

test('the window route reports what the browser says about its window', async (t) => {

  db.pool.query = (async () => ({ rows: [], rowCount: 0 })) as never;
  const answers = [{ available: false, reason: 'gone', canStart: true }];
  const app = await createApp({
    chromeAttach: {
      steps: [],
      status: async () => ({ available: false }),
      endpoint: async () => '',
      pid: async () => undefined,
      window: async () => answers[0],
      setWindow: async () => answers[0],
    } as never,
  });
  t.after(() => app.close());

  const read = await app.inject({ method: 'GET', url: '/api/browser/window', headers });
  assert.deepEqual(read.json(), { available: false, reason: 'gone', canStart: true });

  /* A window that cannot be moved is refused with its reason, not answered with a silent success. */
  const move = await app.inject({
    method: 'POST',
    url: '/api/browser/window',
    headers,
    payload: { action: 'hide' },
  });
  assert.equal(move.statusCode, 409);
  assert.deepEqual(move.json(), { error: 'gone' });
});

test('opening the browser reports why it could not start', async (t) => {

  const threadId = '44444444-4444-4444-8444-444444444444';
  db.pool.query = (async (text: string) => {
    if (/FROM threads WHERE owner_id/.test(text)) return { rows: [{ id: threadId }], rowCount: 1 };
    if (/INSERT INTO threads/.test(text)) return { rows: [], rowCount: 0 };
    if (/FROM turns/.test(text)) return { rows: [], rowCount: 0 };
    throw new Error(`The browser panel asked the database something unexpected: ${text}`);
  }) as never;

  const app = await createApp({
    chromeAttach: {
      steps: [],
      status: async () => ({ available: false }),
      endpoint: async () => {
        throw new Error('Chrome is not on this computer.');
      },
      pid: async () => undefined,
      window: async () => ({ available: false }),
      setWindow: async () => ({ available: false }),
    } as never,
    computer: { act: async () => ({}) } as never,
  });
  t.after(() => app.close());

  const open = await app.inject({ method: 'POST', url: '/api/browser/open', headers });
  assert.equal(open.statusCode, 409);
  assert.deepEqual(open.json(), { error: 'Chrome is not on this computer.' });
});

test('a page that will not open leaves no session behind', async (t) => {

  const threadId = '55555555-5555-4555-8555-555555555555';
  db.pool.query = (async (text: string) => {
    if (/FROM threads WHERE owner_id/.test(text)) return { rows: [{ id: threadId }], rowCount: 1 };
    if (/INSERT INTO threads/.test(text)) return { rows: [], rowCount: 0 };
    if (/FROM turns/.test(text)) return { rows: [], rowCount: 0 };
    throw new Error(`The browser panel asked the database something unexpected: ${text}`);
  }) as never;

  const app = await createApp({
    chromeAttach: {
      steps: [],
      status: async () => ({ available: true }),
      endpoint: async () => 'http://127.0.0.1:9223',
      pid: async () => 4242,
      window: async () => ({ available: true, visible: true }),
      setWindow: async () => ({ available: true, visible: true }),
    } as never,
    computer: {
      act: async () => {
        throw new Error('The browser did not answer.');
      },
    } as never,
  });
  t.after(() => app.close());

  const open = await app.inject({ method: 'POST', url: '/api/browser/open', headers });
  assert.equal(open.statusCode, 409);
  assert.deepEqual(open.json(), { error: 'The browser did not answer.' });
  /* No session was recorded, so the panel still shows the button that opens one. */
  const after = (await app.inject({ method: 'GET', url: '/api/browser', headers })).json();
  assert.deepEqual(after, { currentBrowser: null });
});

test('a read that fails does not leave a session pointing at nothing', async (t) => {

  const threadId = '66666666-6666-4666-8666-666666666666';
  db.pool.query = (async (text: string) => {
    if (/FROM threads WHERE owner_id/.test(text)) return { rows: [{ id: threadId }], rowCount: 1 };
    if (/INSERT INTO threads/.test(text)) return { rows: [], rowCount: 0 };
    if (/FROM turns/.test(text)) return { rows: [], rowCount: 0 };
    throw new Error(`The browser panel asked the database something unexpected: ${text}`);
  }) as never;

  const app = await createApp({
    chromeAttach: {
      steps: [],
      status: async () => ({ available: true }),
      endpoint: async () => 'http://127.0.0.1:9223',
      pid: async () => {
        throw new Error('The process list could not be read.');
      },
      window: async () => ({ available: false }),
      setWindow: async () => ({ available: false }),
    } as never,
    computer: { act: async () => ({}) } as never,
  });
  t.after(() => app.close());

  assert.equal((await app.inject({ method: 'POST', url: '/api/browser/open', headers })).statusCode, 200);
  /* A pid that cannot be read is a browser that is not there: the panel offers to open one again
     rather than showing a session nothing is behind. */
  const read = (await app.inject({ method: 'GET', url: '/api/browser', headers })).json();
  assert.deepEqual(read, { currentBrowser: null });
});

/* The file the choice is written to is the one a running task reads, so it is checked by name. */
test('the backend file holds the choice the panel made', async () => {
  const { readBrowserBackend, writeBrowserBackend } = await import('../src/server/browser-backend.ts');
  const dataRoot = await mkdtemp(join(tmpdir(), 'nod-browser-panel-file-'));
  await writeBrowserBackend(dataRoot, 'chrome');
  assert.equal(await readBrowserBackend(dataRoot), 'chrome');
  const raw = await readFile(join(dataRoot, 'browser-backend.json'), 'utf8');
  assert.deepEqual(JSON.parse(raw), { backend: 'chrome' });
  await rm(dataRoot, { recursive: true, force: true });
});
