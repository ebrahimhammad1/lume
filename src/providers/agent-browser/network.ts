import { execFile, spawn } from 'node:child_process';
import * as dns from 'node:dns';
import { lookup } from 'node:dns/promises';
import { existsSync, openSync } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type OutgoingHttpHeaders } from 'node:http';
import { connect, isIP, type LookupFunction, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { TextDecoder } from 'node:util';
import { isPublicIpv4Address } from '../../shared/public-address.ts';
import { readChromeWindow, setChromeWindow, type ChromeWindowState } from './window.ts';

export type AddressResolver = (host: string) => Promise<Array<{ address: string; family: number }>>;

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return isPublicIpv4Address(address);
  if (isIP(address) !== 6) return false;
  let normal: string;
  try {
    normal = new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return false;
  }
  const nat64 = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normal);
  if (nat64) {
    const [high, low] = [parseInt(nat64[1], 16), parseInt(nat64[2], 16)];
    return isPublicAddress([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  return (
    /^[23][0-9a-f]{3}:/.test(normal) &&
    !/^2002:/.test(normal) &&
    !/^2001:(?::|0:|db8:|2:|10:|20:)/.test(normal) &&
    !/^3fff:[0-9a-f]{0,3}:/.test(normal)
  );
}

const systemResolver: AddressResolver = (host) => lookup(host, { all: true, verbatim: true });

async function publicAddress(hostname: string, resolver: AddressResolver) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host);
  if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address)))
    throw new Error('Private network destinations are blocked.');
  return addresses[0].address;
}

const connectResolver: AddressResolver = (host) =>
  new Promise((resolve, reject) =>
    dns.lookup(host, { all: true, verbatim: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    ),
  );

export function publicLookup(resolver: AddressResolver = connectResolver): LookupFunction {
  return (hostname, options, callback) => {
    resolver(hostname).then(
      (answers) => {
        const addresses = answers.filter(
          (item) => !options.family || item.family === options.family,
        );
        if (!addresses.length || answers.some((item) => !isPublicAddress(item.address)))
          return callback(new Error('Private network destinations are blocked.'), '');
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
      (error) => callback(error, ''),
    );
  };
}

export async function publicUrl(
  value: string,
  resolver: AddressResolver = systemResolver,
): Promise<{ url: URL; address: string }> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('A valid public HTTP or HTTPS URL is required.');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.port && !['80', '443'].includes(url.port))
  )
    throw new Error('Only public HTTP and HTTPS destinations on ports 80 or 443 are permitted.');
  return { url, address: await publicAddress(url.hostname, resolver) };
}

export function browserUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('A valid HTTP or HTTPS URL is required.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Website addresses must use HTTP or HTTPS without embedded credentials.');
  return url;
}

