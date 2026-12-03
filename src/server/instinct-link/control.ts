import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import type { Approver } from '../../ports/instinct-link.ts';
import { ApprovalDenied, ProjectFileError } from './project-files.ts';
import type { Frame } from './protocol.ts';

/* The control channel: what Instinct may change in Lume itself, on top of the shared folder.
   Every request is one JSON payload on a frame, every change waits for an approval card, and
   nothing here holds state of its own - closing the chat or restarting ends all of it. */

const resultBytes = 64 * 1024;
const maxKeyChars = 32_000;
const controlKinds = ['SETTINGS', 'MODELS', 'BROWSER', 'TOOLS'] as const;
export type ControlKind = (typeof controlKinds)[number];

export function isControlKind(kind: string): kind is ControlKind {
  return (controlKinds as readonly string[]).includes(kind);
}

export interface ControlResponse {
  status: number;
  body: unknown;
  /* A screenshot comes back as bytes, not JSON: the bridge sends the picture to Telegram
     from the file this is written to. */
  bytes?: Uint8Array;
}

export type ControlRequest = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
) => Promise<ControlResponse>;

/* An answer can carry one picture beside its text: the browser verb's screenshot. */
export interface ControlAnswer {
  text: string;
  photo?: string;
}

export interface BrowserControlState {
  active: boolean;
  stopped: boolean;
  lastAt: number | null;
}

export interface Control {
  handle(frame: Frame, signal: AbortSignal): Promise<string | ControlAnswer>;
  /* The banner and its stop button: what Instinct is doing in the browser, and the switch
     that ends it for this session. */
  browser(): BrowserControlState;
  stopBrowser(): void;
  startBrowser(): void;
  /* The session kill switch: after this every verb refuses and the link is closed. */
  stop(): void;
}

