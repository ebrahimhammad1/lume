/* Serve the panel preview: the built app's stylesheet plus a bundle of the real components,
   then screenshot it. node tests/perf/preview-server.mjs */
import { createServer } from 'node:http';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const assets = readdirSync('dist/web/assets');
const css = assets.filter((name) => name.endsWith('.css'));
const stylesheet = readFileSync(join('dist/web/assets', css[0]), 'utf8');
const bundle = readFileSync('/tmp/preview/app.js', 'utf8');

const html = `<!doctype html><html><head><meta charset="utf-8"><style>${stylesheet}</style></head>
<body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;

const server = createServer((request, response) => {
  if (request.url === '/app.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end(bundle);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(html);
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const { port } = server.address();
const url = `http://127.0.0.1:${port}/`;

const shot = spawn(
  process.execPath,
  ['tests/perf/screenshot.mjs', url, '/downloads/browser-panel.png', '6000'],
  { stdio: 'inherit' },
);
await new Promise((done) => shot.on('close', done));
server.close();
writeFileSync('/tmp/preview/url.txt', url);
process.exit(0);
