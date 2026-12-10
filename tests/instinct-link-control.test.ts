import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { InstinctTransport } from '../src/ports/instinct-link.ts';
import { type ControlAnswer, createControl, isControlKind } from '../src/server/instinct-link/control.ts';
import { createInstinctLink } from '../src/server/instinct-link/link.ts';
import { ApprovalDenied, ProjectFileError } from '../src/server/instinct-link/project-files.ts';
import { parseFrame } from '../src/server/instinct-link/protocol.ts';

const text = (answer: string | ControlAnswer) => (typeof answer === 'string' ? answer : answer.text);
const signal = () => new AbortController().signal;
const frame = (kind: string, payload: string) => ({ id: '0123abcd', kind, payload }) as never;

/* A stand-in for Lume's own HTTP API: records every call and answers from a table. */
function api(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const request = async (method: string, url: string, body?: unknown) => {
    calls.push({ method, url, ...(body === undefined ? {} : { body }) });
    const key = `${method} ${url}`;
    if (!(key in routes)) return { status: 404, body: { error: `no route ${key}` } };
    const answer = routes[key];
    return typeof answer === 'function'
      ? (answer as (body: unknown) => { status: number; body: unknown })(body)
      : { status: 200, body: answer };
  };
  return { calls, request: request as never };
}

function approvals(answer: boolean) {
  const asked: Array<{ kind: string; summary: string }> = [];
  const approve = async (request: { kind: string; summary: string }) => {
    asked.push({ kind: request.kind, summary: request.summary });
    return answer;
  };
  return { asked, approve: approve as never };
}

test('the four control kinds are recognised and nothing else is', () => {
  for (const kind of ['SETTINGS', 'MODELS', 'BROWSER', 'TOOLS']) assert.equal(isControlKind(kind), true);
  for (const kind of ['ASK', 'TEXT', 'READ', 'RESULT', 'NUKE']) assert.equal(isControlKind(kind), false);
});

test('settings get names one value and hides anything secret', async () => {
  const fake = api({ 'GET /api/preferences': { temperature: 0.7, apiKey: 'sk-live-secret' } });
  const control = createControl({ approve: approvals(true).approve, request: fake.request });
  assert.equal(await control.handle(frame('SETTINGS', '{"op":"get","key":"temperature"}'), signal()), 'temperature = 0.7');
  const all = await control.handle(frame('SETTINGS', '{"op":"get"}'), signal());
  assert.match(text(all), /<hidden>/);
  assert.doesNotMatch(text(all), /sk-live-secret/);
  await assert.rejects(
    control.handle(frame('SETTINGS', '{"op":"get","key":"nope"}'), signal()),
    (error: unknown) => error instanceof ProjectFileError && /no setting named nope/.test(error.message),
  );
});

test('settings set shows the change on a card and changes nothing until it is approved', async () => {
  const fake = api({
    'GET /api/preferences': { temperature: 0.7 },
    'PATCH /api/preferences': (body: unknown) => ({ status: 200, body: { ...(body as object) } }),
  });
  const denied = approvals(false);
  const refusing = createControl({ approve: denied.approve, request: fake.request });
  await assert.rejects(
    refusing.handle(frame('SETTINGS', '{"op":"set","key":"temperature","value":0.9}'), signal()),
    (error: unknown) => error instanceof ApprovalDenied,
  );
  assert.equal(denied.asked.length, 1);
  assert.match(denied.asked[0]!.summary, /Change temperature\nfrom 0\.7\nto 0\.9/);
  assert.equal(fake.calls.filter((call) => call.method === 'PATCH').length, 0);

  const allowed = approvals(true);
  const working = createControl({ approve: allowed.approve, request: fake.request });
  assert.equal(
    await working.handle(frame('SETTINGS', '{"op":"set","key":"temperature","value":0.9}'), signal()),
    'temperature is now 0.9',
  );
  const patch = fake.calls.find((call) => call.method === 'PATCH');
  assert.deepEqual(patch?.body, { temperature: 0.9 });
});

