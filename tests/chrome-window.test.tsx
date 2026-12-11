// jsdom render test: the panel's Chrome window control must follow the browser, not a snapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const w = dom.window as any;
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'CustomEvent', 'Event', 'DocumentFragment', 'SVGElement', 'DOMRect', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'Document'])
  if (w[key] !== undefined)
    Object.defineProperty(globalThis, key, { value: w[key], configurable: true, writable: true });
(globalThis as any).self = w;
(globalThis as any).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
w.HTMLElement.prototype.setPointerCapture ??= function () {};
w.HTMLElement.prototype.releasePointerCapture ??= function () {};
w.HTMLElement.prototype.hasPointerCapture ??= function () { return false; };
w.Element.prototype.scrollIntoView ??= function () {};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/* Answers the window route from a list, so the test can change what the browser says between two
   reads, and counts the reads to show the panel keeps asking. */
function serveWindow(states: unknown[]) {
  const reads: string[] = [];
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (path: any) => {
    reads.push(String(path));
    const state = states[Math.min(reads.length - 1, states.length - 1)];
    return new Response(JSON.stringify(state), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { reads, restore: () => ((globalThis as any).fetch = realFetch) };
}

const label = (container: HTMLElement) => container.querySelector('button')?.textContent ?? '';
const note = (container: HTMLElement) => container.querySelector('.browser-switch-note')?.textContent ?? '';

test('a browser that is not running still gets a control that opens one', async () => {
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ChromeWindow } = await import('../src/web/components/chrome-window.tsx');
  const served = serveWindow([
    { available: false, reason: 'Chrome is not running.', canStart: true },
  ]);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(ChromeWindow));
    });
    assert.equal(label(container), 'Open a Chrome window');
    assert.match(note(container), /Chrome is not running/);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    served.restore();
    container.remove();
  }
});

test('a computer that cannot move a window shows the reason and no button', async () => {
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ChromeWindow } = await import('../src/web/components/chrome-window.tsx');
  const served = serveWindow([
    { available: false, reason: 'This works on Windows only.', canStart: false },
  ]);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(ChromeWindow));
    });
    assert.equal(container.querySelector('button'), null);
    assert.match(note(container), /Windows only/);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    served.restore();
    container.remove();
  }
});

test('the control follows the window when it is closed by its own X', { timeout: 20_000 }, async () => {
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ChromeWindow } = await import('../src/web/components/chrome-window.tsx');
  /* Visible at first, then gone: exactly what closing the Chrome window looks like from here. */
  const served = serveWindow([
    { available: true, visible: true },
    { available: false, reason: 'Chrome is not running.', canStart: true },
  ]);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(ChromeWindow));
    });
    assert.equal(label(container), 'Back in the panel');
    assert.equal(served.reads.length, 1);
    /* No click, no reopen: the panel asks again on its own. */
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 8600));
    });
    assert.ok(served.reads.length >= 2, `the window state was read again, got ${served.reads.length}`);
    assert.equal(label(container), 'Open a Chrome window');
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    served.restore();
    container.remove();
  }
});
