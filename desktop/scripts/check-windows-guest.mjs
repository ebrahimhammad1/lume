// Functional checks against the installed Lume app and its WSL guest.
// Runs on a disposable Windows runner after check-windows-startup.mjs has installed
// the app and imported the guest. Prints one FUNCTIONAL line per item and exits
// non-zero only when an item that can run here actually fails.
import { spawn } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = join(process.env.LOCALAPPDATA, 'Programs/lume');
const application = join(root, 'lume.exe');
// The packaged app keeps its profile under %APPDATA%\Lume (desktop/main/main.mjs
// sets userData to appData + 'lume' after the rename); 'nod' is the pre-rename name.
const profile = join(process.env.APPDATA, 'Lume/profiles/local');
const log = join(profile, 'logs/startup.log');
const wsl = join(process.env.SYSTEMROOT, 'System32/wsl.exe');
const failures = [];

function report(item, state, detail) {
  console.log(`FUNCTIONAL ${item} ${state} ${detail}`);
  if (state === 'FAIL') failures.push(`${item}: ${detail}`);
}

function execute(file, args, { env = {}, timeout = 120_000 } = {}) {
  return new Promise((accept) => {
    const child = spawn(file, args, {
      env: { ...process.env, WSL_UTF8: '1', ...env },
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', (bytes) => (out += bytes));
    child.stderr.on('data', (bytes) => (err += bytes));
    child.on('error', (error) => {
      clearTimeout(timer);
      accept({ code: -1, out, err: String(error.message || error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      accept({ code, out, err });
    });
  });
}

const guest = (distro, args, options) => execute(wsl, ['-d', distro, '--', ...args], options);
const docker = (distro, args, options) => guest(distro, ['docker', ...args], options);
const clean = (value) => value.replace(/\u0000/g, '').trim();

async function logLines() {
  return (await readFile(log, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean);
}

async function distroName() {
  const listed = await execute(wsl, ['--list', '--quiet']);
  return clean(listed.out)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^nod-[a-f0-9]{12}$/.test(line));
}

async function startApp() {
  const seen = (await logLines()).length;
  const child = spawn(application, [], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  const started = Date.now();
  for (;;) {
    const fresh = (await logLines()).slice(seen);
    const failed = fresh.find((line) => /Startup failed|Local runtime failed/.test(line));
    if (failed) return { ok: false, detail: failed.slice(0, 300) };
    if (fresh.find((line) => line.includes('Local runtime prepared.')))
      return { ok: true, detail: `prepared in ${Math.round((Date.now() - started) / 1000)}s` };
    if (Date.now() - started > 900_000)
      return { ok: false, detail: 'no prepared line within 900s' };
    await delay(2000);
  }
}

async function quitApp() {
  await execute(application, ['--quit'], { timeout: 60_000 });
  for (let attempt = 0; attempt < 120; attempt++) {
    const running = await execute('tasklist.exe', [
      '/FI',
      'IMAGENAME eq lume.exe',
      '/FO',
      'CSV',
      '/NH',
    ]);
    if (!running.out.includes('lume.exe')) return true;
    await delay(1000);
  }
  return false;
}

async function containers(distro) {
  const listed = await docker(distro, ['ps', '--format', '{{.Names}}\t{{.Image}}']);
  if (listed.code !== 0) throw new Error(`docker ps failed: ${clean(listed.err).slice(0, 200)}`);
  const rows = clean(listed.out)
    .split(/\r?\n/)
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length === 2);
  const pick = (needle) =>
    rows.find(([name, image]) => name.includes(needle) || image.includes(needle))?.[0];
  return {
    rows,
    workspace: pick('workspace'),
    browser: pick('browser'),
    postgres: pick('postgres'),
  };
}

// 1. The app starts and the WSL distro imports from the guest.
let distro;
try {
  await stat(application);
  const started = await startApp();
  if (!started.ok) {
    report(1, 'FAIL', `Lume did not reach a prepared runtime: ${started.detail}`);
  } else {
    distro = await distroName();
    const guestFile = join(root, 'resources/engine/windows-runtime/guest.tar.gz');
    const archive = await stat(guestFile).catch(() => null);
    const from = archive
      ? `the ${archive.size}-byte archive the installer placed`
      : 'the archive the installer placed, which Lume removes once it has imported it';
    if (!distro) report(1, 'FAIL', `no nod- distro registered (${started.detail})`);
    else report(1, 'PASS', `distro ${distro} imported from ${from} (${started.detail})`);
  }
} catch (error) {
  report(1, 'FAIL', String(error.message || error).slice(0, 300));
}

// 2. The browser option opens a session and a page loads.
try {
  if (!distro) throw new Error('no guest distro');
  const found = await containers(distro);
  if (!found.browser) throw new Error('no browser container');
  // The image carries node and answers on the worker's control socket, so ask it the way
  // the app does instead of relying on curl or wget, which this image does not carry.
  const ask = [
    'const net=require("node:net"),{randomUUID}=require("node:crypto");',
    'const id=randomUUID();',
    'const socket=net.connect("/data/control.sock");',
    'let buffer="";',
    'const request={type:"request",request:{id,namespace:"sk-000000000000000000000000",method:"act",threadId:"functional",input:{action:"open",url:"https://example.com"}}};',
    'const timer=setTimeout(()=>{console.error("no reply from the browser worker in 90s");process.exit(1)},90000);',
    'timer.unref();',
    'socket.on("connect",()=>socket.write(JSON.stringify(request)+"\\n"));',
    'socket.on("data",(chunk)=>{buffer+=chunk;const end=buffer.indexOf("\\n");if(end>=0){clearTimeout(timer);process.stdout.write(buffer.slice(0,end));socket.end();}});',
    'socket.on("error",(error)=>{clearTimeout(timer);console.error(error.message);process.exit(1)});',
  ].join('');
  const opened = await docker(distro, ['exec', found.browser, 'node', '-e', ask], {
    timeout: 180_000,
  });
  let reply;
  try {
    reply = JSON.parse(clean(opened.out));
  } catch {
    throw new Error(
      `the browser worker did not answer: code=${opened.code} ${clean(opened.err || opened.out).slice(0, 200)}`,
    );
  }
  if (reply.ok !== true)
    throw new Error(
      `the browser worker refused to open a page: ${clean(String(reply.error || ''))} ${clean(String(reply.detail || '')).slice(0, 160)}`,
    );
  const pageUrl = reply.result && reply.result.url;
  if (!pageUrl || new URL(pageUrl).origin !== 'https://example.com')
    throw new Error(`the browser opened ${pageUrl || 'nothing'} instead of https://example.com`);
  const viewer = await docker(distro, [
    'exec',
    found.browser,
    'sh',
    '-c',
    'command -v kasmvncserver || command -v Xvnc || command -v Xtigervnc || command -v Xvfb',
  ]);
  report(
    2,
    'PASS',
    `browser ${found.browser}: opened ${pageUrl} through the worker's control socket, viewer ${clean(viewer.out) || 'not found'}`,
  );
} catch (error) {
  report(2, 'FAIL', String(error.message || error).slice(0, 300));
}

// 3. File tools in the workspace container: write, read, edit, run.
try {
  if (!distro) throw new Error('no guest distro');
  const found = await containers(distro);
  if (!found.workspace) throw new Error('no workspace container');
  const script = [
    'set -e',
    'mkdir -p /workspace/functional',
    'printf alpha > /workspace/functional/notes.txt',
    'cat /workspace/functional/notes.txt',
    'printf "\\n---\\n"',
    'sed -i s/alpha/beta/ /workspace/functional/notes.txt',
    'cat /workspace/functional/notes.txt',
    'printf "\\n---\\n"',
    'echo $((6*7))',
    'printf "\\n---\\n"',
    'ls /workspace/functional',
    'rm -rf /workspace/functional',
  ].join('\n');
  const result = await docker(distro, ['exec', found.workspace, 'sh', '-c', script]);
  const [first, second, third] = clean(result.out)
    .split('---')
    .map((part) => part.trim());
  if (result.code !== 0) throw new Error(`exec failed: ${clean(result.err).slice(0, 200)}`);
  if (first !== 'alpha' || second !== 'beta' || third.split('\n')[0] !== '42')
    throw new Error(`unexpected output: ${JSON.stringify([first, second, third])}`);
  report(3, 'PASS', `workspace ${found.workspace}: read alpha, edit beta, run 42, list ok`);
} catch (error) {
  report(3, 'FAIL', String(error.message || error).slice(0, 300));
}

// 4. The Agent Chat page in the app window.
try {
  const ui = join(root, 'resources/app/ui');
  const files = await readdir(ui);
  const bundle = files.find((name) => name.endsWith('.js'));
  const size = bundle ? (await stat(join(ui, bundle))).size : 0;
  if (!bundle || size < 1000) throw new Error(`no web UI bundle in ${ui}`);
  report(
    4,
    'BLOCKED',
    `the installed app carries the chat UI (${bundle}, ${size} bytes), but its HTTP server uses a per-launch token held only in the app's memory (desktop/main/main.mjs:2802) and a message needs a model, so a script on this runner cannot round-trip a message`,
  );
} catch (error) {
  report(4, 'FAIL', String(error.message || error).slice(0, 300));
}

// 5. Postgres-backed parts start.
try {
  if (!distro) throw new Error('no guest distro');
  const found = await containers(distro);
  if (!found.postgres) throw new Error('no postgres container');
  const ready = await docker(distro, ['exec', found.postgres, 'pg_isready']);
  // Diagnostics only: the user the container was initialised with, and whether psql
  // works as the product's own user. Neither line changes the verdict below.
  const environment = await docker(distro, [
    'exec',
    found.postgres,
    'sh',
    '-c',
    'env | grep -i "^POSTGRES" | sort',
  ]);
  console.log(
    `DIAGNOSTIC postgres env: ${clean(environment.out).replace(/\n/g, ' ') || clean(environment.err).slice(0, 200)}`,
  );
  const asProduct = await docker(distro, [
    'exec',
    found.postgres,
    'psql',
    '-U',
    'nod',
    '-d',
    'nod',
    '-tAc',
    'select 1',
  ]);
  console.log(
    `DIAGNOSTIC psql as nod: code=${asProduct.code} out=${clean(asProduct.out)} err=${clean(asProduct.err).slice(0, 200)}`,
  );
  // Ask as the user the app itself creates: the runtime starts postgres with
  // POSTGRES_USER=nod (desktop/runtime/index.mjs:793). The shell probe below is kept
  // only as evidence; it reported role "postgres" even though the container carries
  // POSTGRES_USER=nod and the same psql works when the user is passed directly.
  const shellProbe = await docker(distro, [
    'exec',
    found.postgres,
    'sh',
    '-c',
    'psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}" -tAc "select 1"',
  ]);
  console.log(
    `DIAGNOSTIC shell probe: code=${shellProbe.code} out=${clean(shellProbe.out)} err=${clean(shellProbe.err).slice(0, 160)}`,
  );
  const query = await docker(distro, [
    'exec',
    found.postgres,
    'psql',
    '-U',
    'nod',
    '-d',
    'nod',
    '-tAc',
    'select 1',
  ]);
  if (!clean(query.out).includes('1'))
    throw new Error(`psql failed: ${clean(query.err || query.out).slice(0, 200)}`);
  const port = await docker(distro, ['port', found.postgres, '5432']);
  report(
    5,
    'PASS',
    `postgres ${found.postgres}: ${clean(ready.out)}; select 1 ok; published ${clean(port.out) || 'none'}`,
  );
} catch (error) {
  report(5, 'FAIL', String(error.message || error).slice(0, 300));
}

await quitApp();
console.log(
  failures.length ? `Functional check failed: ${failures.join('; ')}` : 'Functional check passed.',
);
process.exit(failures.length ? 1 : 0);
