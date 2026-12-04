/* The whole thing on one Linux box, as far as it goes without a container runtime:
   - the container's own Xvfb wrapper starting KasmVNC on :99 (viewer 6901) with a real Chromium
     drawing on it: that is Lume's browser,
   - a second, separate KasmVNC on :98 (viewer 6902) with another real Chromium: that is the
     separate Kasm browser the switch can choose,
   - the app's own Browser page and chat panel rendered in a real browser with the app's
     stylesheet, pointed at those viewers,
   - a top-level shot of each viewer as a control, so a blank panel can be told apart from a
     blank viewer.
   Then it probes both browsers the way the switch does. */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  probeKasmvncBrowser,
  createSelectableBrowserComputer,
} from '/home/sandbox/w/lume/src/providers/kasmvnc-browser/index.ts';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const page = (text, background, color) =>
  `<!doctype html><html><body style="margin:0;height:100vh;background:${background};color:${color};display:grid;place-items:center;font:700 60px system-ui">${text}</body></html>`;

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

/* The app's pages, with the real components and the real stylesheet, and two real pages for the
   two browsers to show. */
const assets = readdirSync('/home/sandbox/w/lume/dist/web/assets');
const stylesheet = readFileSync(
  join('/home/sandbox/w/lume/dist/web/assets', assets.find((name) => name.endsWith('.css'))),
  'utf8',
);
const bundle = readFileSync('/tmp/preview/app.js', 'utf8');
const appHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${stylesheet}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;
const server = createServer((request, response) => {
  const url = request.url ?? '';
  if (url.startsWith('/app.js')) {
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end(bundle);
    return;
  }
  if (url.startsWith('/live')) {
    const lume = url.startsWith('/live/lume');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      lume
        ? page("LUME'S BROWSER - drawn on KasmVNC", '#0d1b2a', '#e0e1dd')
        : page('SEPARATE KASM BROWSER', '#3d0d1b', '#e0e1dd'),
    );
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(appHtml);
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const origin = `http://127.0.0.1:${server.address().port}`;

await sleep(4000);
const chromeA = spawn(
  '/usr/bin/google-chrome',
  [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--user-data-dir=/tmp/demo-a',
    '--remote-debugging-port=9222',
    '--window-size=1440,900',
    '--no-first-run',
    `${origin}/live/lume`,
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
    `${origin}/live/kasm`,
  ],
  { env: { ...process.env, DISPLAY: ':98' }, stdio: 'ignore' },
);
await sleep(4000);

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
const log = [];
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data));
  const resolve = pending.get(message.id);
  if (resolve) {
    pending.delete(message.id);
    resolve(message.result);
    return;
  }
  if (message.method === 'Log.entryAdded')
    log.push(`${message.params.entry.level}: ${message.params.entry.text}`);
  if (message.method === 'Runtime.consoleAPICalled')
    log.push(
      `console.${message.params.type}: ${message.params.args.map((arg) => arg.value ?? arg.description).join(' ')}`,
    );
  if (message.method === 'Runtime.exceptionThrown')
    log.push(`exception: ${message.params.exceptionDetails.text}`);
});
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const call = ++id;
    pending.set(call, resolve);
    socket.send(JSON.stringify({ id: call, method, params }));
  });
await send('Page.enable');
await send('Log.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
});

const shoot = async (url, file, wait = 11000) => {
  log.length = 0;
  await send('Page.navigate', { url });
  await sleep(wait);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
  const shape = await send('Runtime.evaluate', {
    expression:
      `JSON.stringify({ canvases: document.querySelectorAll('canvas').length,` +
      ` videos: [...document.querySelectorAll('video')].map((v) => ({w: v.width, h: v.height, ready: v.readyState, error: v.error && v.error.code})),` +
      ` iframes: [...document.querySelectorAll('iframe')].map((f) => f.src) })`,
    returnByValue: true,
  });
  process.stdout.write(`wrote ${file} ${shape.result.value}\n`);
  if (log.length) process.stdout.write(`  console: ${log.slice(0, 8).join(' | ')}\n`);
};

await shoot('http://127.0.0.1:6902/', '/downloads/control-6902.png');
await shoot(`${origin}/?page=panel&view=http://127.0.0.1:6902&backend=kasm`, '/downloads/panel-kasm.png');
await shoot(`${origin}/?page=browser&view=http://127.0.0.1:6901`, '/downloads/browser-page-kasm.png');
await shoot(`${origin}/?page=panel&view=http://127.0.0.1:6901&backend=lume`, '/downloads/panel-lume.png');

process.stdout.write(
  `lume browser probe (9222): ${JSON.stringify(await probeKasmvncBrowser('http://127.0.0.1:9222'))}\n`,
);
process.stdout.write(
  `separate kasm probe (9223): ${JSON.stringify(await probeKasmvncBrowser('http://127.0.0.1:9223'))}\n`,
);

const names = { nod: 'lume', kasmvnc: 'kasm' };
const fake = (name) => ({ act: async () => ({ text: name, url: '' }) });
for (const wanted of ['nod', 'kasmvnc'] as const) {
  const selected = createSelectableBrowserComputer({
    nod: fake('lume') as never,
    kasmvnc: fake('kasm') as never,
    probe: () => probeKasmvncBrowser('http://127.0.0.1:9223'),
    preferred: async () => wanted,
  });
  const answer = await selected.act('demo-thread', { action: 'snapshot' });
  process.stdout.write(`switch set to ${names[wanted]} -> session uses ${answer.text}\n`);
}

viewer.kill('SIGKILL');
chromeA.kill('SIGKILL');
chromeB.kill('SIGKILL');
lumeScreen.kill('SIGKILL');
kasmScreen.kill('SIGKILL');
server.close();
process.exit(0);
