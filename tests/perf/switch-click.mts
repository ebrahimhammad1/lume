/* The switch clicked in the panel, and the panel's Open full page clicked, in a real browser:
   what the buttons actually send and where they actually go. */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const lumeScreen = spawn('/tmp/xvfb-test.sh', [':99', '-screen', '0', '1920x1080x24'], {
  stdio: 'ignore',
});
const kasmScreen = spawn(
  '/tmp/kasm/usr/bin/Xkasmvnc',
  [
    ':98',
    '-geometry',
    '1440x900',
    '-depth',
    '24',
    '-httpd',
    '/tmp/kasm/usr/share/kasmvnc/www',
    '-websocketPort',
    '6902',
    '-SecurityTypes',
    'None',
    '-interface',
    '127.0.0.1',
    '-DisableBasicAuth',
    '-AlwaysShared',
  ],
  { stdio: 'ignore' },
);
await sleep(4000);

const assets = readdirSync('/home/sandbox/w/lume/dist/web/assets');
const stylesheet = readFileSync(
  join('/home/sandbox/w/lume/dist/web/assets', assets.find((name) => name.endsWith('.css'))),
  'utf8',
);
const bundle = readFileSync('/tmp/preview/app.js', 'utf8');
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${stylesheet}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;
const server = createServer((request, response) => {
  if ((request.url ?? '').startsWith('/app.js')) {
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end(bundle);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(html);
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const origin = `http://127.0.0.1:${server.address().port}`;

const chromeA = spawn(
  '/usr/bin/google-chrome',
  [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--user-data-dir=/tmp/demo-a',
    '--remote-debugging-port=9222',
    '--window-size=1440,900',
    '--no-first-run',
    'about:blank',
  ],
  { env: { ...process.env, DISPLAY: ':99' }, stdio: 'ignore' },
);
const chromeB = spawn(
  '/usr/bin/google-chrome',
  [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--user-data-dir=/tmp/demo-b',
    '--remote-debugging-port=9223',
    '--window-size=1440,900',
    '--no-first-run',
    'about:blank',
  ],
  { env: { ...process.env, DISPLAY: ':98' }, stdio: 'ignore' },
);

const viewer = spawn(
  '/usr/bin/google-chrome',
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=9333',
    '--window-size=1440,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let target;
for (let attempt = 0; attempt < 60 && !target; attempt += 1) {
  await sleep(250);
  try {
    const list = await (await fetch('http://127.0.0.1:9333/json/list')).json();
    target = list.find((item) => item.type === 'page');
  } catch {}
}
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ready) => socket.addEventListener('open', ready));
let id = 0;
const pending = new Map();
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data));
  const resolve = pending.get(message.id);
  if (resolve) {
    pending.delete(message.id);
    resolve(message.result);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const call = ++id;
    pending.set(call, resolve);
    socket.send(JSON.stringify({ id: call, method, params }));
  });
const evaluate = async (expression) => {
  const answer = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return answer.result?.value;
};
await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
});

await send('Page.navigate', {
  url: `${origin}/?page=panel&view=http://127.0.0.1:6901&viewKasm=http://127.0.0.1:6902&backend=lume`,
});
await sleep(9000);

process.stdout.write(
  `before the click: ${await evaluate(`JSON.stringify({
    frame: document.querySelector('iframe')?.src,
    pressed: [...document.querySelectorAll('.browser-switch button')].map((b) => [b.textContent.trim(), b.getAttribute('aria-pressed')]),
  })`)}\n`,
);

/* Every request the panel makes from here on, so the switch's own call is on the record. */
await evaluate(`(() => {
  window.__calls = [];
  const original = window.fetch;
  window.fetch = (input, init) => {
    window.__calls.push([String(input && input.url ? input.url : input), init?.method ?? 'GET', init?.body ?? null]);
    return original(input, init);
  };
  return true;
})()`);

const clickedKasm = await evaluate(`(() => {
  const button = [...document.querySelectorAll('.browser-switch button')].find((b) => b.textContent.trim() === 'Kasm');
  if (!button) return 'no Kasm button';
  if (button.disabled) return 'Kasm button disabled';
  button.click();
  return 'clicked';
})()`);
await sleep(2500);
process.stdout.write(
  `clicked Kasm: ${clickedKasm}\n  after the click: ${await evaluate(`JSON.stringify({
    frame: document.querySelector('iframe')?.src,
    pressed: [...document.querySelectorAll('.browser-switch button')].map((b) => [b.textContent.trim(), b.getAttribute('aria-pressed')]),
    calls: window.__calls,
  })`)}\n`,
);

const clickedFullPage = await evaluate(`(() => {
  const button = [...document.querySelectorAll('.browser-panel-header button')].find((b) => b.textContent.trim() === 'Open full page');
  if (!button) return 'no Open full page button';
  button.click();
  return 'clicked';
})()`);
await sleep(1500);
process.stdout.write(
  `clicked Open full page: ${clickedFullPage} -> ${await evaluate(`location.pathname + location.search`)}\n`,
);

viewer.kill('SIGKILL');
chromeA.kill('SIGKILL');
chromeB.kill('SIGKILL');
lumeScreen.kill('SIGKILL');
kasmScreen.kill('SIGKILL');
server.close();
process.exit(0);