test('models list shows the selection and never a key', async () => {
  const fake = api({
    'GET /api/models': {
      selection: { connectionId: 'c1', modelId: 'gpt-5', effort: 'auto' },
      connections: [{ id: 'c1', provider: 'openai', label: 'Work', status: 'ok', keyEnding: '1234', key: 'sk-live-secret' }],
    },
  });
  const control = createControl({ approve: approvals(true).approve, request: fake.request });
  const listed = await control.handle(frame('MODELS', '{"op":"list"}'), signal());
  assert.match(text(listed), /Selected: gpt-5 on c1 \(effort auto\)/);
  assert.match(text(listed), /key …1234/);
  assert.doesNotMatch(text(listed), /sk-live-secret/);
});

test('a key is approved by provider and length, then sent once and never echoed', async () => {
  const key = 'sk-live-abcdef123456';
  const fake = api({
    'POST /api/models/keys': { selection: null, connections: [] },
  });
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  const answer = await control.handle(
    frame('MODELS', JSON.stringify({ op: 'add-key', provider: 'openai', key })),
    signal(),
  );
  assert.equal(asked.asked.length, 1);
  assert.match(asked.asked[0]!.summary, /Add an API key for openai/);
  assert.match(asked.asked[0]!.summary, new RegExp(`${key.length} characters`));
  assert.doesNotMatch(asked.asked[0]!.summary, new RegExp(key));
  assert.doesNotMatch(text(answer), new RegExp(key));
  const posted = fake.calls.find((call) => call.url === '/api/models/keys');
  assert.equal((posted?.body as { key?: string }).key, key);
  assert.equal((posted?.body as { provider?: string }).provider, 'openai');
});

test('a key that is refused sends nothing to the API', async () => {
  const fake = api({ 'POST /api/models/keys': { connections: [] } });
  const control = createControl({ approve: approvals(false).approve, request: fake.request });
  await assert.rejects(
    control.handle(frame('MODELS', '{"op":"add-key","provider":"openai","key":"sk-live-abcdef123456"}'), signal()),
    (error: unknown) => error instanceof ApprovalDenied,
  );
  assert.equal(fake.calls.length, 0);
});

test('a bad models request is refused before anything is asked', async () => {
  const fake = api({});
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  for (const payload of ['{"op":"select"}', '{"op":"add-key","provider":"openai"}', '{"op":"delete"}', 'not json']) {
    await assert.rejects(control.handle(frame('MODELS', payload), signal()), ProjectFileError);
  }
  assert.equal(asked.asked.length, 0);
});

test('browser state is free to read and names the session', async () => {
  const fake = api({
    'POST /api/instinct-browser': { browserId: 'b1', state: 'live', capturedAt: null },
  });
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  const state = await control.handle(frame('BROWSER', '{"op":"state"}'), signal());
  assert.equal(state, 'The browser is open (b1), screen live.');
  assert.equal(asked.asked.length, 0);
});

