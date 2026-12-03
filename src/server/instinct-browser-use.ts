import { randomUUID } from 'node:crypto';

/* The Browser page finds the session it may show from a turn event: readCurrentBrowser in app.ts
   only returns a browser whose turn has a 'browser' tool event. A step Instinct takes through its
   control channel is a browser use like any other, so it records one too; without it the page
   keeps saying the browser appears only when Lume uses it, even while Instinct is driving it. */

export type BrowserUseQuery = (
  sql: string,
  values: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

export interface BrowserUseInput {
  ownerId: string;
  threadId: string;
  /* The session the browser step ran on; the page shows this id and streams it. */
  browserId: string;
  newId?: () => string;
}

/* One turn event, on the turn that is waiting for Instinct's answer, and the turn pointed at the
   session the step ran on. Returns false when the thread has no turn to attach to. */
export async function recordInstinctBrowserUse(query: BrowserUseQuery, input: BrowserUseInput) {
  const turn = await query(
    `SELECT id FROM turns WHERE owner_id=$1 AND thread_id=$2
     ORDER BY (finished_at IS NULL) DESC, created_at DESC, id DESC LIMIT 1`,
    [input.ownerId, input.threadId],
  );
  const turnId = turn.rows[0]?.id;
  if (typeof turnId !== 'string') return false;
  await query('UPDATE turns SET session_id=$1 WHERE id=$2 AND owner_id=$3 AND session_id<>$1', [
    input.browserId,
    turnId,
    input.ownerId,
  ]);
  await query(
    "INSERT INTO turn_events(id,turn_id,type,summary,browser_id) VALUES($1,$2,'tool_complete','browser',$3)",
    [(input.newId ?? randomUUID)(), turnId, input.browserId],
  );
  return true;
}