export function createBrowserProxy(
  options: { privateNetwork?: boolean; resolver?: AddressResolver } = {},
) {
  const destination = (url: URL) =>
    options.privateNetwork
      ? Promise.resolve(url.hostname.replace(/^\[|\]$/g, ''))
      : publicAddress(url.hostname, options.resolver ?? systemResolver);
  let server: ReturnType<typeof createServer> | undefined;
  let pending: Promise<string> | undefined;
  let disposed = false;
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    if (sockets.has(socket)) return;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };
  function url(): Promise<string> {
    if (disposed) return Promise.reject(new Error('The browser proxy has stopped.'));
    pending ??= new Promise((resolve, reject) => {
      server = createServer(async (incoming, outgoing) => {
        try {
          const url = browserUrl(incoming.url ?? '');
          if (url.protocol !== 'http:') throw new Error('Invalid proxy request.');
          const headers: OutgoingHttpHeaders = { ...incoming.headers, host: url.host };
          delete headers['proxy-authorization'];
          delete headers['proxy-connection'];
          const upstream = request(
            {
              host: await destination(url),
              port: url.port || 80,
              method: incoming.method,
              path: url.pathname + url.search,
              headers,
            },
            (response) => {
              outgoing.writeHead(response.statusCode ?? 502, response.headers);
              response.pipe(outgoing);
            },
          );
          upstream.on('socket', track);
          upstream.on('error', () => {
            if (!outgoing.headersSent) outgoing.writeHead(502);
            outgoing.end();
          });
          incoming.pipe(upstream);
        } catch {
          outgoing.writeHead(400);
          outgoing.end('Invalid browser request.');
        }
      });
      server.on('connect', async (incoming, socket, head) => {
        try {
          const url = browserUrl(`https://${incoming.url}`);
          if (url.pathname !== '/' || url.search || url.hash) throw new Error();
          const upstream = connect({
            host: await destination(url),
            port: Number(url.port || 443),
          });
          track(upstream);
          upstream.on('close', () => {
            if (!upstream.readableEnded) socket.destroy();
          });
          upstream.on('connect', () => {
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length) upstream.write(head);
            upstream.pipe(socket);
            socket.pipe(upstream);
          });
          upstream.on('error', () => socket.destroy());
          socket.on('error', () => upstream.destroy());
          socket.on('close', () => upstream.destroy());
        } catch {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        }
      });
      server.on('connection', track);
      server.on('upgrade', async (incoming, socket, head) => {
        try {
          const url = browserUrl(incoming.url ?? '');
          if (url.protocol !== 'http:') throw new Error();
          const headers: OutgoingHttpHeaders = { ...incoming.headers, host: url.host };
          delete headers['proxy-authorization'];
          delete headers['proxy-connection'];
          const upstream = request({
            host: await destination(url),
            port: url.port || 80,
            method: incoming.method,
            path: url.pathname + url.search,
            headers,
          });
          upstream.on('socket', track);
          upstream.on('error', () => socket.destroy());
          upstream.on('response', (response) => {
            socket.end(
              `HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? 'Bad Gateway'}\r\nConnection: close\r\n\r\n`,
            );
            response.resume();
          });
          upstream.on('upgrade', (response, remote, remoteHead) => {
            const headers = response.rawHeaders
              .flatMap((value, index, values) =>
                index % 2 === 0 ? [`${value}: ${values[index + 1]}\r\n`] : [],
              )
              .join('');
            socket.write(
              `HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? 'Switching Protocols'}\r\n${headers}\r\n`,
            );
            if (remoteHead.length) socket.write(remoteHead);
            if (head.length) remote.write(head);
            remote.on('error', () => socket.destroy());
            socket.on('error', () => remote.destroy());
            socket.on('close', () => remote.destroy());
            remote.pipe(socket).pipe(remote);
          });
          upstream.end();
        } catch {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        }
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server!.address();
        if (!address || typeof address === 'string')
          return reject(new Error('Browser proxy could not start.'));
        server!.unref();
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });
    return pending;
  }
  return {
    url,
    async dispose() {
      disposed = true;
      await pending?.catch(() => {});
      for (const socket of sockets) socket.destroy();
      if (server?.listening)
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
    },
  };
}

/* ------------------------------------------------------------------------- *
 * The owner's own Chrome.
 *
 * Two ways in, and both end at the same place: a Chrome Lume can drive over CDP while the
 * owner watches the tab it works in.
 *
 * 1. A copy. Lume copies the owner's profile to its own folder, removes the Singleton files
 *    that name the process holding the real one, and starts a second Chrome on the copy with
 *    a debugging port. The Chrome the owner has open keeps running and is never touched, and
 *    the copy carries their cookies, saved logins and site storage, so the sites they are
 *    signed in to are signed in there too. This is the route Lume takes by itself.
 *
 * 2. Chrome's own switch. Chrome 144 added one at chrome://inspect/#remote-debugging, stored
 *    as devtools.remote_debugging.user-enabled in the profile root's Local State. With it on,
 *    Chrome listens on a loopback port when it starts and writes the port and the browser's
 *    WebSocket path into DevToolsActivePort beside that file. Chrome asks the owner to Allow
 *    each new connection. Lume attaches to that listener when it is there, and never turns
 *    the switch on itself: a running Chrome rewrites Local State from memory and drops the
 *    edit, so it only means anything written while Chrome is closed.
 * ------------------------------------------------------------------------- */

export interface ChromeAttachStatus {
  available: boolean;
  connected: boolean;
  launched?: boolean;
  copied?: boolean;
  browser?: string;
  userDataDir?: string;
  port?: number;
  endpoint?: string;
  reason?: string;
}

