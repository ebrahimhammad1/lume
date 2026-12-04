/* End to end measurement of the live view: a real daemon and a real Chromium render a page,
   the provider's view() feeds an HTTP stream exactly like the app's route does, and a second
   headless Chrome draws that stream with the old strategy and with the new one.

   xvfb-run -a --server-args="-screen 0 1920x1080x24" \
     node_modules/.bin/tsx tests/perf/live-view-browser.mts
*/
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAgentBrowserComputer } from '../../src/providers/agent-browser/index.ts';

const root = '/tmp/lume-perf-browser';
rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });

const rows = Array.from(
  { length: 160 },
  (_, index) =>
    `<article><h2>Post ${index}</h2><p>${'Body text for the feed. '.repeat(12)}</p><div class="swatch"></div></article>`,
).join('');
const page = `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:16px system-ui}article{margin:12px auto;width:600px;padding:12px;background:#fff}.swatch{height:180px;background:linear-gradient(120deg,#4b6cb7,#182848);animation:hue 6s linear infinite}@keyframes hue{from{filter:hue-rotate(0deg)}to{filter:hue-rotate(360deg)}}</style><body>${rows}<script>let n=0;setInterval(()=>{document.querySelectorAll('article')[n++%160].style.opacity=0.85+(n%3)*0.05},50)</script>`;

const computer = createAgentBrowserComputer({
  dataRoot: root,
  executable: resolve('node_modules/@agent-browser/cli-linux-x64-gnu/bin/agent-browser'),
  browserExecutable: '/usr/bin/google-chrome',
  platform: 'linux',
  headless: false,
  sandbox: false,
  privateNetwork: true,
  maxLiveSessions: 2,
  viewport: { width: 1440, height: 900 },
});

const results: unknown[] = [];
let viewing = false;
let stopping = false;
const clients = new Set<import('node:http').ServerResponse>();
let pump: Promise<void> | undefined;
function startPump() {
  if (pump) return;
  pump = (async () => {
    const controller = new AbortController();
    try {
      for await (const frame of computer.view('perf-thread', controller.signal)) {
        if (stopping) break;
        const length = Buffer.alloc(4);
        length.writeUInt32BE(frame.length);
        for (const client of clients) {
          client.write(length);
          client.write(frame);
        }
      }
    } catch (error) {
      process.stdout.write(`frames ended: ${String(error)}\n`);
    }
  })();
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/page') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#111;color:#fff}</style><div id="root"></div><script src="/bundle.js"></script>`,
    );
    return;
  }
  if (url.pathname === '/bundle.js') {
    const bundle = execFileSync(
      resolve('node_modules/.bin/esbuild'),
      ['tests/perf/page-entry.tsx', '--bundle', '--format=esm', '--loader:.tsx=tsx', '--define:process.env.NODE_ENV="production"'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end(bundle);
    return;
  }
  if (url.pathname === '/result') {
    let body = '';
    for await (const chunk of request) body += chunk;
    results.push(JSON.parse(body));
    process.stdout.write(`result ${body}\n`);
    response.writeHead(204).end();
    return;
  }
  if (url.pathname === '/frames') {
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
    });
    viewing = true;
    clients.add(response);
    response.on('close', () => clients.delete(response));
    startPump();
    return;
  }
  response.writeHead(404).end();
});
await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no port');
const origin = `http://127.0.0.1:${address.port}`;

const fixture = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(page);
});
await new Promise<void>((ready) => fixture.listen(0, '127.0.0.1', ready));
const fixtureAddress = fixture.address();
if (!fixtureAddress || typeof fixtureAddress === 'string') throw new Error('no fixture port');

await computer.act('perf-thread', { action: 'open', url: `http://127.0.0.1:${fixtureAddress.port}/` });
await computer.act('perf-thread', { action: 'scroll', direction: 'down', amount: 600 });
await new Promise((resolve) => setTimeout(resolve, 600));

const viewer = spawn(
  '/usr/bin/google-chrome',
  ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', `${origin}/page`],
  { stdio: 'ignore' },
);

const deadline = Date.now() + 30_000;
while (results.length < 2 && Date.now() < deadline)
  await new Promise((resolve) => setTimeout(resolve, 200));
stopping = true;
viewer.kill('SIGKILL');
await computer.act('perf-thread', { action: 'close' }).catch(() => {});
await computer.dispose?.();
server.close();
fixture.close();
process.stdout.write(`viewing=${viewing} results=${results.length}\n`);
process.exit(results.length === 2 ? 0 : 1);
