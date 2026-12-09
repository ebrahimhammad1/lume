import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as dns from 'node:dns';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
 * The owner's own Chrome, through an extension.
 *
 * Chrome 136 and later ask for approval every session before a debugging port
 * answers on the everyday profile, so attaching to that profile over CDP is not
 * a route we can depend on. Instead a small extension the owner loads once
 * connects out to this process, and this process presents the connection as a
 * CDP browser endpoint. Everything above this file (the agent-browser daemon,
 * the browser tool, snapshots, refs, real input events) is unchanged: it talks
 * CDP to 127.0.0.1 exactly as it does to a real Chrome. The extension carries
 * each command to chrome.debugger for the tab it belongs to, so clicks and keys
 * are browser input events rather than script calls.
 *
 * The socket listens on loopback only and requires the token from
 * <dataRoot>/chrome-bridge.json, which the owner pastes into the extension once.
 * ------------------------------------------------------------------------- */

const chromeBridgeGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface BridgePeer {
  send(value: unknown): void;
  close(): void;
}

function bridgeAccept(key: string) {
  return createHash('sha1').update(`${key}${chromeBridgeGuid}`).digest('base64');
}

function bridgeFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const length = payload.length;
  let head: Buffer;
  if (length < 126) head = Buffer.from([0x81, length]);
  else if (length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/* A minimal server side of RFC 6455: text frames in, text frames out, ping
   answered, close honoured. The extension only ever sends JSON, so fragments are
   reassembled and binary frames are ignored. */
function bridgePeer(
  socket: Socket,
  head: Buffer,
  key: string,
  handlers: { text: (value: string) => void; close: () => void },
): BridgePeer {
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${bridgeAccept(key)}`,
      '',
      '',
    ].join('\r\n'),
  );
  let pending = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    handlers.close();
  };
  const parse = () => {
    for (;;) {
      if (pending.length < 2) return;
      const first = pending[0]!;
      const second = pending[1]!;
      const final = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        length = Number(pending.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > 32 * 1024 * 1024) {
        socket.destroy();
        finish();
        return;
      }
      const maskLength = masked ? 4 : 0;
      if (pending.length < offset + maskLength + length) return;
      const mask = masked ? pending.subarray(offset, offset + 4) : undefined;
      offset += maskLength;
      const slice = pending.subarray(offset, offset + length);
      pending = pending.subarray(offset + length);
      let payload = slice;
      if (mask) {
        const copy = Buffer.alloc(length);
        for (let index = 0; index < length; index += 1) copy[index] = slice[index]! ^ mask[index % 4]!;
        payload = copy;
      }
      if (opcode === 0x8) {
        socket.end();
        finish();
        return;
      }
      if (opcode === 0x9) {
        const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
        socket.write(pong);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x0) fragments.push(payload);
      else {
        fragments = [payload];
        if (opcode !== 0x1) fragments = [];
      }
      if (!final) continue;
      if (!fragments.length) continue;
      const text = Buffer.concat(fragments).toString('utf8');
      fragments = [];
      handlers.text(text);
    }
  };
  socket.on('data', (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    parse();
  });
  socket.on('close', finish);
  socket.on('error', () => {
    socket.destroy();
    finish();
  });
  if (pending.length) parse();
  return {
    send(value: unknown) {
      if (socket.destroyed) return;
      socket.write(bridgeFrame(JSON.stringify(value)));
    },
    close() {
      try {
        socket.end(Buffer.from([0x88, 0x00]));
      } catch {
        socket.destroy();
      }
      finish();
    },
  };
}

/* The extension the owner loads once. It is written to disk by the app rather
   than shipped as its own package, so it travels with a patch instead of a new
   installer: the files below are materialised under <dataRoot>/chrome-extension. */
const chromeExtensionFiles: Record<string, string> = {
  'manifest.json': JSON.stringify(
    {
      manifest_version: 3,
      name: 'Lume Bridge',
      version: '1.0.0',
      description: "Lets Lume drive this Chrome: Lume opens a tab here and works in it while you watch.",
      minimum_chrome_version: '116',
      permissions: ['debugger', 'tabs', 'storage', 'alarms'],
      host_permissions: ['<all_urls>'],
      background: { service_worker: 'service-worker.js' },
      action: { default_title: 'Lume Bridge', default_popup: 'popup.html' },
    },
    null,
    2,
  ),
  'service-worker.js': String.raw`/* Lume Bridge: the tab side of Lume's browser control. It dials the bridge that
   Lume runs on 127.0.0.1 with the token from the extension's popup, then carries
   every CDP command Lume sends to chrome.debugger for the tab it belongs to, and
   forwards the events back. */
const state = { socket: null, connected: false, backoff: 1000, token: '', port: 9223 };

function badge(text, color) {
  chrome.action.setBadgeText({ text: text });
  if (color) chrome.action.setBadgeBackgroundColor({ color: color });
}

async function readSettings() {
  const stored = await chrome.storage.local.get({ token: '', port: 9223 });
  state.token = String(stored.token || '');
  state.port = Number(stored.port) || 9223;
  return state;
}

function send(message) {
  if (state.socket && state.socket.readyState === 1) state.socket.send(JSON.stringify(message));
}

function answer(id, body) {
  send(Object.assign({ type: 'result', id: id }, body));
}

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  const list = [];
  for (const tab of tabs) {
    if (typeof tab.id !== 'number') continue;
    list.push({ id: tab.id, url: tab.url || tab.pendingUrl || '', title: tab.title || '' });
  }
  return list;
}

async function attach(tabId) {
  try {
    await chrome.debugger.attach({ tabId: tabId }, '1.3');
  } catch (error) {
    const message = String((error && error.message) || error);
    if (!/already attached/i.test(message)) throw new Error(message);
  }
}

async function run(command) {
  const tabId = typeof command.tabId === 'number' ? command.tabId : undefined;
  try {
    switch (command.op) {
      case 'tabs.list':
        return answer(command.id, { result: await listTabs() });
      case 'tabs.create': {
        const tab = await chrome.tabs.create({ url: command.url || 'about:blank', active: command.active !== false });
        return answer(command.id, { result: { tabId: tab.id } });
      }
      case 'tabs.close':
        await chrome.tabs.remove(tabId);
        return answer(command.id, { result: { closed: true } });
      case 'tabs.activate':
        await chrome.tabs.update(tabId, { active: true });
        return answer(command.id, { result: { active: true } });
      case 'attach':
        await attach(tabId);
        return answer(command.id, { result: { attached: true } });
      case 'detach':
        try {
          await chrome.debugger.detach({ tabId: tabId });
        } catch (error) {
          /* already gone */
        }
        return answer(command.id, { result: { detached: true } });
      case 'cdp': {
        const result = await chrome.debugger.sendCommand({ tabId: tabId }, command.method, command.params || {});
        return answer(command.id, { result: result || {} });
      }
      default:
        return answer(command.id, { error: { message: 'Unknown command ' + String(command.op) } });
    }
  } catch (error) {
    return answer(command.id, { error: { message: String((error && error.message) || error) } });
  }
}

async function connect() {
  await readSettings();
  if (!state.token) {
    badge('set', '#b45309');
    return;
  }
  if (state.socket && (state.socket.readyState === 0 || state.socket.readyState === 1)) return;
  const socket = new WebSocket('ws://127.0.0.1:' + state.port + '/extension?token=' + encodeURIComponent(state.token));
  state.socket = socket;
  socket.onopen = async function () {
    state.backoff = 1000;
    state.connected = true;
    badge('on', '#15803d');
    send({ type: 'hello', version: 1, ua: navigator.userAgent, tabs: await listTabs() });
  };
  socket.onmessage = function (event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      return;
    }
    if (message && message.type === 'command') run(message);
  };
  socket.onclose = function () {
    state.connected = false;
    state.socket = null;
    badge('off', '#6b7280');
    setTimeout(connect, state.backoff);
    state.backoff = Math.min(state.backoff * 2, 15000);
  };
  socket.onerror = function () {};
}