export interface ChromeAttach {
  readonly steps: readonly string[];
  status(): Promise<ChromeAttachStatus>;
  endpoint(): Promise<string>;
  /* The pid of the copy Lume started, when it is still running. */
  pid(): Promise<number | undefined>;
  /* Whether the copy has a window on screen right now. */
  window(): Promise<ChromeWindowState>;
  /* Puts that window away and keeps the browser running, or brings it back in front. */
  setWindow(visible: boolean): Promise<ChromeWindowState>;
}

/* The owner does nothing: Lume opens its own Chrome on a copy of their profile, and their own
   Chrome stays open beside it. */
const chromeAttachSteps = [
  'Lume opens a second Chrome on a copy of your profile, with your logins, and works in a tab there. Your own Chrome stays open and untouched.',
] as const;

export function chromeExecutable(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const override = env.NOD_CHROME_EXECUTABLE?.trim();
  if (override) return override;
  if (platform === 'win32') {
    /* Windows installs a machine-wide Chrome into one of two fixed folders. Lume starts the
       engine with a short list of environment variables and ProgramFiles is not on that list, so
       a Chrome installed the ordinary way has to be found without asking the environment where
       its folder is. */
    const candidates = [
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      env.PROGRAMFILES ? join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      env['PROGRAMFILES(X86)']
        ? join(env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe')
        : '',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ];
    return candidates.find((candidate) => candidate !== '' && exists(candidate));
  }
  if (platform === 'darwin')
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'].find(
    (candidate) => exists(candidate),
  );
}


const runCommand = promisify(execFile);

