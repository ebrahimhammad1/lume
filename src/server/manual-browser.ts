/* The browser the panel opened for itself has no turn to point at, so its session is remembered
   here instead of being read out of the turns table. It belongs to the thread, so closing the panel
   only closes a view of it, and it lives exactly as long as the Chrome process Lume started on the
   copy of the profile: when that process has gone the session is dropped, so the panel offers to
   open a browser again instead of streaming one that no longer exists. */

export interface ManualBrowserSession {
  browserId: string;
  title: string;
  status: string;
  lastActivityAt?: string;
}

export function createManualBrowsers(now: () => string = () => new Date().toISOString()) {
  const opened = new Map<string, string>();
  return {
    /* Records that the panel opened the browser for this thread. */
    mark(threadId: string, at?: string): void {
      opened.set(threadId, at ?? now());
    },
    has(threadId: string): boolean {
      return opened.has(threadId);
    },
    /* The session, while the browser behind it is still there. A browser that has gone takes its
       session with it and is forgotten, so the answer stays the same when it is asked again. */
    session(threadId: string, alive: boolean): ManualBrowserSession | undefined {
      const at = opened.get(threadId);
      if (at === undefined) return undefined;
      if (!alive) {
        opened.delete(threadId);
        return undefined;
      }
      return { browserId: threadId, title: 'Your Chrome', status: 'running', lastActivityAt: at };
    },
  };
}

export type ManualBrowsers = ReturnType<typeof createManualBrowsers>;