chrome.debugger.onEvent.addListener(function (source, method, params) {
  if (typeof source.tabId !== 'number') return;
  send({ type: 'event', tabId: source.tabId, method: method, params: params || {} });
});

chrome.debugger.onDetach.addListener(function (source, reason) {
  if (typeof source.tabId !== 'number') return;
  send({ type: 'detached', tabId: source.tabId, reason: String(reason || '') });
});

chrome.runtime.onMessage.addListener(function (message, sender, reply) {
  if (message && message.type === 'status') {
    reply({ connected: state.connected, port: state.port, token: state.token });
    return true;
  }
  if (message && message.type === 'reconnect') {
    readSettings().then(function () {
      if (state.socket) {
        try {
          state.socket.close();
        } catch (error) {
          /* ignored */
        }
      }
      state.backoff = 1000;
      connect();
    });
    reply({ ok: true });
    return true;
  }
  return false;
});

chrome.runtime.onStartup.addListener(function () {
  connect();
});
chrome.runtime.onInstalled.addListener(function () {
  connect();
});
chrome.alarms.create('lume-bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm.name === 'lume-bridge-keepalive') connect();
});
connect();`,
  'popup.html': String.raw`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      body { font: 13px system-ui, sans-serif; width: 280px; margin: 0; padding: 14px; color: #111; }
      h1 { font-size: 13px; margin: 0 0 10px; }
      label { display: block; margin: 10px 0 4px; font-size: 12px; color: #444; }
      input { width: 100%; box-sizing: border-box; padding: 6px; border: 1px solid #ccc; border-radius: 6px; font: inherit; }
      button { margin-top: 12px; width: 100%; padding: 7px; border: 0; border-radius: 6px; background: #111; color: #fff; font: inherit; cursor: pointer; }
      p { margin: 10px 0 0; font-size: 12px; color: #555; }
      .on { color: #15803d; font-weight: 600; }
      .off { color: #b45309; font-weight: 600; }
    </style>
  </head>
  <body>
    <h1>Lume Bridge</h1>
    <label for="token">Token from Lume</label>
    <input id="token" type="text" spellcheck="false" autocomplete="off" placeholder="paste the token" />
    <label for="port">Port</label>
    <input id="port" type="number" value="9223" />
    <button id="save">Save and connect</button>
    <p id="status">Checking…</p>
    <script src="popup.js"></script>
  </body>
</html>`,
  'popup.js': String.raw`const tokenField = document.getElementById('token');
const portField = document.getElementById('port');
const statusLine = document.getElementById('status');

chrome.runtime.sendMessage({ type: 'status' }, function (status) {
  if (!status) return;
  tokenField.value = status.token || '';
  portField.value = status.port || 9223;
  show(status.connected);
});

function show(connected) {
  statusLine.className = connected ? 'on' : 'off';
  statusLine.textContent = connected ? 'Connected to Lume' : 'Not connected. Start Lume, then press Save and connect.';
}

document.getElementById('save').addEventListener('click', function () {
  const token = tokenField.value.trim();
  const port = Number(portField.value) || 9223;
  chrome.storage.local.set({ token: token, port: port }, function () {
    chrome.runtime.sendMessage({ type: 'reconnect' }, function () {
      setTimeout(function () {
        chrome.runtime.sendMessage({ type: 'status' }, function (status) {
          if (status) show(status.connected);
        });
      }, 700);
    });
  });
});`,
};

export interface ChromeBridgeStatus {
  running: boolean;
  port: number;
  token: string;
  extensionPath: string;
  connected: boolean;
  url: string;
  tabs: number;
}

export interface ChromeBridge {
  readonly url: string;
  readonly extensionPath: string;
  readonly token: string;
  start(): Promise<ChromeBridgeStatus>;
  status(): ChromeBridgeStatus;
  /* Writes the extension files again and answers where they are, so the app can hand the owner a
     fresh folder after a patch changed them. */
  install(): Promise<string>;
  dispose(): Promise<void>;
}

const chromeBridgeDefaultPort = 9223;

/* The bridge is the whole of the owner's-Chrome backend on this side: it holds the
   extension's socket, answers the daemon's CDP handshake, and translates between
   the two. It starts when the engine starts, on loopback only. */
export function createChromeBridge(options: {
  dataRoot: string;
  port?: number;
  env?: Record<string, string | undefined>;
}): ChromeBridge {
  const env = options.env ?? process.env;
  const configured = Number(options.port ?? env.NOD_CHROME_BRIDGE_PORT ?? chromeBridgeDefaultPort);
  const preferred = Number.isSafeInteger(configured) && configured > 0 && configured < 65536
    ? configured
    : chromeBridgeDefaultPort;
  const statePath = join(options.dataRoot, 'chrome-bridge.json');
  const extensionPath = join(options.dataRoot, 'chrome-extension');

  let token = '';
  let port = preferred;
  let server: ReturnType<typeof createServer> | undefined;
  let starting: Promise<ChromeBridgeStatus> | undefined;
  let extension: BridgePeer | undefined;
  let connectedAt: string | undefined;
  let knownTabs = 0;
  let browserVersion = '141.0.0.0';
  let browserUserAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
  const clients = new Set<BridgePeer>();
  const sessions = new Map<string, number>();
  const tabSessions = new Map<number, string>();
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let sequence = 0;
  let sessionSequence = 0;

  const status = (): ChromeBridgeStatus => ({
    running: server !== undefined && server.listening,
    port,
    token,
    extensionPath,
    connected: extension !== undefined,
    url: `http://127.0.0.1:${port}`,
    tabs: knownTabs,
  });

  async function readToken() {
    try {
      const stored = JSON.parse(await readFile(statePath, 'utf8')) as { token?: unknown; port?: unknown };
      const saved = typeof stored.token === 'string' ? stored.token : '';
      if (/^[0-9a-f]{32,128}$/.test(saved)) return saved;
    } catch {
      /* first run */
    }
    return randomBytes(24).toString('hex');
  }

  async function writeExtension() {
    await mkdir(extensionPath, { recursive: true });
    for (const [name, body] of Object.entries(chromeExtensionFiles))
      await writeFile(join(extensionPath, name), body, { mode: 0o644 });
  }

  async function saveState() {
    await mkdir(options.dataRoot, { recursive: true });
    await writeFile(statePath, JSON.stringify({ token, port }, null, 2), { mode: 0o600 });
  }

  /* One command to the extension, answered by id. Everything the extension does is
     asynchronous on its side (chrome.debugger, chrome.tabs), so every call carries
     a deadline rather than hanging the browser tool. */
  function command(op: string, payload: Record<string, unknown> = {}, timeoutMs = 30_000) {
    const peer = extension;
    if (!peer) return Promise.reject(new Error('The Lume Chrome extension is not connected.'));
    const id = ++sequence;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`The Lume Chrome extension did not answer ${op}.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      peer.send({ type: 'command', id, op, ...payload });
    });
  }

  function tabsOf(value: unknown) {
    const list = Array.isArray(value) ? value : [];
    return list
      .map((item) => {
        const tab = item as { id?: unknown; url?: unknown; title?: unknown };
        return typeof tab.id === 'number'
          ? { id: tab.id, url: String(tab.url ?? ''), title: String(tab.title ?? '') }
          : undefined;
      })
      .filter((tab): tab is { id: number; url: string; title: string } => tab !== undefined);
  }

  async function targetList() {
    const tabs = tabsOf(await command('tabs.list', {}, 10_000));
    knownTabs = tabs.length;
    return tabs.map((tab) => ({
      targetId: String(tab.id),
      type: 'page',
      title: tab.title,
      url: tab.url,
      attached: tabSessions.has(tab.id),
      canAccessOpener: false,
      browserContextId: 'lume-default',
    }));
  }

  /* Everything the daemon asks at browser level has no direct equivalent in a tab
     session, so it is answered here: targets map onto tabs, and the per-tab work
     goes through chrome.debugger. Commands that only exist to shape a real Chrome
     (download behaviour, permissions, extra HTTP headers) are accepted as no-ops
     rather than failing the action that needed them. */
  async function route(method: string, params: Record<string, unknown>, sessionId?: string) {
    switch (method) {
      case 'Target.setDiscoverTargets':
      case 'Target.setAutoAttach':
      case 'Target.detachFromTarget':
        return {};
      case 'Target.getTargets':
        return { targetInfos: await targetList() };
      case 'Target.createTarget': {
        const created = (await command('tabs.create', {
          url: typeof params.url === 'string' && params.url ? params.url : 'about:blank',
          active: params.background !== true,
        })) as { tabId?: unknown };
        if (typeof created?.tabId !== 'number') throw new Error('Chrome did not open a tab.');
        return { targetId: String(created.tabId) };
      }
      case 'Target.closeTarget': {
        await command('tabs.close', { tabId: Number(params.targetId) }, 15_000);
        return { success: true };
      }
      case 'Target.activateTarget': {
        await command('tabs.activate', { tabId: Number(params.targetId) }, 15_000);
        return {};
      }
      case 'Target.attachToTarget': {
        const tabId = Number(params.targetId);
        if (!Number.isInteger(tabId)) throw new Error('That tab is not available.');
        await command('attach', { tabId }, 20_000);
        const existing = tabSessions.get(tabId);
        if (existing) return { sessionId: existing };
        const session = `lume-${++sessionSequence}`;
        sessions.set(session, tabId);
        tabSessions.set(tabId, session);
        return { sessionId: session };
      }
      case 'Target.createBrowserContext':
        return { browserContextId: 'lume-default' };
      case 'Target.disposeBrowserContext':
        return {};
      case 'Browser.getVersion':
        return {
          protocolVersion: '1.3',
          product: `Chrome/${browserVersion}`,
          revision: '@lume-bridge',
          userAgent: browserUserAgent,
          jsVersion: '14.1',
        };
      case 'Browser.grantPermissions':
      case 'Browser.setDownloadBehavior':
      case 'Page.setDownloadBehavior':
        return {};
      default:
        break;
    }
    if (method.startsWith('WebMCP.')) return {};
    if (!sessionId) return {};
    const tabId = sessions.get(sessionId);
    if (tabId === undefined) throw new Error(`That browser session is gone (${sessionId}).`);
    try {
      const result = await command('cdp', { tabId, method, params }, 60_000);
      return result && typeof result === 'object' ? result : {};
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      /* A tab session does not carry every domain a full browser does. A command
         Chrome refuses for that reason must not fail the step that sent it. */
      if (/not (supported|found)|wasn't found|Unknown method|does not support/i.test(message)) return {};
      throw error;
    }
  }

  function handleClientText(peer: BridgePeer, text: string) {
    let message: { id?: unknown; method?: unknown; params?: unknown; sessionId?: unknown };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id !== 'number' || typeof message.method !== 'string') return;
    const id = message.id;
    const method = message.method;
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>;
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined;
    void route(method, params, sessionId).then(
      (result) => peer.send({ id, result }),
      (error: unknown) =>
        peer.send({ id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }),
    );
  }

  function handleExtensionText(text: string) {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(message.type ?? '');
    if (type === 'hello') {
      const reported = typeof message.ua === 'string' ? message.ua : '';
      const version = /Chrome\/([0-9.]+)/.exec(reported)?.[1];
      if (version) {
        browserVersion = version;
        browserUserAgent = reported;
      }
      knownTabs = tabsOf(message.tabs).length;
      connectedAt = new Date().toISOString();
      console.log(JSON.stringify({ event: 'chrome_bridge_extension_connected', tabs: knownTabs }));
      return;
    }
    if (type === 'result') {
      const id = Number(message.id);
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      const error = message.error as { message?: unknown } | undefined;
      if (error) entry.reject(new Error(String(error.message ?? 'The extension refused the command.')));
      else entry.resolve(message.result);
      return;
    }
    if (type === 'event') {
      const tabId = Number(message.tabId);
      const sessionId = tabSessions.get(tabId);
      const payload: Record<string, unknown> = {
        method: String(message.method ?? ''),
        params: message.params && typeof message.params === 'object' ? message.params : {},
      };
      if (sessionId) payload.sessionId = sessionId;
      for (const client of clients) client.send(payload);
      return;
    }
    if (type === 'detached') {
      const tabId = Number(message.tabId);
      const sessionId = tabSessions.get(tabId);
      if (sessionId) {
        sessions.delete(sessionId);
        tabSessions.delete(tabId);
        for (const client of clients)
          client.send({ method: 'Target.detachedFromTarget', params: { sessionId }, sessionId });
      }
    }
  }

  async function listen(): Promise<number> {
    const attempt = (wanted: number) =>
      new Promise<{ port: number; instance: ReturnType<typeof createServer> }>((resolve, reject) => {
        let bound = wanted;
        const instance = createServer((request, response) => {
          const path = (request.url ?? '/').split('?')[0] ?? '/';
          const send = (body: unknown) => {
            response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            response.end(JSON.stringify(body));
          };
          if (path === '/json/version') {
            send({
              Browser: `Chrome/${browserVersion}`,
              'Protocol-Version': '1.3',
              'User-Agent': browserUserAgent,
              'V8-Version': '14.1',
              webSocketDebuggerUrl: `ws://127.0.0.1:${bound}/devtools/browser/lume-bridge`,
            });
            return;
          }
          if (path === '/json/list' || path === '/json') {
            void targetList().then(
              (targets) => send(targets),
              () => send([]),
            );
            return;
          }
          if (path === '/json/protocol') {
            send({ domains: [] });
            return;
          }
          response.writeHead(404, { 'content-type': 'text/plain' });
          response.end('Not found');
        });
        instance.on('upgrade', (request, socket, head) => {
          const url = new URL(request.url ?? '/', `http://127.0.0.1:${wanted}`);
          const key = request.headers['sec-websocket-key'];
          if (typeof key !== 'string') {
            socket.destroy();
            return;
          }
          if (url.pathname === '/extension') {
            const offered = url.searchParams.get('token') ?? '';
            const expected = token;
            const same =
              offered.length === expected.length &&
              timingSafeEqual(Buffer.from(offered), Buffer.from(expected));
            if (!same) {
              socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
              return;
            }
            if (extension) extension.close();
            extension = bridgePeer(socket as Socket, head, key, {
              text: handleExtensionText,
              close: () => {
                extension = undefined;
                console.log(JSON.stringify({ event: 'chrome_bridge_extension_closed' }));
              },
            });
            return;
          }
          if (url.pathname.startsWith('/devtools/')) {
            const peer = bridgePeer(socket as Socket, head, key, {
              text: (value) => handleClientText(peer, value),
              close: () => clients.delete(peer),
            });
            clients.add(peer);
            return;
          }
          socket.destroy();
        });
        instance.once('error', reject);
        instance.listen(wanted, '127.0.0.1', () => {
          const address = instance.address();
          const chosen = address && typeof address === 'object' ? address.port : wanted;
          bound = chosen;
          resolve({ port: chosen, instance });
        });
      });
    const chosen = await attempt(preferred).catch(() => attempt(0));
    server = chosen.instance;
    return chosen.port;
  }

  async function start() {
    if (starting) return starting;
    starting = (async () => {
      token = await readToken();
      await writeExtension();
      /* listen() creates the server inside the promise; keep the instance so
         dispose() and status() can reach it. */
      port = await listen();
      await saveState();
      console.log(JSON.stringify({ event: 'chrome_bridge_listening', port, extensionPath }));
      return status();
    })();
    return starting;
  }

  return {
    get url() {
      return `http://127.0.0.1:${port}`;
    },
    get extensionPath() {
      return extensionPath;
    },
    get token() {
      return token;
    },
    start,
    status,
    async install() {
      await writeExtension();
      return extensionPath;
    },
    async dispose() {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('The Lume Chrome bridge stopped.'));
      }
      pending.clear();
      extension?.close();
      extension = undefined;
      for (const client of clients) client.close();
      clients.clear();
      const instance = server;
      server = undefined;
      if (instance?.listening)
        await new Promise<void>((resolve) => instance.close(() => resolve()));
    },
  };
}