async function command(file: string, args: string[]): Promise<string> {
  const { stdout } = await runCommand(file, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

/* Chrome writes to the handle it inherits in the code page Windows gives it rather than in UTF-8,
   so a log read as UTF-8 turns an Arabic message into question marks. Strict UTF-8 first, then the
   code pages a Windows install of Lume is most likely to hand Chrome. */
function decodeChromeLog(bytes: Buffer): string {
  const decode = (label: string, fatal: boolean) => {
    try {
      return new TextDecoder(label, { fatal }).decode(bytes);
    } catch {
      return undefined;
    }
  };
  return (
    decode('utf-8', true) ??
    decode('windows-1256', false) ??
    decode('ibm850', false) ??
    bytes.toString('latin1')
  );
}

/* Every process whose command line names this folder as its profile. The pid Lume writes down names
   the copy this engine started and nothing else, so a copy an earlier Lume started is found here
   instead: Chrome carries the folder it was given on its own command line, which outlives the
   engine that launched it. */
async function copyHolders(platform: NodeJS.Platform, dir: string): Promise<number[]> {
  const flag = `--user-data-dir=${dir}`;
  const found = new Set<number>();
  if (platform === 'linux') {
    for (const entry of await readdir('/proc').catch(() => [] as string[])) {
      const pid = Number(entry);
      if (!Number.isSafeInteger(pid) || pid <= 1) continue;
      const cmdline = await readFile(`/proc/${entry}/cmdline`, 'utf8').catch(() => '');
      if (cmdline.includes(flag)) found.add(pid);
    }
    return [...found];
  }
  if (platform === 'darwin') {
    const listed = await command('ps', ['-ax', '-o', 'pid=,command=']).catch(() => '');
    for (const line of listed.split('\n')) {
      if (!line.includes(flag)) continue;
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (Number.isSafeInteger(pid) && pid > 1) found.add(pid);
    }
    return [...found];
  }
  /* Windows: a process list carrying each Chrome's own command line. PowerShell is asked first and
     wmic second, because either one can be missing from an install. */
  const script = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8;',
    'Get-CimInstance Win32_Process -Filter "name=\'chrome.exe\'" |',
    'ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }',
  ].join(' ');
  const listed = await command('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]).catch(
    () => '',
  );
  if (listed.trim() !== '') {
    for (const line of listed.split(/\r?\n/)) {
      if (!line.includes(flag)) continue;
      const pid = Number(line.split('\t')[0]);
      if (Number.isSafeInteger(pid) && pid > 1) found.add(pid);
    }
    return [...found];
  }
  const csv = await command('wmic', [
    'process',
    'where',
    "name='chrome.exe'",
    'get',
    'ProcessId,CommandLine',
    '/format:csv',
  ]).catch(() => '');
  for (const line of csv.split(/\r?\n/)) {
    if (!line.includes(flag)) continue;
    const parts = line.split(',');
    const pid = Number(parts.pop());
    if (Number.isSafeInteger(pid) && pid > 1) found.add(pid);
  }
  return [...found];
}

/* Chrome names the profile lock after the process that holds it, so a lock naming a live
   process is a Chrome already open on that folder. A lock naming a dead one is what a crash
   leaves behind and does not stop a launch. */
async function profileHeldByRunningChrome(dir: string): Promise<boolean> {
  const target = await readlink(join(dir, 'SingletonLock')).catch(() => undefined);
  if (!target) return false;
  const pid = Number(target.split('-').pop());
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/* Chrome keeps one profile root per channel, and only the root it is running on carries a
   DevToolsActivePort file. The environment can point at a single root instead, which is what
   a test or an unusual install needs. */
function chromeProfileRoots(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): Array<{ name: string; dir: string }> {
  const override = env.NOD_CHROME_USER_DATA_DIR?.trim();
  if (override) return [{ name: 'Chrome', dir: override }];
  if (platform === 'win32') {
    /* LOCALAPPDATA is one of the variables the engine is started with; USERPROFILE is the
       fallback for a caller that passes only what Windows itself would have given. */
    const local =
      env.LOCALAPPDATA?.trim() ||
      (env.USERPROFILE?.trim() ? join(env.USERPROFILE.trim(), 'AppData', 'Local') : '');
    if (!local) return [];
    return [
      { name: 'Chrome', dir: join(local, 'Google', 'Chrome', 'User Data') },
      { name: 'Chrome Beta', dir: join(local, 'Google', 'Chrome Beta', 'User Data') },
      { name: 'Chrome Dev', dir: join(local, 'Google', 'Chrome Dev', 'User Data') },
      { name: 'Chrome Canary', dir: join(local, 'Google', 'Chrome SxS', 'User Data') },
    ];
  }
  const home = env.HOME?.trim() ?? '';
  if (platform === 'darwin')
    return [
      { name: 'Chrome', dir: join(home, 'Library', 'Application Support', 'Google', 'Chrome') },
      { name: 'Chrome Beta', dir: join(home, 'Library', 'Application Support', 'Google', 'Chrome Beta') },
      { name: 'Chrome Canary', dir: join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary') },
    ];
  return [
    { name: 'Chrome', dir: join(home, '.config', 'google-chrome') },
    { name: 'Chrome Beta', dir: join(home, '.config', 'google-chrome-beta') },
    { name: 'Chrome Dev', dir: join(home, '.config', 'google-chrome-unstable') },
  ];
}

/* Two lines: the port, then the browser's WebSocket path. Chrome rewrites the file when the
   listener comes up and leaves it behind when it closes, so a file on its own proves nothing;
   the port has to answer as well. */
async function readDevToolsActivePort(dir: string) {
  try {
    const [rawPort, rawPath] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8'))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const port = Number(rawPort);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return undefined;
    if (!rawPath || !rawPath.startsWith('/devtools/')) return undefined;
    return { port, path: rawPath };
  } catch {
    return undefined;
  }
}

function portAnswers(port: number, timeoutMs = 700) {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const settle = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => settle(false));
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
  });
}

/* A Chrome started with a port on its command line answers /json/version with its own browser
   socket. A Chrome the owner switched on through chrome://inspect answers nothing there, which
   is why that one is read from DevToolsActivePort instead. */
/* Chrome answers with the host the request used, but a browser that names "localhost" sends the
   daemon to ::1 on Windows while Chrome listens on 127.0.0.1, and that attempt times out instead
   of being refused. The daemon only ever gets the loopback address that answered. */
