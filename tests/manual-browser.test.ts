import assert from 'node:assert/strict';
import test from 'node:test';
import { createManualBrowsers } from '../src/server/manual-browser.ts';

/* The panel opens the owner's Chrome itself, so there is no turn behind that browser. The session
   is kept per thread, and it is kept only while the browser Lume started is still running: the
   panel reads this to decide between a live view and the button that opens a browser again. */

test('a session that was opened is reported while its browser runs', () => {
  const browsers = createManualBrowsers(() => '2026-12-11T07:00:00.000Z');
  browsers.mark('thread-1');
  assert.deepEqual(browsers.session('thread-1', true), {
    browserId: 'thread-1',
    title: 'Your Chrome',
    status: 'running',
    lastActivityAt: '2026-12-11T07:00:00.000Z',
  });
});

test('a browser that has gone takes its session with it, and stays gone', () => {
  const browsers = createManualBrowsers(() => '2026-12-11T07:00:00.000Z');
  browsers.mark('thread-1');
  assert.equal(browsers.session('thread-1', false), undefined);
  assert.equal(browsers.has('thread-1'), false);
  /* The answer does not flip back if the process list changes between two reads. */
  assert.equal(browsers.session('thread-1', true), undefined);
});

test('a thread that never opened a browser has no session', () => {
  const browsers = createManualBrowsers();
  assert.equal(browsers.has('thread-1'), false);
  assert.equal(browsers.session('thread-1', true), undefined);
});

test('each thread has its own session', () => {
  const browsers = createManualBrowsers(() => '2026-12-11T07:00:00.000Z');
  browsers.mark('thread-1');
  assert.equal(browsers.session('thread-2', true), undefined);
  assert.equal(browsers.session('thread-1', true)?.browserId, 'thread-1');
});

test('the moment a session was opened is kept, and one is made when none is given', () => {
  const browsers = createManualBrowsers(() => '2026-12-11T09:30:00.000Z');
  browsers.mark('thread-1', '2026-12-11T08:15:00.000Z');
  assert.equal(browsers.session('thread-1', true)?.lastActivityAt, '2026-12-11T08:15:00.000Z');
  browsers.mark('thread-2');
  assert.equal(browsers.session('thread-2', true)?.lastActivityAt, '2026-12-11T09:30:00.000Z');
});

test('a session opened again after the browser went is a new session', () => {
  const browsers = createManualBrowsers(() => '2026-12-11T07:00:00.000Z');
  browsers.mark('thread-1');
  assert.equal(browsers.session('thread-1', false), undefined);
  browsers.mark('thread-1', '2026-12-11T07:05:00.000Z');
  assert.equal(browsers.session('thread-1', true)?.lastActivityAt, '2026-12-11T07:05:00.000Z');
});
