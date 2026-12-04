/* Point 1 test, as close to the container as this box allows: the container's own Xvfb
   wrapper (paths pointed at the extracted KasmVNC), a real Chromium drawing on that display,
   our provider driving it over CDP, and the viewer streaming to a websocket client. */
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAgentBrowserComputer } from '/home/sandbox/w/lume/src/providers/agent-browser/index.ts';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const root = '/tmp/lume-kasm2';
rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });

const screen = spawn('/tmp/xvfb-test.sh', [':99', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], {
  stdio: 'ignore',
});
const probe = (path) =>
  new Promise((done) => {
    const call = httpRequest({ host: '127.0.0.1', port: 6901, path }, (response) => {
      response.resume();
      response.on('end', () => done(response.statusCode ?? 0));
    });
    call.on('error', () => done(0));
    call.end();
  });
let viewerStatus = 0;
for (let attempt = 0; attempt < 40 && viewerStatus !== 200; attempt += 1) {
  await sleep(250);
  viewerStatus = await probe('/');
}
process.stdout.write(`1. container Xvfb wrapper -> KasmVNC viewer on 6901: HTTP ${viewerStatus}\n`);

const fixture = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(
    `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:16px system-ui}div{height:120px;margin:12px;background:linear-gradient(120deg,#4b6cb7,#182848);animation:hue 5s linear infinite}@keyframes hue{from{filter:hue-rotate(0deg)}to{filter:hue-rotate(360deg)}}</style>` +
      Array.from({ length: 40 }, (_, index) => `<div>block ${index}</div>`).join(''),
  );
});
await new Promise((ready) => fixture.listen(0, '127.0.0.1', ready));
const url = `http://127.0.0.1:${fixture.address().port}/`;

const chrome = spawn(
  '/usr/bin/google-chrome',
  [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=9222',
    '--user-data-dir=/tmp/lume-kasm2/profile',
    '--window-size=1440,900',
    '--no-first-run',
    url,
  ],
  { env: { ...process.env, DISPLAY: ':99' }, stdio: 'ignore' },
);
let cdp;
for (let attempt = 0; attempt < 60 && !cdp; attempt += 1) {
  await sleep(250);
  try {
    cdp = await (await fetch('http://127.0.0.1:9222/json/version')).json();
  } catch {}
}
process.stdout.write(`2. Chromium drawing on that display: ${cdp ? 'yes' : 'NO'}\n`);

const computer = createAgentBrowserComputer({
  dataRoot: root,
  executable: resolve('/home/sandbox/w/lume/node_modules/@agent-browser/cli-linux-x64-gnu/bin/agent-browser'),
  cdpUrl: 'http://127.0.0.1:9222',
  platform: 'linux',
  headless: false,
  sandbox: false,
  privateNetwork: true,
  viewport: { width: 1440, height: 900 },
});
try {
  const started = performance.now();
  await computer.act('kasm', { action: 'open', url });
  const opened = Math.round(performance.now() - started);
  const shot = await computer.screenshot('kasm');
  const scrolled = await (async () => {
    const at = performance.now();
    await computer.act('kasm', { action: 'scroll', direction: 'down', amount: 900 });
    return Math.round(performance.now() - at);
  })();
  process.stdout.write(
    `3. our browser code driving that Chromium: open ${opened} ms, screenshot ${shot?.length ?? 0} bytes, scroll ${scrolled} ms\n`,
  );
} catch (error) {
  process.stdout.write(`3. our browser code failed: ${String(error)}\n`);
}

for (const [path, protocols] of [
  ['/websockify', ['binary']],
  ['/websockify', undefined],
]) {
  const outcome = await new Promise((done) => {
    let bytes = 0;
    const socket = new WebSocket(`ws://127.0.0.1:6901${path}`, protocols);
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('message', (event) => {
      bytes += event.data.byteLength ?? 0;
    });
    socket.addEventListener('error', () => done(`${path} ${protocols ?? 'no protocol'}: refused`));
    socket.addEventListener('open', () => {
      setTimeout(() => {
        socket.close();
        done(`${path} ${protocols ?? 'no protocol'}: open, ${bytes} bytes in 3 s`);
      }, 3000);
    });
  });
  process.stdout.write(`4. viewer socket ${outcome}\n`);
}

await computer.act('kasm', { action: 'close' }).catch(() => {});
await computer.dispose?.();
chrome.kill('SIGKILL');
screen.kill('SIGKILL');
fixture.close();
process.exit(0);