function loopback(endpoint: string | undefined) {
  if (!endpoint) return undefined;
  try {
    const url = new URL(endpoint);
    if (url.port === '' || url.port === '0') return undefined;
    if (url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]')
      url.hostname = '127.0.0.1';
    return url.href;
  } catch {
    return undefined;
  }
}

async function debuggerEndpoint(port: number): Promise<string | undefined> {
  /* A zero or absent port is not a port: asking for one would hand the daemon an address that
     can only time out. */
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!response.ok) return undefined;
    const body = (await response.json()) as { webSocketDebuggerUrl?: string };
    return loopback(body.webSocketDebuggerUrl);
  } catch {
    return undefined;
  }
}

/* The daemon is handed the endpoint the browser answers on right now, never a remembered one.
   A browser that closed, crashed, or is still coming up answers nothing, and a remembered port
   handed to the daemon can only time out. The same reading Chrome's own switch needs (the port
   and the WebSocket path the browser wrote down) is done here for a browser Lume was given by
   address: ask it, wait a moment if it is coming up, and answer with the loopback address that
   actually answered. */
export async function liveDebuggerEndpoint(
  endpoint: string,
  options: { attempts?: number; delayMs?: number } = {},
): Promise<string | undefined> {
  let port: number;
  try {
    const url = new URL(endpoint);
    port = Number(url.port);
  } catch {
    return undefined;
  }
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return undefined;
  const attempts = Math.max(1, options.attempts ?? 8);
  const delayMs = Math.max(0, options.delayMs ?? 250);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const found = await debuggerEndpoint(port);
    if (found) return found;
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return undefined;
}

/* What a copy needs to keep the owner signed in: the cookies (Chrome 96 and later keep them in
   Network/Cookies), the saved logins, and the site storage that holds session state. Caches,
   history and code caches are left behind: they are most of the size and none of the sign-in. */
const copiedProfileFiles = [
  'Preferences',
  'Secure Preferences',
  'Bookmarks',
  'Web Data',
  'Login Data',
  'Login Data For Account',
  'Cookies',
  'Network/Cookies',
] as const;
const copiedProfileDirs = ['Local Storage'] as const;
const cookieSidecars = ['', '-journal', '-wal', '-shm'] as const;

/* A file Chrome has open on Windows is briefly unreadable, and a file that is not there is not
   a failure. Everything else is retried a few times and then given up on. */
async function copyOneFile(from: string, to: string): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return false;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return false;
}

async function profileNameOf(root: string): Promise<string> {
  try {
    const state = JSON.parse(await readFile(join(root, 'Local State'), 'utf8')) as {
      profile?: { last_used?: unknown };
    };
    const name = state.profile?.last_used;
    if (typeof name === 'string' && name !== '' && !name.includes('/') && !name.includes('\\'))
      return name;
  } catch {
    /* A profile root without a readable Local State still has a Default folder. */
  }
  return 'Default';
}

