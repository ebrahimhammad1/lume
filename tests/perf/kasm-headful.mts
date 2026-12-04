/* The panel and the Browser page in a headful Chrome on an X display, captured from the display
   itself: what a person sitting in front of the app would see, not a headless compositor shot.
   Two real KasmVNC sessions: Lume's own browser on :99 (viewer 6901) and the separate Kasm
   browser on :98 (viewer 6902), the pair the switch chooses between. */
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
for (const profile of ['/tmp/demo-a', '/tmp/demo-b', '/tmp/demo-app'])
  rmSync(profile, { recursive: true, force: true });
const page = (text, background) =>
  `<!doctype html><html><body style="margin:0;height:100vh;background:${background};color:#e0e1dd;display:grid;place-items:center;font:700 60px system-ui">${text}</body></html>`;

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
const appScreen = spawn('/usr/bin/Xvfb', [':97', '-screen', '0', '1440x900x24'], { stdio: 'ignore' });
await sleep(4000);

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
    response.end(lume ? page("LUME'S BROWSER", '#0d1b2a') : page('SEPARATE KASM BROWSER', '#3d0d1b'));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(appHtml);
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
    '--hide-crash-restore-bubble',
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
    '--hide-crash-restore-bubble',
    `${origin}/live/kasm`,
  ],
  { env: { ...process.env, DISPLAY: ':98' }, stdio: 'ignore' },
);
const app = spawn(
  '/usr/bin/google-chrome',
  [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--user-data-dir=/tmp/demo-app',
    '--remote-debugging-port=9444',
    '--window-size=1440,900',
    '--window-position=0,0',
    '--no-first-run',
    '--hide-crash-restore-bubble',
    '--no-default-browser-check',
    'about:blank',
  ],
  { env: { ...process.env, DISPLAY: ':97' }, stdio: 'ignore' },
);

let target;
for (let attempt = 0; attempt < 60 && !target; attempt += 1) {
  await sleep(250);
  try {
    const list = await (await fetch('http://127.0.0.1:9444/json/list')).json();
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
await send('Page.enable');

const look = async (label, url, file, wait = 13000) => {
  await send('Page.navigate', { url });
  await sleep(wait);
  execFileSync('/usr/bin/scrot', ['-o', file], { env: { ...process.env, DISPLAY: ':97' } });
  const shape = await send('Runtime.evaluate', {
    expression: `JSON.stringify({ iframes: [...document.querySelectorAll('iframe')].map((f) => f.src), text: document.body.innerText.slice(0, 80) })`,
    returnByValue: true,
  });
  process.stdout.write(`${label}: ${shape.result.value}\n  wrote ${file}\n`);
};

await look(
  'panel, Lume backend',
  `${origin}/?page=panel&view=http://127.0.0.1:6901&backend=lume`,
  '/downloads/headful-panel.png',
);
await look(
  'panel, Kasm backend',
  `${origin}/?page=panel&view=http://127.0.0.1:6902&backend=kasm`,
  '/downloads/headful-panel-kasm.png',
);
await look(
  'Browser page, Lume backend',
  `${origin}/?page=browser&view=http://127.0.0.1:6901&backend=lume`,
  '/downloads/headful-browser.png',
);

app.kill('SIGKILL');
chromeA.kill('SIGKILL');
chromeB.kill('SIGKILL');
lumeScreen.kill('SIGKILL');
kasmScreen.kill('SIGKILL');
appScreen.kill('SIGKILL');
server.close();
process.exit(0);
