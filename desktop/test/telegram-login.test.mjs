import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createTelegramLogin, telegramLoginRequest } from '../main/telegram-login.mjs';

const settings = {
  NOD_INSTINCT_LINK_COMMAND: 'python.exe',
  NOD_TG_API_ID: '123456',
  NOD_TG_API_HASH: 'a'.repeat(32),
  NOD_TG_SESSION: 'session',
};

function fakeBridge(answer) {
  const spawned = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit('exit');
    };
    child.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const reply = answer(JSON.parse(line));
        if (reply) child.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    });
    spawned.push({ command, args, options, child });
    return child;
  };
  return { spawn, spawned };
}

test('phone, code and two-step password run through one helper process', async () => {
  const bridge = fakeBridge(
    (request) =>
      ({
        start: { event: 'code_sent' },
        code: { event: 'need_password' },
        password: { event: 'logged_in' },
      })[request.cmd],
  );
  const login = createTelegramLogin({ environment: async () => settings, spawn: bridge.spawn });
  assert.deepEqual(await login.step({ cmd: 'start', phone: '+201234567890' }), {
    event: 'code_sent',
  });
  assert.deepEqual(await login.step({ cmd: 'code', code: '12345' }), { event: 'need_password' });
  assert.equal(bridge.spawned.length, 1);
  assert.deepEqual(await login.step({ cmd: 'password', password: 'pw' }), { event: 'logged_in' });
  assert.ok(bridge.spawned[0].child.killed, 'the helper stops once logged in');
  const { command, args, options } = bridge.spawned[0];
  assert.equal(command, 'python.exe');
  assert.deepEqual(args, ['-m', 'nodbridge', 'login-json']);
  assert.equal(options.env.NOD_TG_API_ID, '123456');
  assert.equal(options.env.NOD_TG_SESSION, 'session');
});

test('errors come back as a readable message and the step can be retried', async () => {
  let attempts = 0;
  const bridge = fakeBridge((request) =>
    request.cmd === 'code'
      ? ++attempts === 1
        ? { event: 'error', message: 'That code is not right.' }
        : { event: 'logged_in' }
      : { event: 'code_sent' },
  );
  const login = createTelegramLogin({ environment: async () => settings, spawn: bridge.spawn });
  await login.step({ cmd: 'start', phone: '+20123456' });
  assert.deepEqual(await login.step({ cmd: 'code', code: '1' }), {
    event: 'error',
    message: 'That code is not right.',
  });
  assert.deepEqual(await login.step({ cmd: 'code', code: '12345' }), { event: 'logged_in' });
});

test('login needs the saved api_id and api_hash and never starts without them', async () => {
  const bridge = fakeBridge(() => null);
  const login = createTelegramLogin({ environment: async () => ({}), spawn: bridge.spawn });
  await assert.rejects(login.step({ cmd: 'start', phone: '+20123456' }), /api_id and api_hash/);
  assert.equal(bridge.spawned.length, 0);
});

test('a silent helper times out, a dead helper fails, and cancel stops it', async () => {
  const silent = fakeBridge(() => null);
  const slow = createTelegramLogin({
    environment: async () => settings,
    spawn: silent.spawn,
    timeoutMs: 20,
  });
  await assert.rejects(slow.step({ cmd: 'start', phone: '+20123456' }), /did not answer/);
  assert.ok(silent.spawned[0].child.killed);
  const dying = fakeBridge(() => null);
  const login = createTelegramLogin({ environment: async () => settings, spawn: dying.spawn });
  const pending = login.step({ cmd: 'start', phone: '+20123456' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  dying.spawned[0].child.kill();
  await assert.rejects(pending, /stopped/);
  assert.deepEqual(await login.step({ cmd: 'cancel' }), { event: 'cancelled' });
});

test('requests are checked before anything is sent to the helper', () => {
  for (const input of [
    null,
    { cmd: 'rm' },
    { cmd: 'start', phone: 'hello' },
    { cmd: 'start' },
    { cmd: 'code', code: '' },
    { cmd: 'password', password: '' },
  ])
    assert.throws(() => telegramLoginRequest(input));
  assert.deepEqual(telegramLoginRequest({ cmd: 'code', code: ' 12345 ', extra: 1 }), {
    cmd: 'code',
    code: '12345',
  });
});
