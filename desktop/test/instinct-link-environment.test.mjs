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
    main.indexOf('function instinctBridgeEnvironment('),
    main.indexOf('function baseEnvironment()'),
  );
  assert.ok(helper.includes("join(engineRoot, 'python', 'python.exe')"));
  assert.ok(helper.includes("join(engineRoot, 'instinct-bridge/nodbridge')"));
  assert.ok(helper.includes('"-m","nodbridge"'));
  assert.ok(helper.includes("join(profileRoot, 'instinct-link', 'nod-bridge')"));
  assert.ok(helper.includes('process.env.NOD_INSTINCT_LINK_COMMAND || python'));
  // The Telegram app comes from Lume's settings unless the environment has one, and the
  // link stays dark until both halves exist.
  assert.ok(helper.includes('process.env.NOD_TG_API_ID || telegram?.apiId'));
  assert.ok(helper.includes('process.env.NOD_TG_API_HASH || telegram?.apiHash'));
  assert.ok(helper.includes('!apiId'));
  assert.ok(helper.includes('!apiHash'));
  assert.ok(helper.includes('NOD_TG_API_ID: apiId'));
  assert.ok(main.includes('...instinctBridgeEnvironment(storedTelegram),'));
  assert.ok(main.includes('await settings.telegram()'));
});

test('the Telegram app can be saved in Lume instead of the environment', async () => {
  const main = await readFile(new URL('../main/main.mjs', import.meta.url), 'utf8');
  assert.ok(main.includes("ipcMain.handle('nod:settings:telegram'"));
  assert.ok(main.includes('settings.saveTelegram(value)'));
  const preload = await readFile(new URL('../preload/engine.cjs', import.meta.url), 'utf8');
  assert.ok(preload.includes("invoke('nod:settings:telegram', input)"));
  const settings = await readFile(new URL('../main/settings.mjs', import.meta.url), 'utf8');
  assert.ok(settings.includes('saveTelegram(input)'));
  assert.ok(settings.includes('await protect(telegramAppId('));
  assert.ok(settings.includes('await protect(telegramApiHash('));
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
  // The import check must not leave __pycache__ in the payload.
  assert.ok(bundle.includes("['-B', '-c', 'import telethon, nodbridge"));
  assert.ok(bundle.includes('PYTHONDONTWRITEBYTECODE'));
  assert.ok(bundle.includes('async function dropBytecode('));
  assert.ok(bundle.includes('(await dropBytecode(python)) + (await dropBytecode(target))'));
});