export function createChromeAttach(
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    /* Where Lume keeps the copy of the owner's profile. Without it Lume only attaches to a
       Chrome that is already listening. */
    launchRoot?: string;
  } = {},
): ChromeAttach {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  /* The copy Lume started answers on the port it was given, and that port is what the next
     call reuses so a session does not pay for a second copy. */
  let copyPort: number | undefined;
  let copyEndpoint: string | undefined;

  function answered(
    name: string,
    dir: string,
    active: { port: number; path: string },
    extra: { launched?: boolean; copied?: boolean } = {},
  ): ChromeAttachStatus {
    return {
      available: true,
      connected: true,
      ...extra,
      browser: name,
      userDataDir: dir,
      port: active.port,
      endpoint: `ws://127.0.0.1:${active.port}${active.path}`,
    };
  }

  async function status(): Promise<ChromeAttachStatus> {
    if (copyPort !== undefined && copyEndpoint !== undefined && (await portAnswers(copyPort)))
      return {
        available: true,
        connected: true,
        launched: true,
        copied: true,
        browser: 'Chrome copy',
        port: copyPort,
        endpoint: copyEndpoint,
      };
    /* The copy Lume started keeps its port in the folder it was given, so a browser left running
       by an earlier Lume is found here instead of a second Chrome being started on the same
       folder. It is looked at before the owner's own Chrome: it is the browser this session is
       meant to be in. */
    const copy = copyDir();
    if (copy) {
      const live = await liveCopy(copy);
      if (live) return live;
    }
    let stale: ChromeAttachStatus | undefined;
    for (const candidate of chromeProfileRoots(env, platform)) {
      if (!(await lstat(candidate.dir).catch(() => undefined))) continue;
      const active = await readDevToolsActivePort(candidate.dir);
      if (active && (await portAnswers(active.port))) return answered(candidate.name, candidate.dir, active);
      if (active)
        stale ??= {
          available: false,
          connected: false,
          browser: candidate.name,
          userDataDir: candidate.dir,
          port: active.port,
          reason: `${candidate.name} left a debugging file behind but nothing answers on 127.0.0.1:${active.port}.`,
        };
    }
    return (
      stale ?? {
        available: false,
        connected: false,
        reason: 'Chrome is not listening. Lume opens its own Chrome on a copy of your profile when you ask for the browser.',
      }
    );
  }

  /* The folder Lume's own copy of the owner's profile lives in, and the pid file it writes beside
     it so a later Lume knows which process it started. */
  const copyDir = () => (options.launchRoot ? join(options.launchRoot, 'profile-copy') : undefined);
  const copyPidFile = () =>
    options.launchRoot ? join(options.launchRoot, 'profile-copy.pid') : undefined;

  /* A copy that answers on the port it wrote down is this session's browser, whatever started it.
     The file outlives the engine process that launched it, which is what makes a browser left
     running by an earlier Lume usable instead of a second Chrome being started on its folder. */
  async function liveCopy(dir: string): Promise<ChromeAttachStatus | undefined> {
    const active = await readDevToolsActivePort(dir);
    if (!active || !(await portAnswers(active.port))) return undefined;
    copyPort = active.port;
    copyEndpoint = `ws://127.0.0.1:${active.port}${active.path}`;
    return {
      available: true,
      connected: true,
      launched: true,
      copied: true,
      browser: 'Chrome copy',
      userDataDir: dir,
      port: active.port,
      endpoint: copyEndpoint,
    };
  }

  function running(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /* Only the Chrome Lume started on this folder is ended: the pid is the one Lume wrote itself,
     and on Linux its command line names the folder as well. The owner's own Chrome is never
     touched, because Lume did not start it and has no pid for it. */
  async function ownsCopy(pid: number, dir: string): Promise<boolean> {
    if (!running(pid)) return false;
    if (platform !== 'linux') return true;
    const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
    return cmdline.includes(`--user-data-dir=${dir}`);
  }

  /* What the last copy left behind is cleared before a new one is launched. A Chrome of Lume's own
     that still holds the folder without answering is ended, and the files that named it are
     removed: a launch on a folder another Chrome holds is handed to that Chrome, which never opens
     the port it was given, and the wait then fails with nothing to show for it. The port the last
     copy wrote is returned, so a browser that is still there is tried once more. */
  async function clearCopy(dir: string): Promise<number | undefined> {
    const active = await readDevToolsActivePort(dir);
    const pidFile = copyPidFile();
    const recorded = Number((pidFile ? await readFile(pidFile, 'utf8').catch(() => '') : '').trim());
    const holders = new Set<number>();
    if (Number.isSafeInteger(recorded) && recorded > 1 && (await ownsCopy(recorded, dir)))
      holders.add(recorded);
    /* The record names only the copy this engine started. A copy an earlier Lume started holds the
       folder just as tightly and is found by the folder on its own command line. */
    for (const pid of await copyHolders(platform, dir)) holders.add(pid);
    for (const pid of holders) {
      try {
        /* A browser ends its children with it, and the tree is ended here for the same reason: a
           renderer left behind holds the folder open. */
        if (platform === 'win32') await command('taskkill', ['/PID', String(pid), '/T', '/F']);
        else process.kill(pid, 'SIGKILL');
      } catch {}
    }
    for (const pid of holders)
      for (let waited = 0; waited < 5000 && running(pid); waited += 100)
        await new Promise((resolve) => setTimeout(resolve, 100));
    for (const file of [
      'DevToolsActivePort',
      'SingletonLock',
      'SingletonCookie',
      'SingletonSocket',
    ])
      await rm(join(dir, file), { force: true }).catch(() => {});
    if (pidFile) await rm(pidFile, { force: true }).catch(() => {});
    return active?.port;
  }

  /* Chrome's own words about a launch that did not come up, on one line, so a failure says what
     happened instead of only that nothing answered. */
  async function launchLogTail(): Promise<string> {
    if (!options.launchRoot) return '';
    const bytes = await readFile(join(options.launchRoot, 'chrome-launch.log')).catch(() => undefined);
    const log = bytes ? decodeChromeLog(bytes) : '';
    const line = log
      .split('\n')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '')
      .pop();
    return line ? ` Chrome said: ${line.slice(-300)}` : '';
  }

  /* The copy carries the owner's cookies, so the sites they are signed in to are signed in
     here. Copying is cheap next to the browser it starts, and it runs again on every start so
     a login the owner made in their own Chrome since the last session comes with it. */
  async function startCopy(): Promise<ChromeAttachStatus | undefined> {
    if (!options.launchRoot) return undefined;
    const executable = chromeExecutable(env, platform);
    if (!executable) return undefined;
    const target = join(options.launchRoot, 'profile-copy');
    /* A copy that answers is used as it is, before anything is copied over it. */
    const runningCopy = await liveCopy(target);
    if (runningCopy) return runningCopy;
    /* Nothing answers on that folder: whatever the last copy left there is cleared first. */
    const previous = await clearCopy(target);
    let source: { name: string; dir: string } | undefined;
    for (const candidate of chromeProfileRoots(env, platform)) {
      if (await lstat(join(candidate.dir, 'Local State')).catch(() => undefined)) {
        source = candidate;
        break;
      }
    }
    if (!source)
      return {
        available: false,
        connected: false,
        reason: 'Lume could not find a Chrome profile on this computer.',
      };
    const name = `${source.name} copy`;
    const profile = await profileNameOf(source.dir);
    const from = join(source.dir, profile);
    if (!(await lstat(from).catch(() => undefined)))
      return {
        available: false,
        connected: false,
        browser: name,
        userDataDir: target,
        reason: `Lume found ${source.name} but not the profile folder ${profile} inside it.`,
      };
    await mkdir(target, { recursive: true, mode: 0o700 });
    await copyOneFile(join(source.dir, 'Local State'), join(target, 'Local State'));
    for (const file of copiedProfileFiles)
      for (const suffix of cookieSidecars)
        await copyOneFile(join(from, `${file}${suffix}`), join(target, profile, `${file}${suffix}`));
    for (const dir of copiedProfileDirs)
      await cp(join(from, dir), join(target, profile, dir), { recursive: true, force: true }).catch(
        () => {},
      );
    /* The Singleton files name the process that holds the real profile. A copy that inherits
       them is a copy Chrome refuses to start on. */
    for (const file of ['SingletonLock', 'SingletonCookie', 'SingletonSocket'])
      await rm(join(target, file), { force: true }).catch(() => {});

    /* Chrome's own words about a launch that did not come up, kept where a person can read
       them instead of thrown away. */
    const launchLog = openSync(join(options.launchRoot, 'chrome-launch.log'), 'a');
    const child = spawn(
      executable,
      [
        `--user-data-dir=${target}`,
        `--profile-directory=${profile}`,
        /* Chrome chooses the port and writes it to DevToolsActivePort inside the folder it was
           given. That file is the only record of the port that outlives the engine process, and a
           port given on this line leaves no such file behind. */
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        /* Chrome cannot sandbox itself inside the Linux container Lume runs in, the same
           reason Lume's own browser launches carry this there. */
        ...(platform === 'linux' ? ['--no-sandbox'] : []),
      ],
      { detached: true, stdio: ['ignore', launchLog, launchLog] },
    );
    child.unref();
    const pidFile = copyPidFile();
    if (pidFile && child.pid)
      await writeFile(pidFile, String(child.pid), { mode: 0o600 }).catch(() => {});
    /* The browser this launch started is gone, so the port it wrote down is no longer an answer and
       leaving it behind only makes the next start try a port nothing listens on. Removed only while
       the record is still this launch's own, so a copy another Chrome took over keeps it. */
    let tidied = false;
    const tidy = () =>
      void setTimeout(async () => {
        if (tidied) return;
        tidied = true;
        const active = await readDevToolsActivePort(target);
        if (active && (await portAnswers(active.port))) return;
        if (pidFile && (await readFile(pidFile, 'utf8').catch(() => '')) !== String(child.pid))
          return;
        await rm(join(target, 'DevToolsActivePort'), { force: true }).catch(() => {});
        if (pidFile) await rm(pidFile, { force: true }).catch(() => {});
      }, 500);
    /* Whether the process is gone is asked of the process itself as well as of the exit event: the
       wait below must not outlive a browser that has already stopped, and an event that arrives late
       would keep it waiting. */
    let exited = false;
    child.once('exit', () => {
      exited = true;
      tidy();
    });
    const started = Date.now();
    const deadline = started + 60_000;
    while (Date.now() < deadline) {
      const active = await readDevToolsActivePort(target);
      const candidates = [active?.port, previous].filter(
        (value): value is number =>
          typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535,
      );
      for (const candidate of candidates) {
        const endpoint = await debuggerEndpoint(candidate);
        if (endpoint) {
          copyPort = candidate;
          copyEndpoint = endpoint;
          return {
            available: true,
            connected: true,
            launched: true,
            copied: true,
            browser: name,
            userDataDir: target,
            port: candidate,
            endpoint,
          };
        }
      }
      /* A Chrome that stops within moments of starting either handed the command to a browser that
         already holds the folder or gave up on it. Either way no port is coming, and waiting the
         full minute only makes the failure slower to report. */
      if (!exited && (!child.pid || !running(child.pid))) {
        exited = true;
        tidy();
      }
      if (exited && Date.now() - started > 5000) break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return {
      available: false,
      connected: false,
      browser: name,
      userDataDir: target,
      reason: `${source.name} started on a copy of your profile but did not answer on its debugging port.${await launchLogTail()}`,
    };
  }

  /* The process Lume started on the copy. Chrome carries the folder on its own command line, so a
     copy an earlier Lume started is found by that folder when the pid file has gone. */
  async function copyPid(): Promise<number | undefined> {
    const file = copyPidFile();
    const recorded = Number((file ? await readFile(file, 'utf8').catch(() => '') : '').trim());
    if (Number.isSafeInteger(recorded) && recorded > 1 && running(recorded)) return recorded;
    const dir = copyDir();
    if (!dir) return undefined;
    const holders = await copyHolders(platform, dir);
    return holders.length === 1 ? holders[0] : undefined;
  }

  async function window(): Promise<ChromeWindowState> {
    const pid = await copyPid();
    /* No copy is running: the panel can start one, so it is told so rather than left with a note
       and nothing to press. */
    if (!pid) return { available: false, reason: 'Chrome is not running.', canStart: true };
    return readChromeWindow(pid, platform);
  }

  async function setWindow(visible: boolean): Promise<ChromeWindowState> {
    let pid = await copyPid();
    let started = false;
    if (!pid) {
      if (!visible) return { available: false, reason: 'Chrome is not running.', canStart: true };
      const copy = await startCopy();
      if (!copy?.available)
        return {
          available: false,
          reason: copy?.reason ?? 'Chrome could not be started.',
          canStart: true,
        };
      started = true;
      pid = await copyPid();
      if (!pid)
        return {
          available: false,
          reason: 'Chrome started but its process is not known.',
          canStart: true,
        };
    }
    /* A window that was only just started is not on screen yet. */
    if (started) await new Promise((resolve) => setTimeout(resolve, 1500));
    return setChromeWindow(pid, visible, platform);
  }

  return {
    steps: chromeAttachSteps,
    status,
    pid: copyPid,
    window,
    setWindow,
    async endpoint() {
      const current = await status();
      if (current.available && current.endpoint) return current.endpoint;
      const started = await startCopy();
      if (started?.endpoint) return started.endpoint;
      throw new Error(started?.reason ?? current.reason ?? chromeAttachSteps.join(' '));
    },
  };
}
