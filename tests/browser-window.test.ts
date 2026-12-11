import assert from 'node:assert/strict';
import test from 'node:test';
import { readChromeWindow, setChromeWindow } from '../src/providers/agent-browser/window.ts';

const ok = (visible: boolean) => JSON.stringify({ ok: true, visible });

test('a window that is on screen reads as visible', async () => {
  const state = await readChromeWindow(4242, 'win32', async () => `noise\n${ok(true)}\n`);
  assert.deepEqual(state, { available: true, visible: true });
});

test('a window put away reads as not visible', async () => {
  const state = await readChromeWindow(4242, 'win32', async () => ok(false));
  assert.deepEqual(state, { available: true, visible: false });
});

test('the pid reaches the helper and the action is in the script', async () => {
  let seen = '';
  await setChromeWindow(9876, true, 'win32', async (script) => {
    seen = script;
    return ok(true);
  });
  assert.match(seen, /Get-Process -Id 9876/);
  assert.match(seen, /ShowWindow\(\$h, 5\)/);
  assert.match(seen, /SetForegroundWindow/);
});

test('hiding uses the same call with the hide flag and never closes anything', async () => {
  let seen = '';
  await setChromeWindow(9876, false, 'win32', async (script) => {
    seen = script;
    return ok(false);
  });
  assert.match(seen, /ShowWindow\(\$h, 0\)/);
  assert.doesNotMatch(seen, /Stop-Process|CloseMainWindow|taskkill/);
});

test('a process that has gone says so instead of claiming a window', async () => {
  const state = await readChromeWindow(1, 'win32', async () => '{"ok":false,"reason":"gone"}');
  assert.equal(state.available, false);
  assert.equal(state.reason, 'gone');
});

test('a helper that prints nothing is a failure, not a visible window', async () => {
  const state = await readChromeWindow(4242, 'win32', async () => '');
  assert.equal(state.available, false);
});

test('a helper that throws is reported', async () => {
  const state = await setChromeWindow(4242, true, 'win32', async () => {
    throw new Error('powershell is not there');
  });
  assert.equal(state.available, false);
  assert.match(state.reason ?? '', /powershell is not there/);
});

test('another platform is refused before anything runs', async () => {
  let ran = false;
  const state = await readChromeWindow(4242, 'darwin', async () => {
    ran = true;
    return ok(true);
  });
  assert.equal(ran, false);
  assert.equal(state.available, false);
  assert.equal(state.canStart, false);
  assert.match(state.reason ?? '', /Windows only/);
});

test('a window that cannot be moved says it cannot be started here either', async () => {
  const state = await setChromeWindow(4242, true, 'linux', async () => ok(true));
  assert.equal(state.available, false);
  assert.equal(state.canStart, false);
});
