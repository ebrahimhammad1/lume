/* Measures the browser live view on this machine: frames per second delivered by
   computer.view(), the size of each frame, and how long one scroll, one pointer move and
   one screenshot take. Run it under an X server:

     xvfb-run -a --server-args="-screen 0 1920x1080x24" \
       node_modules/.bin/tsx tests/perf/live-view.mts

   It uses the same provider, the same native daemon binary and the same Chromium flags the
   app uses, so the numbers describe this code path, not a mock. */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAgentBrowserComputer } from '../../src/providers/agent-browser/index.ts';

const root = '/tmp/lume-perf';
rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });

const rows = Array.from(
  { length: 160 },
  (_, index) =>
    `<article><h2>Post ${index}</h2><p>${'Body text for the feed. '.repeat(12)}</p><div class="swatch"></div></article>`,
).join('');

const page = `<!doctype html><meta charset="utf-8"><title>Feed</title>
<style>
  body { margin: 0; font: 16px system-ui; background: #f0f2f5; }
  article { margin: 12px auto; width: 600px; padding: 12px; background: #fff; border-radius: 8px; }
  .swatch { height: 180px; border-radius: 6px;
    background: linear-gradient(120deg, #4b6cb7, #182848); animation: hue 6s linear infinite; }
  @keyframes hue { from { filter: hue-rotate(0deg); } to { filter: hue-rotate(360deg); } }
</style>
<body>${rows}<script>
  let n = 0;
  setInterval(() => { document.querySelectorAll('article')[n++ % 160].style.opacity = 0.85 + (n % 3) * 0.05; }, 50);
</script>`;

const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(page);
});
await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no fixture port');
const url = `http://127.0.0.1:${address.port}/`;

const computer = createAgentBrowserComputer({
  dataRoot: root,
  executable: resolve('node_modules/@agent-browser/cli-linux-x64-gnu/bin/agent-browser'),
  browserExecutable: '/usr/bin/google-chrome',
  platform: 'linux',
  headless: false,
  sandbox: false,
  maxLiveSessions: 2,
  privateNetwork: true,
  viewport: { width: 1440, height: 900 },
});

const id = 'perf-thread';
const started = performance.now();
const mark = (label: string) => {
  process.stdout.write(`${label} at ${Math.round(performance.now() - started)} ms\n`);
};

await computer.act(id, { action: 'open', url });
mark('open');
await computer.act(id, { action: 'scroll', direction: 'down', amount: 400 });
await new Promise((resolve) => setTimeout(resolve, 800));

/* Frames: consume the real view() generator for six seconds. */
const controller = new AbortController();
const frames: Array<{ at: number; bytes: number }> = [];
const reading = (async () => {
  try {
    for await (const frame of computer.view(id, controller.signal)) {
      frames.push({ at: performance.now(), bytes: frame.length });
    }
  } catch (error) {
    process.stdout.write(`view ended: ${String(error)}\n`);
  }
})();
await new Promise((resolve) => setTimeout(resolve, 6000));
controller.abort();
await reading;

const span = frames.length > 1 ? frames.at(-1)!.at - frames[0].at : 0;
const gaps = frames.slice(1).map((frame, index) => frame.at - frames[index].at).sort((a, b) => a - b);
const bytes = frames.reduce((total, frame) => total + frame.bytes, 0);
const median = (values: number[]) =>
  values.length ? values[Math.floor(values.length / 2)] : Number.NaN;
process.stdout.write(
  JSON.stringify(
    {
      frames: frames.length,
      spanMs: Math.round(span),
      fps: Number(((frames.length - 1) / (span / 1000)).toFixed(1)),
      meanFrameKb: Number((bytes / Math.max(1, frames.length) / 1024).toFixed(1)),
      medianGapMs: Math.round(median(gaps)),
      p95GapMs: Math.round(gaps[Math.floor(gaps.length * 0.95)] ?? Number.NaN),
      bytesPerSecondKb: Number((bytes / (span / 1000) / 1024).toFixed(0)),
    },
    null,
    2,
  ) + '\n',
);

/* Input: one scroll, one pointer move, one screenshot, three times each. */
for (const action of ['scroll', 'move', 'screenshot'] as const) {
  const times: number[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const at = performance.now();
    if (action === 'scroll')
      await computer.act(id, { action: 'scroll', direction: 'down', amount: 800 });
    else if (action === 'move')
      await computer.control(id, { type: 'mouse', event: 'move', x: 0.5, y: 0.5 });
    else await computer.screenshot(id);
    times.push(performance.now() - at);
  }
  process.stdout.write(
    `${action}: ${times.map((time) => Math.round(time)).join(' ms, ')} ms\n`,
  );
}

await computer.act(id, { action: 'close' }).catch(() => {});
await computer.dispose?.();
server.close();
process.exit(0);
