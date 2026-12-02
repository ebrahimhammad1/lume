// Serves the runtime archive over HTTP for the Windows smoke test and records every
// request, so the test can tell a download from a copy of the file beside the installer.
import { createReadStream, appendFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const [directory, port, logPath] = process.argv.slice(2);
if (!directory || !port || !logPath) {
  console.error('usage: runtime-server.mjs <directory> <port> <request-log>');
  process.exit(2);
}
const name = 'lume-Runtime-win32-x64.tar.gz';
const archive = join(directory, name);
const bytes = statSync(archive).size;

createServer((request, response) => {
  appendFileSync(logPath, `${request.method} ${request.url}\n`);
  if (!request.url.startsWith(`/${name}`)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-length': bytes, 'content-type': 'application/octet-stream' });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  createReadStream(archive).pipe(response);
}).listen(Number(port), '127.0.0.1', () => console.log(`serving ${name} on ${port}`));
