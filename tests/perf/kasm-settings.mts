/* The viewer's own settings, tried inside the panel's iframe: the whole desktop fitted with local
   scaling, clipped at 1:1, and with the video path turned off. Same viewer, same session; only
   the URL settings change. */
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const page = (text) =>
  `<!doctype html><html><body style="margin:0;height:100vh;background:#0d1b2a;color:#e0e1dd;display:grid;place-items:center;font:700 60px system-ui">${text}</body></html>`;

const screen = spawn('/tmp/xvfb-test.sh', [':99', '-screen', '0', '1920x1080x24'], {
  stdio: 'ignore',
});
await sleep(4000);

const assets = readdirSync('/home/sandbox/w/lume/dist/web/assets');
const stylesheet = readFileSync(
  join('/home/sandbox/w/lume/dist/web/assets', assets.find((name) => name.endsWith('.css'))),
  'utf8',
);
const bundle = readFileSync('/tmp/preview/app.js', 'utf8');
const appHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${stylesheet}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;

const proxy = (request, response) => {
  const upstream = httpRequest(
    {
      host: '127.0.0.1',
      port: 6901,
      method: request.method,
      path: request.url.replace(/^\/viewer/, '') || '/',
      headers: { ...request.headers, host: '127.0.0.1:6901' },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on('error', () => response.writeHead(502).end());
  request.pipe(upstream);
};

const server = createServer((request, response) => {
  const url = request.url ?? '';
  if (url.startsWith('/app.js')) {
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end(bundle);
    return;
  }
  if (url.startsWith('/viewer')) return proxy(request, response);
  if (url.startsWith('/live')) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page("LUME'S BROWSER - drawn on KasmVNC"));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(appHtml);
});
server.on('upgrade', (request, socket, head) => {
  const upstream = connect(6901, '127.0.0.1', () => {
    const path = (request.url ?? '/').replace(/^\/viewer/, '') || '/';
    upstream.write(
      `${request.method} ${path} HTTP/1.1\r\n${Object.entries({ ...request.headers, host: '127.0.0.1:6901' })
        .map(([key, value]) => `${key}: ${value}`)
        .join('\r\n')}\r\n\r\n`,
    );
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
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
    `${origin}/live`,
  ],
  { env: { ...process.env, DISPLAY: ':99' }, stdio: 'ignore' },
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
await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
});

const look = async (label, settings, file) => {
  const view = encodeURIComponent(`/viewer/?${settings}`);
  await send('Page.navigate', { url: `${origin}/?page=panel&view=${view}&backend=lume` });
  await sleep(10000);
  const png = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(file, Buffer.from(png.data, 'base64'));
  const answer = await send('Runtime.evaluate', {
    expression: `(() => {
      const inside = document.querySelector('iframe')?.contentDocument;
      if (!inside) return JSON.stringify({ frame: false });
      const canvas = [...inside.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
      if (!canvas) return JSON.stringify({ canvases: inside.querySelectorAll('canvas').length });
      const context = canvas.getContext('2d');
      const at = (x, y) => [...context.getImageData(Math.min(x, canvas.width - 1), Math.min(y, canvas.height - 1), 1, 1).data].join(',');
      const box = canvas.getBoundingClientRect();
      return JSON.stringify({
        size: [canvas.width, canvas.height], box: [Math.round(box.width), Math.round(box.height)],
        top: at(200, 60), middle: at(200, Math.round(canvas.height / 2)), bottom: at(200, canvas.height - 30),
        view: [inside.defaultView.innerWidth, inside.defaultView.innerHeight],
      });
    })()`,
    returnByValue: true,
  });
  process.stdout.write(`${label}: ${answer.result.value}\n  wrote ${file}\n`);
};

await look('default (resize=remote)', 'autoconnect=1', '/downloads/setting-remote.png');
await look('resize=scale', 'autoconnect=1&resize=scale', '/downloads/setting-scale.png');
await look('resize=off', 'autoconnect=1&resize=off', '/downloads/setting-off.png');

viewer.kill('SIGKILL');
chromeA.kill('SIGKILL');
screen.kill('SIGKILL');
server.close();
process.exit(0);
