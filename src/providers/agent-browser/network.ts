import { spawn } from 'node:child_process';
import * as dns from 'node:dns';
import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request, type OutgoingHttpHeaders } from 'node:http';
import { connect, isIP, type LookupFunction, type Socket } from 'node:net';
import { join } from 'node:path';
import { isPublicIpv4Address } from '../../shared/public-address.ts';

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
 * The owner's own Chrome, through Chrome's own remote debugging endpoint.
 *
 * Chrome 144 added a switch at chrome://inspect/#remote-debugging. With it on,
 * Chrome listens on a loopback debugging port and writes the port and the
 * browser's WebSocket path into DevToolsActivePort inside the profile folder.
 * The first connection after that shows the owner an Allow dialog, and Chrome
 * answers the upgrade only once they accept it. No extension, no token and no
 * command-line flag is involved, and the daemon below talks to it exactly as it
 * talks to any other Chrome over CDP.
 * ------------------------------------------------------------------------- */

export interface ChromeAttachStatus {
  available: boolean;
  connected: boolean;
  launched?: boolean;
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
}

/* Chrome answers on a debugging port only when its command line names a profile
   directory, and only when no other Chrome already holds that profile. Lume points
   Chrome at the owner's own profile through a directory link, so Chrome opens the
   profile, logins, extensions and bookmarks the owner already has while its command
   line names a different path. */
const chromeLaunchSteps = [
  'Chrome is open right now. Close Chrome, then ask me again: I start it with your own profile and connect by myself, with no switch and no Allow.',
] as const;

function chromeExecutable(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | undefined {
  const override = env.NOD_CHROME_EXECUTABLE?.trim();
  if (override) return override;
  if (platform === 'win32') {
    const candidates = [
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      env.PROGRAMFILES ? join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      env['PROGRAMFILES(X86)']
        ? join(env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe')
        : '',
    ];
    return candidates.find((candidate) => candidate !== '' && existsSync(candidate));
  }
  if (platform === 'darwin')
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'].find(
    (candidate) => existsSync(candidate),
  );
}

/* Chrome names the profile lock after the process that holds it, so a lock naming a live
   process is the owner's own Chrome already open on that profile. A lock naming a dead one
   is what a crash leaves behind and does not stop a launch. */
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

/* A Chrome Lume started itself answers on the port it was given, and its own
   /json/version names the browser socket. A Chrome the owner started through
   chrome://inspect answers nothing there, which is why attaching reads the
   DevToolsActivePort file instead. */
async function debuggerEndpoint(port: number): Promise<string | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!response.ok) return undefined;
    const body = (await response.json()) as { webSocketDebuggerUrl?: string };
    return body.webSocketDebuggerUrl;
  } catch {
    return undefined;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const chromeAttachSteps = [
  'Open Google Chrome 144 or later, go to chrome://inspect/#remote-debugging, and turn on “Allow remote debugging for this browser instance”.',
  'Then ask me to use the browser again: I connect on my own, and Chrome asks you to Allow within 60 seconds.',
] as const;

/* Chrome keeps one profile root per channel, and only the one that is running
   carries a DevToolsActivePort file. The environment can point at a single root
   instead, which is what a test or an unusual install needs. */
function chromeProfileRoots(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): Array<{ name: string; dir: string }> {
  const override = env.NOD_CHROME_USER_DATA_DIR?.trim();
  if (override) return [{ name: 'Chrome', dir: override }];
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim();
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

/* Two lines: the port, then the browser's WebSocket path. Chrome rewrites the
   file when the switch goes on and leaves it behind when it closes, so a file
   on its own proves nothing; the port has to answer as well. */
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

export function createChromeAttach(
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    /* Where Lume keeps the directory link it points Chrome at. Without it Lume only
       attaches to a Chrome the owner already started. */
    launchRoot?: string;
  } = {},
): ChromeAttach {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  async function status(): Promise<ChromeAttachStatus> {
    let stale: ChromeAttachStatus | undefined;
    for (const candidate of chromeProfileRoots(env, platform)) {
      const active = await readDevToolsActivePort(candidate.dir);
      if (!active) continue;
      const endpoint = `ws://127.0.0.1:${active.port}${active.path}`;
      if (await portAnswers(active.port))
        return {
          available: true,
          connected: true,
          browser: candidate.name,
          userDataDir: candidate.dir,
          port: active.port,
          endpoint,
        };
      stale ??= {
        available: false,
        connected: false,
        browser: candidate.name,
        userDataDir: candidate.dir,
        port: active.port,
        endpoint,
        reason: `${candidate.name} left a debugging file behind but nothing answers on 127.0.0.1:${active.port}. Open Chrome and turn the switch on again in chrome://inspect/#remote-debugging.`,
      };
    }
    return (
      stale ?? {
        available: false,
        connected: false,
        reason:
          'Chrome remote debugging is off. In Chrome 144 or later, open chrome://inspect/#remote-debugging and turn on “Allow remote debugging for this browser instance”.',
      }
    );
  }

  /* Starting Chrome on the owner's own profile is the only way to a debugging port
     without a switch: Chrome answers on the port only when its command line names a
     profile directory, and the link makes that directory the owner's own. */
  async function launchOnProfile(): Promise<ChromeAttachStatus | undefined> {
    if (!options.launchRoot) return undefined;
    const executable = chromeExecutable(env, platform);
    if (!executable) return undefined;
    for (const candidate of chromeProfileRoots(env, platform)) {
      if (!(await lstat(candidate.dir).catch(() => undefined))) continue;
      const open: ChromeAttachStatus = {
        available: false,
        connected: false,
        browser: candidate.name,
        userDataDir: candidate.dir,
        reason: chromeLaunchSteps[0],
      };
      const link = join(options.launchRoot, 'profile');
      await mkdir(options.launchRoot, { recursive: true, mode: 0o700 });
      await rm(link, { recursive: true, force: true }).catch(() => {});
      try {
        await symlink(candidate.dir, link, platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return undefined;
      }
      const port = await freePort();
      const child = spawn(
        executable,
        [
          `--user-data-dir=${link}`,
          `--remote-debugging-port=${port}`,
          '--no-first-run',
          '--no-default-browser-check',
          /* Chrome cannot sandbox itself inside the Linux container Lume runs in,
             the same reason Lume's own browser launches carry this there. */
          ...(platform === 'linux' ? ['--no-sandbox'] : []),
        ],
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      let exited = false;
      child.once('exit', () => {
        exited = true;
      });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const endpoint = await debuggerEndpoint(port);
        if (endpoint)
          return {
            available: true,
            connected: true,
            launched: true,
            browser: candidate.name,
            userDataDir: candidate.dir,
            port,
            endpoint,
          };
        /* A Chrome the owner already has open takes the launch and exits without a
           port of its own, so the exit is the answer, not a missing file. */
        if (exited) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (!(await debuggerEndpoint(port)))
            return (await profileHeldByRunningChrome(candidate.dir))
              ? open
              : {
                  ...open,
                  reason: `${candidate.name} did not start on the owner's profile, so there is no browser to attach to.`,
                };
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return open;
    }
    return undefined;
  }

  return {
    steps: chromeAttachSteps,
    status,
    async endpoint() {
      const current = await status();
      if (current.available && current.endpoint) return current.endpoint;
      const launched = await launchOnProfile();
      if (launched?.endpoint) return launched.endpoint;
      throw new Error(launched?.reason ?? chromeAttachSteps.join(' '));
    },
  };
}