function payloadOf(frame: Frame): Record<string, unknown> {
  const raw = frame.payload.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProjectFileError(`A ${frame.kind} request must be JSON, like {"op":"get"}.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new ProjectFileError(`A ${frame.kind} request must be a JSON object.`);
  return parsed as Record<string, unknown>;
}

const words = (value: unknown, limit = 200) =>
  typeof value === 'string' ? value.slice(0, limit) : '';

const shown = (value: unknown, limit = 200) => {
  const text = JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

/* Anything that looks like a credential is masked before a value is sent back to Telegram. */
const secretName = /(?:key|secret|token|password|credential)/i;
function maskSecrets(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => maskSecrets(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] =
      secretName.test(key) && typeof item === 'string' && item.length > 0
        ? '<hidden>'
        : maskSecrets(item, depth + 1);
  }
  return out;
}

export function createControl(options: { approve: Approver; request: ControlRequest }): Control {
  let stopped = false;
  let browserStopped = false;
  let browserAt: number | null = null;
  // One approval covers a browser session: every later step is allowed while the last one is
  // under this long ago. Stopping the browser, or a refusal, ends it.
  const browserSession = 30 * 60 * 1000;
  let browserApprovedAt: number | null = null;

  async function call(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    body?: unknown,
  ): Promise<unknown> {
    const response = await options.request(method, url, body);
    if (response.status >= 400) {
      const error = (response.body as { error?: unknown } | null)?.error;
      throw new ProjectFileError(
        typeof error === 'string' ? error : `Lume answered ${response.status}.`,
      );
    }
    return response.body;
  }

  async function approve(
    kind: 'settings' | 'models' | 'browser' | 'tools',
    summary: string,
    signal: AbortSignal,
    refused: string,
  ) {
    if (!(await options.approve({ kind, summary }, signal))) throw new ApprovalDenied(refused);
  }

  async function approveBrowser(summary: string, signal: AbortSignal, refused: string) {
    if (browserApprovedAt !== null && Date.now() - browserApprovedAt < browserSession) {
      browserApprovedAt = Date.now();
      return;
    }
    browserApprovedAt = null;
    await approve('browser', summary, signal, refused);
    browserApprovedAt = Date.now();
  }

  async function settings(frame: Frame, signal: AbortSignal): Promise<string> {
    const input = payloadOf(frame);
    const op = words(input.op, 20) || 'get';
    const preferences = (await call('GET', '/api/preferences')) as Record<string, unknown>;
    if (op === 'get') {
      const key = words(input.key, 100);
      if (!key) return JSON.stringify(maskSecrets(preferences), null, 2).slice(0, resultBytes);
      if (!(key in preferences)) throw new ProjectFileError(`Lume has no setting named ${key}.`);
      const masked = maskSecrets({ [key]: preferences[key] }) as Record<string, unknown>;
      return `${key} = ${shown(masked[key], 2000)}`;
    }
    if (op !== 'set') throw new ProjectFileError('Settings takes "get" or "set".');
    const key = words(input.key, 100);
    if (!key) throw new ProjectFileError('Name the setting to change.');
    if (!('value' in input)) throw new ProjectFileError('Send the new value.');
    if (!(key in preferences)) throw new ProjectFileError(`Lume has no setting named ${key}.`);
    const value = input.value;
    await approve(
      'settings',
      `Change ${key}\nfrom ${shown(preferences[key])}\nto ${shown(value)}`,
      signal,
      `The owner did not approve changing ${key}.`,
    );
    const after = (await call('PATCH', '/api/preferences', { [key]: value })) as Record<
      string,
      unknown
    >;
    return `${key} is now ${shown(after[key] ?? value)}`;
  }

  async function models(frame: Frame, signal: AbortSignal): Promise<string> {
    const input = payloadOf(frame);
    const op = words(input.op, 20) || 'list';
    if (op === 'list') {
      const view = (await call('GET', '/api/models')) as {
        selection?: { connectionId?: string; modelId?: string; effort?: string } | null;
        connections?: Array<{
          id?: string;
          provider?: string;
          label?: string;
          status?: string;
          keyEnding?: string;
          models?: Array<{ id?: string; name?: string }>;
        }>;
      };
      const lines: string[] = [];
      const selection = view?.selection;
      lines.push(
        selection?.modelId
          ? `Selected: ${selection.modelId} on ${selection.connectionId} (effort ${selection.effort ?? 'auto'})`
          : 'No model is selected yet.',
      );
      for (const connection of view?.connections ?? []) {
        const label = [connection.provider, connection.label].filter(Boolean).join(' ');
        lines.push(
          `- ${connection.id}  ${label}  ${connection.status ?? ''}${
            connection.keyEnding ? `  key …${connection.keyEnding}` : ''
          }`.trimEnd(),
        );
        for (const model of (connection.models ?? []).slice(0, 40))
          lines.push(`    ${model.id}  ${model.name ?? ''}`.trimEnd());
      }
      return lines.join('\n').slice(0, resultBytes);
    }
    if (op === 'select') {
      const connectionId = words(input.connectionId, 64);
      const modelId = words(input.modelId, 200);
      if (!connectionId || !modelId)
        throw new ProjectFileError('Selecting a model needs connectionId and modelId.');
      const effort = words(input.effort, 20) || 'auto';
      await approve(
        'models',
        `Switch the model to ${modelId}\non connection ${connectionId}\n(effort ${effort})`,
        signal,
        'The owner did not approve the model change.',
      );
      const view = (await call('PUT', '/api/models/selection', {
        connectionId,
        modelId,
        effort,
      })) as { selection?: { modelId?: string } };
      return `Selected ${view?.selection?.modelId ?? modelId}.`;
    }
    if (op === 'add-key' || op === 'add-endpoint') {
      const extra: Record<string, unknown> = {};
      for (const name of [
        'region',
        'url',
        'model',
        'deployment',
        'accountId',
        'gatewayId',
        'workspaceId',
      ])
        if (typeof input[name] === 'string') extra[name] = words(input[name], 2000);
      const key = typeof input.key === 'string' ? input.key.trim() : '';
      const provider = words(input.provider, 40);
      if (op === 'add-key' && !provider) throw new ProjectFileError('Name the provider.');
      if (op === 'add-endpoint' && !extra.url)
        throw new ProjectFileError('Adding an endpoint needs its url.');
      if (key.length > maxKeyChars)
        throw new ProjectFileError(`The key is longer than ${maxKeyChars} characters.`);
      if (op === 'add-key' && key.length < 8)
        throw new ProjectFileError('The key looks too short to be one.');
      await approve(
        'models',
        op === 'add-key'
          ? `Add an API key for ${provider}\n(${key.length} characters; the key itself is never shown here)`
          : `Add the model endpoint ${words(extra.url, 200)}\n(${key ? `with a ${key.length} character key` : 'no key'})`,
        signal,
        'The owner did not approve the new model connection.',
      );
      if (op === 'add-key') await call('POST', '/api/models/keys', { provider, key, ...extra });
      else await call('POST', '/api/models/endpoints', { url: extra.url, ...(key ? { key } : {}) });
      return op === 'add-key'
        ? `Added a key for ${provider}. Lume stores it; it is not echoed back.`
        : `Added the endpoint ${words(extra.url, 200)}.`;
    }
    throw new ProjectFileError('Models takes "list", "select", "add-key" or "add-endpoint".');
  }

  async function browserVerb(frame: Frame, signal: AbortSignal): Promise<string | ControlAnswer> {
    if (browserStopped)
      throw new ProjectFileError(
        'Browser control is stopped. Turn it back on in Lume before asking again.',
      );
    const input = payloadOf(frame);
    const op = words(input.op, 20) || 'state';
    if (op === 'state') {
      const state = (await call('POST', '/api/instinct-browser', { op: 'state' })) as {
        browserId?: string;
        state?: string;
        capturedAt?: string | null;
      };
      return `The browser is open (${state?.browserId ?? 'no session'}), screen ${state?.state ?? 'unknown'}${
        state?.capturedAt ? `, captured ${state.capturedAt}` : ''
      }.`;
    }
    if (op === 'screenshot') {
      await approveBrowser(
        'Browser: take a screenshot and send it to you on Telegram',
        signal,
        'The owner did not approve the screenshot.',
      );
      browserAt = Date.now();
      const response = await options.request('GET', '/api/browser/screen');
      if (response.status >= 400 || !response.bytes || response.bytes.length === 0) {
        const error = (response.body as { error?: unknown } | null)?.error;
        throw new ProjectFileError(
          typeof error === 'string' ? error : 'The browser returned no screenshot.',
        );
      }
      const folder = nodePath.join(tmpdir(), 'lume-screenshots');
      await mkdir(folder, { recursive: true });
      const file = nodePath.join(folder, `screen-${Date.now()}.png`);
      await writeFile(file, response.bytes);
      return {
        text: `Screenshot of ${response.bytes.length} bytes saved to ${file} and sent to you.`,
        photo: file,
      };
    }
    const actions = [
      'click',
      'fill',
      'type',
      'press',
      'scroll',
      'select',
      'check',
      'uncheck',
      'hover',
      'back',
      'forward',
      'reload',
      'tab_list',
      'tab_switch',
      'wait',
    ];
    let request: Record<string, unknown>;
    let summary: string;
    if (op === 'open') {
      const url = words(input.url, 2048);
      if (!url) throw new ProjectFileError('Opening the browser needs a url.');
      request = { op: 'open', url };
      summary = `Browser: open ${url}`;
    } else if (op === 'read' || op === 'snapshot') {
      request = { op: 'snapshot' };
      const scope = words(input.selector, 2000);
      if (scope) request.selector = scope;
      if (typeof input.offset === 'number' && Number.isInteger(input.offset) && input.offset >= 0)
        request.offset = input.offset;
      summary = 'Browser: read the page that is open';
    } else if (op === 'act') {
      const action = words(input.action, 20);
      if (!actions.includes(action))
        throw new ProjectFileError(`Browser cannot do "${action || 'nothing'}". Try ${actions.join(', ')}.`);
      request = { op: 'act', action };
      for (const name of ['selector', 'text', 'key', 'tabId', 'direction']) {
        const value = words(input[name], 4000);
        if (value) request[name] = value;
      }
      if (typeof input.amount === 'number') request.amount = Math.min(5000, Math.max(1, Math.round(input.amount)));
      if (action === 'scroll' && typeof input.deltaY === 'number' && input.deltaY !== 0) {
        request.direction = input.deltaY < 0 ? 'up' : 'down';
        request.amount = Math.min(5000, Math.max(1, Math.round(Math.abs(input.deltaY))));
      }
      if (typeof input.waitMs === 'number') request.waitMs = input.waitMs;
      const loadState = words(input.load, 20);
      if (loadState) request.load = loadState;
      const waitUrl = words(input.url, 2048);
      if (waitUrl && action === 'wait') request.url = waitUrl;
      const what = [action, words(input.selector, 200), words(input.text, 200), words(input.key, 40)]
        .filter(Boolean)
        .join(' ');
      summary = `Browser: ${what}`;
    } else {
      throw new ProjectFileError('Browser takes "state", "open", "read", "act" or "screenshot".');
    }
    await approveBrowser(summary, signal, 'The owner did not approve the browser action.');
    browserAt = Date.now();
    const answer = (await call('POST', '/api/instinct-browser', request)) as {
      url?: string;
      text?: string;
    };
    const page = `${answer?.url ?? ''}\n${answer?.text ?? ''}`.trim();
    const limit =
      typeof input.maxChars === 'number' && input.maxChars >= 200
        ? Math.min(resultBytes, Math.floor(input.maxChars))
        : resultBytes;
    return (page || 'The page returned nothing.').slice(0, limit);
  }

  async function tools(frame: Frame, signal: AbortSignal): Promise<string> {
    const input = payloadOf(frame);
    const op = words(input.op, 20) || 'list';
    if (op === 'list') {
      const apps = (await call('GET', '/api/apps')) as Array<{
        name?: string;
        slug?: string;
        status?: string;
        service?: string;
      }>;
      if (!Array.isArray(apps) || apps.length === 0) return 'No tools are installed.';
      return apps
        .slice(0, 200)
        .map((app) =>
          `- ${app.name ?? app.slug ?? app.service ?? 'tool'}  ${app.status ?? ''}`.trimEnd(),
        )
        .join('\n')
        .slice(0, resultBytes);
    }
    if (op === 'add') {
      const endpoint = words(input.url, 2048) || words(input.endpoint, 2048);
      const name = words(input.name, 80);
      const auth = words(input.auth, 20) || 'oauth';
      if (!endpoint) throw new ProjectFileError('Adding a tool needs its endpoint url.');
      if (!name) throw new ProjectFileError('Adding a tool needs a name.');
      if (!['oauth', 'bearer', 'x-api-key'].includes(auth))
        throw new ProjectFileError('auth must be oauth, bearer or x-api-key.');
      await approve(
        'tools',
        `Add the tool server ${name}\n${endpoint}\n(auth ${auth}; Lume gets its tools from there)`,
        signal,
        'The owner did not approve the new tool server.',
      );
      await call('POST', '/api/apps/mcp', { name, endpoint, auth });
      return `Added the tool server ${name}. Lume asks for its tools at ${endpoint}.`;
    }
    throw new ProjectFileError('Tools takes "list" or "add".');
  }

  async function handle(frame: Frame, signal: AbortSignal): Promise<string | ControlAnswer> {
    if (stopped)
      throw new ProjectFileError(
        'Instinct is stopped for this session. Restart Lume to let it act again.',
      );
    if (frame.kind === 'SETTINGS') return settings(frame, signal);
    if (frame.kind === 'MODELS') return models(frame, signal);
    if (frame.kind === 'BROWSER') return browserVerb(frame, signal);
    if (frame.kind === 'TOOLS') return tools(frame, signal);
    throw new ProjectFileError(`This Lume build cannot handle a ${frame.kind} request yet.`);
  }

  return {
    handle,
    browser: () => ({ active: !browserStopped && browserAt !== null, stopped: browserStopped, lastAt: browserAt }),
    stopBrowser() {
      browserStopped = true;
      browserAt = null;
      browserApprovedAt = null;
    },
    startBrowser() {
      browserStopped = false;
    },
    stop() {
      stopped = true;
      browserStopped = true;
      browserApprovedAt = null;
    },
  };
}
