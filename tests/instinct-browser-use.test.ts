import assert from 'node:assert/strict';
import test from 'node:test';
import {
  recordInstinctBrowserUse,
  type BrowserUseQuery,
} from '../src/server/instinct-browser-use.ts';

function recorder(turnId?: string) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query: BrowserUseQuery = async (sql, values) => {
    calls.push({ sql, values });
    return { rows: turnId && sql.includes('FROM turns') ? [{ id: turnId }] : [] };
  };
  return { calls, query };
}

test('a browser step records one turn event and points the turn at that session', async () => {
  const { calls, query } = recorder('turn-1');
  const recorded = await recordInstinctBrowserUse(query, {
    ownerId: 'owner-1',
    threadId: 'thread-1',
    browserId: 'browser-1',
    newId: () => 'event-1',
  });
  assert.equal(recorded, true);
  assert.equal(calls.length, 3);
  assert.match(calls[0]!.sql, /FROM turns WHERE owner_id=\$1 AND thread_id=\$2/);
  assert.deepEqual(calls[0]!.values, ['owner-1', 'thread-1']);
  assert.match(calls[1]!.sql, /^UPDATE turns SET session_id=\$1/);
  assert.deepEqual(calls[1]!.values, ['browser-1', 'turn-1', 'owner-1']);
  assert.match(calls[2]!.sql, /INSERT INTO turn_events/);
  assert.deepEqual(calls[2]!.values, ['event-1', 'turn-1', 'browser-1']);
});

test('the event is a completed browser tool call, which is what the page looks for', async () => {
  const { calls, query } = recorder('turn-2');
  await recordInstinctBrowserUse(query, {
    ownerId: 'owner-1',
    threadId: 'thread-1',
    browserId: 'browser-2',
    newId: () => 'event-2',
  });
  const insert = calls[2]!.sql;
  assert.match(insert, /'tool_complete'/);
  assert.match(insert, /'browser'/);
  assert.match(insert, /browser_id/);
});

test('a thread with no turn records nothing', async () => {
  const { calls, query } = recorder(undefined);
  const recorded = await recordInstinctBrowserUse(query, {
    ownerId: 'owner-1',
    threadId: 'thread-1',
    browserId: 'browser-1',
  });
  assert.equal(recorded, false);
  assert.equal(calls.length, 1);
});

test('a database failure reaches the caller, which is where it is logged and swallowed', async () => {
  const query: BrowserUseQuery = async () => {
    throw new Error('the database is down');
  };
  await assert.rejects(
    recordInstinctBrowserUse(query, {
      ownerId: 'owner-1',
      threadId: 'thread-1',
      browserId: 'browser-1',
    }),
    /the database is down/,
  );
});
