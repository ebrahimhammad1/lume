import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Computer } from '../ports/computer.ts';
import { createSelectableBrowserComputer } from '../providers/kasmvnc-browser/index.ts';

/* Which browser the user asked for. Lume's own browser runs inside Lume; the separate Kasm
   browser is the KasmVNC session that already runs on this computer (the browser-share
   distribution on Windows); 'chrome' is the owner's own Chrome, reached through the Lume
   Bridge extension they load once. The choice is stored next to the rest of the app's state
   so it survives a restart, and it is read when a browser session starts, so a switch applies
   to the next session rather than to a session already open. */
export const browserBackend = z.enum(['lume', 'kasm', 'chrome']);
export type BrowserBackend = z.infer<typeof browserBackend>;

const file = (dataRoot: string) => join(dataRoot, 'browser-backend.json');

export async function readBrowserBackend(dataRoot: string): Promise<BrowserBackend> {
  try {
    const stored = JSON.parse(await readFile(file(dataRoot), 'utf8')) as { backend?: unknown };
    const parsed = browserBackend.safeParse(stored.backend);
    return parsed.success ? parsed.data : 'chrome';
  } catch {
    return 'chrome';
  }
}

export async function writeBrowserBackend(
  dataRoot: string,
  backend: BrowserBackend,
): Promise<BrowserBackend> {
  const choice = browserBackend.parse(backend);
  await writeFile(file(dataRoot), JSON.stringify({ backend: choice }), { mode: 0o600 });
  return choice;
}

/* One place where the three browsers meet. Lume's own browser and the Kasm browser keep the
   switch they already had, and the owner's own Chrome sits above it: when they picked it and the
   Lume Bridge extension is connected, every session goes there, and when it is not connected the
   switch underneath decides. The choice is read when a session starts, never mid-session. */
export function chooseBrowserComputer(options: {
  lume: Computer;
  kasm: Computer;
  kasmProbe: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  chrome: Computer;
  chromeReady: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  preferred: () => Promise<BrowserBackend>;
  onFallback: (reason: string) => void;
}): Computer {
  const inner = createSelectableBrowserComputer({
    nod: options.lume,
    kasmvnc: options.kasm,
    probe: options.kasmProbe,
    preferred: async () => ((await options.preferred()) === 'kasm' ? 'kasmvnc' : 'nod'),
    onFallback: options.onFallback,
  });
  /* The switch itself is the same one Lume already had: two slots and a probe. The owner's Chrome
     takes the probed slot when they picked it, so a Chrome that is not connected falls back to
     whatever the switch underneath decides instead of failing the action. */
  return createSelectableBrowserComputer({
    nod: inner,
    kasmvnc: options.chrome,
    probe: options.chromeReady,
    preferred: async () => ((await options.preferred()) === 'chrome' ? 'kasmvnc' : 'nod'),
    onFallback: options.onFallback,
  });
}