test('every browser action is approved first and its page text comes back', async () => {
  const fake = api({
    'POST /api/instinct-browser': (body: unknown) => ({
      status: 200,
      body:
        (body as { op?: string }).op === 'open'
          ? { url: 'https://example.com/', text: 'Example Domain' }
          : { url: 'https://example.com/next', text: 'Clicked' },
    }),
  });
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  const opened = await control.handle(
    frame('BROWSER', '{"op":"open","url":"https://example.com/"}'),
    signal(),
  );
  assert.equal(opened, 'https://example.com/\nExample Domain');
  assert.match(asked.asked[0]!.summary, /Browser: open https:\/\/example\.com\//);
  const clicked = await control.handle(
    frame('BROWSER', '{"op":"act","action":"click","selector":"#go"}'),
    signal(),
  );
  assert.equal(clicked, 'https://example.com/next\nClicked');
  assert.equal(asked.asked.length, 1);
  assert.deepEqual(fake.calls.at(-1)?.body, { op: 'act', action: 'click', selector: '#go' });
});

test('a refused browser action never reaches the browser', async () => {
  const fake = api({ 'POST /api/instinct-browser': { url: 'x', text: 'y' } });
  const control = createControl({ approve: approvals(false).approve, request: fake.request });
  await assert.rejects(
    control.handle(frame('BROWSER', '{"op":"open","url":"https://example.com/"}'), signal()),
    (error: unknown) => error instanceof ApprovalDenied,
  );
  assert.equal(fake.calls.length, 0);
});

test('an unknown browser action is refused before a card is shown', async () => {
  const fake = api({});
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  for (const payload of ['{"op":"act","action":"evaluate"}', '{"op":"open"}', '{"op":"fly"}'])
    await assert.rejects(control.handle(frame('BROWSER', payload), signal()), ProjectFileError);
  assert.equal(asked.asked.length, 0);
});

test('tools lists what is installed and approves a new tool server by its endpoint', async () => {
  const fake = api({
    'GET /api/apps': [
      { name: 'Notion', status: 'connected' },
      { name: 'Custom search', status: 'ok' },
    ],
    'POST /api/apps/mcp': { name: 'Custom search' },
  });
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  const listed = await control.handle(frame('TOOLS', '{"op":"list"}'), signal());
  assert.equal(listed, '- Notion  connected\n- Custom search  ok');
  const added = await control.handle(
    frame('TOOLS', '{"op":"add","name":"Search","url":"https://tools.example.com/mcp","auth":"bearer"}'),
    signal(),
  );
  assert.match(text(added), /Added the tool server Search/);
  assert.match(asked.asked[0]!.summary, /https:\/\/tools\.example\.com\/mcp/);
  assert.match(asked.asked[0]!.summary, /auth bearer/);
  assert.deepEqual(fake.calls.at(-1)?.body, {
    name: 'Search',
    endpoint: 'https://tools.example.com/mcp',
    auth: 'bearer',
  });
});

test('a tool server without a name or endpoint is refused before a card', async () => {
  const fake = api({});
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  for (const payload of ['{"op":"add","url":"https://x.example"}', '{"op":"add","name":"x"}', '{"op":"remove"}'])
    await assert.rejects(control.handle(frame('TOOLS', payload), signal()), ProjectFileError);
  assert.equal(asked.asked.length, 0);
});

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
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

test('a MODELS request from Telegram reaches Lume and its answer goes back on the same id', async () => {
  const mock = mockTransport();
  const control = { handle: async () => 'Selected gpt-5.' };
  const link = createInstinctLink({ transport: mock.transport, files: {} as never, control });
  const asked = link.ask('switch the model', signal());
  await tick();
  const id = parseFrame(mock.sent[0]!)!.id;
  mock.receive(`NOD#${id} MODELS {"op":"select","connectionId":"c1","modelId":"gpt-5"}`);
  await tick();
  assert.ok(mock.sent.some((line) => line === `NOD#${id} RESULT Selected gpt-5.`));
  mock.receive(`NOD#${id} TEXT done`);
  assert.equal(await asked, 'done');
});

test('a refused control request answers DENIED, not RESULT', async () => {
  const mock = mockTransport();
  const control = {
    handle: async () => {
      throw new ApprovalDenied('The owner did not approve the model change.');
    },
  };
  const link = createInstinctLink({ transport: mock.transport, files: {} as never, control });
  const abort = new AbortController();
  void link.ask('switch the model', abort.signal).catch(() => {});
  await tick();
  const id = parseFrame(mock.sent[0]!)!.id;
  mock.receive(`NOD#${id} MODELS {"op":"select","connectionId":"c1","modelId":"gpt-5"}`);
  await tick();
  assert.ok(
    mock.sent.some((line) => line === `NOD#${id} DENIED The owner did not approve the model change.`),
  );
  abort.abort();
});

test('a build with no control channel refuses instead of pretending', async () => {
  const mock = mockTransport();
  const link = createInstinctLink({ transport: mock.transport, files: {} as never });
  const abort = new AbortController();
  void link.ask('switch the model', abort.signal).catch(() => {});
  await tick();
  const id = parseFrame(mock.sent[0]!)!.id;
  mock.receive(`NOD#${id} SETTINGS {"op":"get"}`);
  await tick();
  assert.ok(mock.sent.some((line) => line === `NOD#${id} DENIED This Lume build has no control channel.`));
  abort.abort();
});

test('a screenshot is approved, saved, and handed back as a picture path', async () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const fake = api({});
  const asked = approvals(true);
  const request = async (method: string, url: string) => {
    fake.calls.push({ method, url });
    return { status: 200, body: null, bytes: png };
  };
  const control = createControl({ approve: asked.approve, request: request as never });
  const answer = await control.handle(frame('BROWSER', '{"op":"screenshot"}'), signal());
  assert.equal(typeof answer, 'object');
  const { text, photo } = answer as { text: string; photo?: string };
  assert.match(text, /Screenshot of 11 bytes/);
  assert.ok(photo && photo.endsWith('.png'));
  assert.deepEqual(new Uint8Array(await readFile(photo!)), png);
  assert.match(asked.asked[0]!.summary, /screenshot/i);
  assert.deepEqual(fake.calls[0], { method: 'GET', url: '/api/browser/screen' });
});

