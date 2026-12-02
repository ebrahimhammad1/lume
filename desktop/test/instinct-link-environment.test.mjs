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

test('the packaged app points the link at the bundled bridge and Python', async () => {
  const main = await readFile(new URL('../main/main.mjs', import.meta.url), 'utf8');
  const helper = main.slice(
    main.indexOf('function instinctBridgeEnvironment()'),
    main.indexOf('function baseEnvironment()'),
  );
  assert.ok(helper.includes("join(engineRoot, 'python', 'python.exe')"));
  assert.ok(helper.includes("join(engineRoot, 'instinct-bridge/nodbridge')"));
  assert.ok(helper.includes('"-m","nodbridge"'));
  assert.ok(helper.includes("join(profileRoot, 'instinct-link', 'nod-bridge')"));
  assert.ok(helper.includes('process.env.NOD_INSTINCT_LINK_COMMAND || python'));
  assert.ok(helper.includes('!process.env.NOD_TG_API_ID'));
  assert.ok(helper.includes('!process.env.NOD_TG_API_HASH'));
  assert.ok(main.includes('...instinctBridgeEnvironment(),'));
});

test('the build puts the bridge and its Python inside the engine folder', async () => {
  const build = await readFile(new URL('../scripts/build-windows.mjs', import.meta.url), 'utf8');
  const bundle = await readFile(
    new URL('../scripts/instinct-bridge-bundle.mjs', import.meta.url),
    'utf8',
  );
  assert.ok(build.includes('await bundleInstinctBridge({ root, engine });'));
  assert.ok(bundle.includes("join(root, 'instinct-bridge/nodbridge')"));
  assert.ok(bundle.includes('https://www.python.org/ftp/python/'));
  assert.ok(bundle.includes('PYTHON_SHA256'));
  assert.ok(bundle.includes("['telethon', '1.46.0']"));
});
