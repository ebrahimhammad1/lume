import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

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
    return parsed.success ? parsed.data : 'lume';
  } catch {
    return 'lume';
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
