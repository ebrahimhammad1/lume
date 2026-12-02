import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { getDesktopSettings } from '../src/web/lib/desktop.ts';

const holder = globalThis as unknown as { window?: unknown };
afterEach(() => {
  delete holder.window;
});

test('settings read through the full call when the Telegram app can be saved', async () => {
  holder.window = {
    nodDesktop: {
      protocolVersion: 1,
      getPreferences: async () => ({ theme: 'light' }),
      getSettings: async () => ({ theme: 'light', telegram: { configured: true } }),
      saveTelegram: async () => ({}),
    },
  };
  assert.deepEqual(await getDesktopSettings(), { theme: 'light', telegram: { configured: true } });
});

test('settings still read through the preferences call on a bridge without Telegram', async () => {
  holder.window = {
    nodDesktop: {
      protocolVersion: 1,
      getPreferences: async () => ({ theme: 'light' }),
      getSettings: async () => ({ theme: 'dark' }),
    },
  };
  assert.deepEqual(await getDesktopSettings(), { theme: 'light' });
});