test('a refused screenshot asks the browser for nothing', async () => {
  const fake = api({});
  const control = createControl({ approve: approvals(false).approve, request: fake.request });
  await assert.rejects(
    control.handle(frame('BROWSER', '{"op":"screenshot"}'), signal()),
    (error: unknown) => error instanceof ApprovalDenied,
  );
  assert.equal(fake.calls.length, 0);
});

test('a screenshot during credential entry is refused with the reason', async () => {
  const request = async () => ({
    status: 423,
    body: { error: 'Browser observations are paused during credential entry.' },
  });
  const control = createControl({ approve: approvals(true).approve, request: request as never });
  await assert.rejects(
    control.handle(frame('BROWSER', '{"op":"screenshot"}'), signal()),
    (error: unknown) =>
      error instanceof ProjectFileError && /paused during credential entry/.test(error.message),
  );
});

test('the browser stop switch refuses browser work and lets everything else through', async () => {
  const fake = api({
    'POST /api/instinct-browser': { url: 'https://example.com/', text: 'Example' },
    'GET /api/preferences': { temperature: 0.7 },
  });
  const control = createControl({ approve: approvals(true).approve, request: fake.request });
  assert.deepEqual(control.browser(), { active: false, stopped: false, lastAt: null });
  await control.handle(frame('BROWSER', '{"op":"open","url":"https://example.com/"}'), signal());
  assert.equal(control.browser().active, true);
  assert.equal(typeof control.browser().lastAt, 'number');
  control.stopBrowser();
  assert.deepEqual(control.browser(), { active: false, stopped: true, lastAt: null });
  await assert.rejects(
    control.handle(frame('BROWSER', '{"op":"open","url":"https://example.com/"}'), signal()),
    (error: unknown) => error instanceof ProjectFileError && /Browser control is stopped/.test(error.message),
  );
  assert.equal(
    await control.handle(frame('SETTINGS', '{"op":"get","key":"temperature"}'), signal()),
    'temperature = 0.7',
  );
  control.startBrowser();
  assert.equal(control.browser().stopped, false);
});

test('the session kill switch refuses every verb', async () => {
  const fake = api({ 'GET /api/preferences': { temperature: 0.7 } });
  const control = createControl({ approve: approvals(true).approve, request: fake.request });
  control.stop();
  for (const [kind, payload] of [
    ['SETTINGS', '{"op":"get"}'],
    ['MODELS', '{"op":"list"}'],
    ['BROWSER', '{"op":"state"}'],
    ['TOOLS', '{"op":"list"}'],
  ] as const)
    await assert.rejects(
      control.handle(frame(kind, payload), signal()),
      (error: unknown) => error instanceof ProjectFileError && /Instinct is stopped/.test(error.message),
    );
  assert.equal(fake.calls.length, 0);
});

