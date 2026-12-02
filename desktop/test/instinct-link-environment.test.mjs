// The packaged engine only receives the environment baseEnvironment() allows.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('the packaged engine receives the Instinct link settings', async () => {
  const main = await readFile(new URL('../main/main.mjs', import.meta.url), 'utf8');
  const start = main.indexOf('function baseEnvironment()');
  const allowlist = main.slice(start, main.indexOf('.filter((key) =>', start));
  for (const key of [
    'NOD_INSTINCT_LINK_COMMAND',
    'NOD_INSTINCT_LINK_ARGS',
    'NOD_INSTINCT_LINK_ROOT',
  ])
    assert.ok(allowlist.includes(`'${key}'`), `${key} must reach the engine`);
  const fork = main.slice(main.indexOf('utilityProcess.fork(join(engineRoot'));
  assert.ok(fork.includes('env: environment'));
});