test('a picture answer sends RESULT and then PHOTO on the same id', async () => {
  const mock = mockTransport();
  const control = { handle: async () => ({ text: 'Screenshot saved.', photo: '/tmp/shot.png' }) };
  const link = createInstinctLink({ transport: mock.transport, files: {} as never, control: control as never });
  const abort = new AbortController();
  void link.ask('take a screenshot', abort.signal).catch(() => {});
  await tick();
  const id = parseFrame(mock.sent[0]!)!.id;
  mock.receive(`NOD#${id} BROWSER {"op":"screenshot"}`);
  await tick();
  const answer = mock.sent.filter((line) => line.startsWith(`NOD#${id} `));
  assert.deepEqual(answer.slice(1), [
    `NOD#${id} RESULT Screenshot saved.`,
    `NOD#${id} PHOTO /tmp/shot.png`,
    /* And a short line that closes the message the command came from. */
    `NOD#${id} TEXT Screenshot saved.`,
  ]);
  abort.abort();
});

test('an answer bigger than the chat carries comes back cut, not as a failed turn', async () => {
  // A browser snapshot used to arrive as 11 Telegram parts, which the bridge refuses.
  // The whole answer was lost and the link looked dead; it is now cut to what the chat carries.
  const mock = mockTransport();
  const control = { handle: async () => 'x'.repeat(80_000) };
  const link = createInstinctLink({ transport: mock.transport, files: {} as never, control: control as never });
  const abort = new AbortController();
  void link.ask('read the page', abort.signal).catch(() => {});
  await tick();
  const id = parseFrame(mock.sent[0]!)!.id;
  mock.receive(`NOD#${id} BROWSER {"op":"read"}`);
  await tick();
  const sent = mock.sent.filter((line) => line.startsWith(`NOD#${id} `)).slice(1);
  /* The closing line is its own short frame; the answer is what has to fit the chat. */
  const closing = sent.filter((line) => line.startsWith(`NOD#${id} TEXT `));
  assert.ok(
    closing.every((line) => Buffer.byteLength(line) <= 400),
    'the line that closes the message stays short',
  );
  const lines = sent.filter((line) => !line.startsWith(`NOD#${id} TEXT `));
  const payload = lines.map((line) => line.split(' ').slice(2).join(' ')).join('');
  assert.ok(lines.length > 0);
  assert.ok(
    Buffer.byteLength(payload) <= 20_000,
    `answer is ${Buffer.byteLength(payload)} bytes, the chat carries 20000`,
  );
  assert.match(payload, /\(cut: 80000 bytes in all/);
  abort.abort();
});

test('a browser wait forwards its load state, url and time limit', async () => {
  const fake = api({
    'POST /api/instinct-browser': { url: 'https://example.com/', text: 'Example' },
  });
  const control = createControl({ approve: approvals(true).approve, request: fake.request });
  await control.handle(
    frame('BROWSER', '{"op":"act","action":"wait","load":"domcontentloaded","waitMs":8000}'),
    signal(),
  );
  assert.deepEqual(fake.calls.at(-1)?.body, {
    op: 'act',
    action: 'wait',
    waitMs: 8000,
    load: 'domcontentloaded',
  });
  await control.handle(
    frame('BROWSER', '{"op":"act","action":"wait","url":"**/watch*"}'),
    signal(),
  );
  assert.deepEqual(fake.calls.at(-1)?.body, { op: 'act', action: 'wait', url: '**/watch*' });
});

test('one approval covers the browser session until the browser is stopped', async () => {
  const fake = api({ 'POST /api/instinct-browser': { url: 'https://example.com/', text: 'Example' } });
  const asked = approvals(true);
  const control = createControl({ approve: asked.approve, request: fake.request });
  await control.handle(frame('BROWSER', '{"op":"open","url":"https://example.com/"}'), signal());
  await control.handle(frame('BROWSER', '{"op":"snapshot"}'), signal());
  await control.handle(frame('BROWSER', '{"op":"act","action":"reload"}'), signal());
  assert.equal(asked.asked.length, 1);
  control.stopBrowser();
  control.startBrowser();
  await control.handle(frame('BROWSER', '{"op":"snapshot"}'), signal());
  assert.equal(asked.asked.length, 2);
});

test('a refused first browser step keeps asking', async () => {
  const fake = api({ 'POST /api/instinct-browser': { url: 'x', text: 'y' } });
  const asked = approvals(false);
  const control = createControl({ approve: asked.approve, request: fake.request });
  for (let i = 0; i < 2; i += 1)
    await assert.rejects(
      control.handle(frame('BROWSER', '{"op":"snapshot"}'), signal()),
      /did not approve|not approve/,
    );
  assert.equal(asked.asked.length, 2);
});

test('a browser read forwards its selector and offset, and a scroll can name how far', async () => {
  const fake = api({
    'POST /api/instinct-browser': { url: 'https://example.com/', text: 'A'.repeat(1000) },
  });
  const control = createControl({ approve: approvals(true).approve, request: fake.request });
  const read = await control.handle(
    frame('BROWSER', '{"op":"read","selector":"[role=feed]","offset":40000,"maxChars":300}'),
    signal(),
  );
  assert.deepEqual(fake.calls.at(-1)?.body, {
    op: 'snapshot',
    selector: '[role=feed]',
    offset: 40000,
  });
  assert.equal(String(read).length, 300);
  await control.handle(
    frame('BROWSER', '{"op":"act","action":"scroll","deltaY":-1200}'),
    signal(),
  );
  assert.deepEqual(fake.calls.at(-1)?.body, {
    op: 'act',
    action: 'scroll',
    direction: 'up',
    amount: 1200,
  });
});

test('a control frame also closes the message it came from, not only the command', async () => {
  const mock = mockTransport();
  const control = { handle: async () => 'Opened example.com.' };
  const link = createInstinctLink({ transport: mock.transport, files: {} as never, control });
  const asked = link.ask('open example.com', signal());
  await tick();
  const id = parseFrame(mock.sent[0]!)!.id;
  mock.receive(`NOD#${id} BROWSER {"op":"open","url":"https://example.com"}`);
  await tick();
  await tick();
  assert.ok(mock.sent.some((line) => line === `NOD#${id} RESULT Opened example.com.`));
  assert.ok(
    mock.sent.some((line) => line === `NOD#${id} TEXT Opened example.com.`),
    'the message the command came from is closed with a TEXT on the same id',
  );
  mock.receive(`NOD#${id} TEXT done`);
  assert.equal(await asked, 'done');
});

test('a refused control frame closes the message with the reason instead of leaving it waiting', async () => {
  const mock = mockTransport();
  const control = {
    handle: async () => {
      throw new ApprovalDenied('The owner did not approve the browser.');
    },
  };
  const link = createInstinctLink({ transport: mock.transport, files: {} as never, control });
  const asked = link.ask('open a page', signal());
  await tick();
  const id = parseFrame(mock.sent[0]!)!.id;
  mock.receive(`NOD#${id} BROWSER {"op":"open","url":"https://example.com"}`);
  await tick();
  await tick();
  assert.ok(mock.sent.some((line) => line === `NOD#${id} DENIED The owner did not approve the browser.`));
  assert.ok(
    mock.sent.some((line) => line === `NOD#${id} TEXT The owner did not approve the browser.`),
    'the message is closed with the reason the command was refused',
  );
  // Close the question the command came from, so the pending ask and its timer do not outlive the test.
  mock.receive(`NOD#${id} TEXT done`);
  assert.equal(await asked, 'done');
});
