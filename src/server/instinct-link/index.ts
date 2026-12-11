import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import nodePath from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Approver, InstinctTransport } from '../../ports/instinct-link.ts';
import type { RuntimeContext, RuntimeResult } from '../../ports/agent.ts';
import { LinkFailure, createInstinctLink, type InstinctLink } from './link.ts';
import { createControl, type Control, type ControlRequest } from './control.ts';
import { ProjectFileError } from './project-files.ts';
import {
  createProjectSession,
  sessionFiles,
  type ProjectSession,
  type SharedFolderStore,
  type SharedProject,
} from './project-session.ts';

const approvalMillis = 10 * 60_000;

export type LinkMode = 'instinct' | 'nod';

export interface ModeStore {
  get(): LinkMode;
  set(mode: LinkMode): void;
}

/* One small file holds what the link keeps between runs: the mode the chat is in and the folder the
   user shared. It is read and written whole, so a change to one leaves the other alone. */
interface LinkState {
  mode?: unknown;
  folder?: { path?: unknown; since?: unknown };
}

function readLinkState(file: string): LinkState {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as LinkState;
  } catch {
    return {};
  }
}

function writeLinkState(file: string, next: LinkState): void {
  mkdirSync(nodePath.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
  renameSync(temporary, file);
}

export function createModeStore(
  file: string | undefined,
  initial: LinkMode = 'instinct',
): ModeStore {
  let mode: LinkMode = initial;
  if (file) {
    const saved = readLinkState(file).mode;
    if (saved === 'instinct' || saved === 'nod') mode = saved;
  }
  return {
    get: () => mode,
    set(next) {
      if (file) writeLinkState(file, { ...readLinkState(file), mode: next });
      mode = next;
    },
  };
}

/* The shared folder is kept beside the mode, so a restart or a patch does not make the user share
   the same folder again. Closing the share removes the record, which is how it ends for good. */
export function createFolderStore(file: string | undefined): SharedFolderStore | undefined {
  if (!file) return undefined;
  return {
    read() {
      const folder = readLinkState(file).folder;
      if (!folder || typeof folder.path !== 'string' || folder.path === '') return undefined;
      return {
        path: folder.path,
        since: typeof folder.since === 'number' ? folder.since : Date.now(),
      };
    },
    write(shared) {
      writeLinkState(file, {
        ...readLinkState(file),
        folder: { path: shared.path, since: shared.since },
      });
    },
    clear() {
      const { folder: _folder, ...rest } = readLinkState(file);
      writeLinkState(file, rest);
    },
  };
}

export interface PendingApproval {
  code: string;
  kind: 'edit' | 'run' | 'settings' | 'models' | 'browser' | 'tools';
  summary: string;
}

export function createApprovals(options: { millis?: number } = {}) {
  const waiting = new Map<
    string,
    PendingApproval & {
      settle: (allow: boolean) => void;
      notify?: (text: string) => Promise<unknown>;
    }
  >();
  let notify: ((text: string) => Promise<unknown>) | undefined;
  /* One switch for the session: while it is on, edit and run requests are allowed without a
     card. It is memory only, so it ends when the share ends, the bridge stops or Lume exits,
     and the count of what it let through stays visible next to the way to turn it off. */
  const sessionKinds = new Set<PendingApproval['kind']>();
  const allowed = { edit: 0, run: 0 };

  const approve: Approver = (request, signal) => {
    /* The browser is the owner's own screen and every step in it was asked for in the chat, so
       it goes ahead with no card: open, read, act and the screenshot alike. Settings, models and
       tools still ask, and so does anything the folder's rules still cover. */
    if (request.kind === 'browser') return Promise.resolve(true);
    if (sessionKinds.has(request.kind)) {
      if (request.kind === 'edit' || request.kind === 'run') allowed[request.kind] += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const code = randomBytes(3).toString('hex');
      const settle = (allow: boolean) => {
        if (!waiting.delete(code)) return;
        clearTimeout(timer);
        resolve(allow);
      };
      const timer = setTimeout(() => settle(false), options.millis ?? approvalMillis);
      signal.addEventListener('abort', () => settle(false), { once: true });
      waiting.set(code, { code, ...request, settle });
      const label = request.kind === 'edit' ? 'edit a file' : 'run a command';
      void notify?.(
        `Instinct asks to ${label}. Nothing happens unless you approve.\n\n${request.summary}\n\nApproval code: ${code}`,
      )?.catch(() => settle(false));
      if (!notify) settle(false);
    });
  };

  return {
    approve,
    setNotify(next: ((text: string) => Promise<unknown>) | undefined) {
      notify = next;
    },
    pending: (): PendingApproval[] =>
      [...waiting.values()].map(({ code, kind, summary }) => ({ code, kind, summary })),
    decide(code: string, allow: boolean) {
      const entry = waiting.get(code);
      if (!entry) return false;
      entry.settle(allow);
      return true;
    },
    /* The session allowance covers what a shared folder makes the owner answer again and again:
       edits inside it and commands run in it. Nothing else is covered. */
    allowSession() {
      sessionKinds.add('edit');
      sessionKinds.add('run');
    },
    clearSession() {
      sessionKinds.clear();
      allowed.edit = 0;
      allowed.run = 0;
    },
    session: () => ({
      edit: sessionKinds.has('edit'),
      run: sessionKinds.has('run'),
      allowed: { ...allowed },
    }),
  };
}

export type Approvals = ReturnType<typeof createApprovals>;

export function routesToInstinct(context: RuntimeContext) {
  return Boolean(
    context.channel === 'web' &&
    context.currentMessageId &&
    !context.background &&
    !context.automatic &&
    !context.resumed &&
    !context.taskContext &&
    !context.proactivity &&
    context.prompt.trim(),
  );
}

/** The shared folder travels with every message while it is open, so Instinct knows its scope. */
export function sharedPrompt(shared: SharedProject | null | undefined, prompt: string) {
  if (!shared) return prompt;
  return `Project folder: ${shared.name} at ${shared.path}. Read, edit and run are relative to it and need my approval.\n\n${prompt}`;
}

export interface Resendable {
  id: string;
  reason: string;
  message: string;
  at: number;
  reply: (text: string) => Promise<unknown>;
}

export function createInstinctRoute(options: {
  link: InstinctLink;
  approvals: Approvals;
  mode?: ModeStore;
  project?: string;
  folder?: ProjectSession;
  /* Where a reply that arrives after its turn stopped waiting is written: the chat that asked. */
  late?: { reply?: (text: string) => Promise<unknown> };
  /* Filled in by registerRoutes: the control channel needs the server instance to ask Lume's own
     API for a settings change or a model change, and the app only exists once routes register. */
  control?: { current?: Control };
  /* The app's own request function, handed over by createApp. Injecting a request keeps every
     control verb on the same validation, audit and guards as the screen it mirrors. */
  controlTransport?: { inject?: ControlRequest };
}) {
  const mode = options.mode ?? createModeStore(undefined);
  let resendable: Resendable | undefined;
  let resending = false;
  /* The kill switch: once this is true the link is closed for this run of Lume. */
  let stopped = false;

  async function runTurn(
    context: RuntimeContext,
    fallback: (context: RuntimeContext) => Promise<RuntimeResult>,
  ): Promise<RuntimeResult> {
    if (mode.get() !== 'instinct' || !routesToInstinct(context)) return fallback(context);
    options.approvals.setNotify((text) => context.reply(text));
    if (options.late) options.late.reply = (text) => context.reply(text);
    try {
      const answer = await options.link.ask(
        sharedPrompt(options.folder?.state(), context.prompt),
        context.signal,
      );
      resendable = undefined;
      await context.reply(answer.trim() || 'Instinct answered with an empty message.');
      return { status: 'succeeded' };
    } catch (error) {
      if (error instanceof LinkFailure && !context.signal.aborted)
        resendable = {
          id: error.requestId,
          reason: error.reason,
          message: error.message,
          at: Date.now(),
          reply: (text: string) => context.reply(text),
        };
      throw error;
    } finally {
      options.approvals.setNotify(undefined);
    }
  }

  const status = () => ({
    available: true,
    stopped,
    browser: options.control?.current?.browser() ?? null,
    mode: mode.get(),
    project: options.folder?.state()?.name ?? options.project ?? null,
    shared: options.folder?.state() ?? null,
    suggested: options.folder?.suggested() ?? null,
    approvals: options.approvals.pending(),
    /* On while the owner has allowed edits and commands for this session from a card; the
       count is what that allowance has let through so far. */
    allowance: options.approvals.session(),
    link: options.link.status(),
    resend: resendable
      ? {
          id: resendable.id,
          reason: resendable.reason,
          message: resendable.message,
          at: resendable.at,
        }
      : null,
  });

  function registerRoutes(app: FastifyInstance) {
    if (options.control)
      options.control.current = createControl({
        approve: options.approvals.approve,
        request: async (method, url, body) => {
          const inject = options.controlTransport?.inject;
          if (!inject) throw new ProjectFileError('This Lume build cannot reach its own API.');
          return inject(method, url, body);
        },
      });
    app.get('/api/instinct-link', async () => status());
    app.put('/api/instinct-link/mode', async (request, reply) => {
      const next = (request.body as { mode?: unknown } | null)?.mode;
      if (next !== 'instinct' && next !== 'nod')
        return reply.code(400).send({ error: 'Send mode as "instinct" or "nod".' });
      mode.set(next);
      if (next === 'nod') {
        options.folder?.close();
        options.approvals.clearSession();
        for (const item of options.approvals.pending()) options.approvals.decide(item.code, false);
      }
      return status();
    });
    /* The kill switch: end the share, refuse every waiting card, close the bridge and go back
       to Lume's own model. Nothing of Instinct's survives this for the rest of the session. */
    app.post('/api/instinct-link/stop', async () => {
      stopped = true;
      mode.set('nod');
      options.control?.current?.stop();
      options.folder?.close();
      options.approvals.clearSession();
      for (const item of options.approvals.pending()) options.approvals.decide(item.code, false);
      await options.link.close().catch(() => {});
      return status();
    });
    /* The browser banner's button: Instinct's browser control stops now, everything else on the
       link keeps working. Starting it again is the banner's other button. */
    app.post('/api/instinct-link/browser/stop', async () => {
      options.control?.current?.stopBrowser();
      return status();
    });
    app.post('/api/instinct-link/browser/start', async () => {
      options.control?.current?.startBrowser();
      return status();
    });
    app.get('/api/instinct-link/approvals', async () => ({
      approvals: options.approvals.pending(),
    }));
    app.post('/api/instinct-link/approvals/:code', async (request, reply) => {
      const { code } = request.params as { code: string };
      const body = request.body as { decision?: unknown; scope?: unknown } | null;
      const decision = body?.decision;
      if (decision !== 'approve' && decision !== 'deny')
        return reply.code(400).send({ error: 'Send decision as "approve" or "deny".' });
      if (body?.scope !== undefined && body.scope !== 'session' && body.scope !== 'once')
        return reply.code(400).send({ error: 'Send scope as "once" or "session".' });
      /* "session" approves this one and turns the allowance on, so the next edit or command in
         this share does not ask again. "once" is the card's plain Approve. */
      const forSession = body?.scope === 'session' && decision === 'approve';
      if (!options.approvals.decide(code, decision === 'approve'))
        return reply.code(404).send({ error: 'No pending approval has this code.' });
      if (forSession) options.approvals.allowSession();
      return status();
    });
    /* The way back: the chat shows a line while the allowance is on, and its button lands here. */
    app.post('/api/instinct-link/allowance', async (request, reply) => {
      const allow = (request.body as { allow?: unknown } | null)?.allow;
      if (typeof allow !== 'boolean')
        return reply.code(400).send({ error: 'Send allow as true or false.' });
      if (allow) options.approvals.allowSession();
      else options.approvals.clearSession();
      return status();
    });
    app.post('/api/instinct-link/resend', async (request, reply) => {
      const id = (request.body as { id?: unknown } | null)?.id;
      if (typeof id !== 'string' || !/^[a-f0-9]{8,32}$/.test(id))
        return reply.code(400).send({ error: 'Send the id of the request to resend.' });
      const entry = resendable;
      if (!entry || entry.id !== id)
        return reply.code(404).send({ error: 'That request is no longer waiting to be resent.' });
      if (resending) return reply.code(409).send({ error: 'A resend is already running.' });
      resending = true;
      try {
        const answer = await options.link.resend(id, new AbortController().signal);
        resendable = undefined;
        await entry.reply(answer.trim() || 'Instinct answered with an empty message.');
        return status();
      } catch (error) {
        if (error instanceof LinkFailure)
          resendable = { ...entry, reason: error.reason, message: error.message, at: Date.now() };
        return reply
          .code(502)
          .send({ error: error instanceof Error ? error.message : 'The resend failed.' });
      } finally {
        resending = false;
      }
    });
    app.post('/api/instinct-link/folder', async (request, reply) => {
      if (!options.folder)
        return reply.code(409).send({ error: 'This Lume build has no Instinct folder to share.' });
      const path = (request.body as { path?: unknown } | null)?.path;
      if (typeof path !== 'string' || !path.trim())
        return reply.code(400).send({ error: 'Send the folder path to share.' });
      try {
        await options.folder.open(path);
      } catch (error) {
        if (error instanceof ProjectFileError)
          return reply.code(400).send({ error: error.message });
        throw error;
      }
      return status();
    });
    app.delete('/api/instinct-link/folder', async (request, reply) => {
      if (!options.folder)
        return reply.code(409).send({ error: 'This Lume build has no Instinct folder to share.' });
      options.folder.close();
      options.approvals.clearSession();
      for (const item of options.approvals.pending()) options.approvals.decide(item.code, false);
      return status();
    });
  }

  return { runTurn, registerRoutes };
}

export async function createInstinctRouteFromEnvironment(
  env: NodeJS.ProcessEnv,
  makeTransport: (command: string, args: string[]) => InstinctTransport,
  stateFile?: string,
  controlTransport?: { inject?: ControlRequest },
) {
  const command = env.NOD_INSTINCT_LINK_COMMAND;
  const root = env.NOD_INSTINCT_LINK_ROOT;
  if (!command) return undefined;
  if (!root)
    throw new Error('NOD_INSTINCT_LINK_ROOT must name the project folder Instinct may use.');
  let args: string[] = [];
  if (env.NOD_INSTINCT_LINK_ARGS) {
    const parsed: unknown = JSON.parse(env.NOD_INSTINCT_LINK_ARGS);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))
      throw new Error('NOD_INSTINCT_LINK_ARGS must be a JSON array of strings.');
    args = parsed;
  }
  const approvals = createApprovals();
  // The env folder is only suggested in the UI: nothing is shared until the user shares one, and a
  // folder already shared is opened again from the record the link keeps beside its mode.
  const folder = await createProjectSession({
    approve: approvals.approve,
    suggested: root,
    store: createFolderStore(stateFile),
  });
  const late: { reply?: (text: string) => Promise<unknown> } = {};
  const control: { current?: Control } = {};
  const link = createInstinctLink({
    transport: makeTransport(command, args),
    files: sessionFiles(folder),
    onLateReply: (text) => {
      void late.reply?.(text).catch(() => {});
    },
    control: {
      handle: (frame, signal) => {
        if (!control.current)
          return Promise.reject(
            new ProjectFileError('This Lume build has no control channel yet.'),
          );
        return control.current.handle(frame, signal);
      },
    },
  });
  return createInstinctRoute({
    link,
    approvals,
    mode: createModeStore(stateFile),
    folder,
    project: nodePath.basename(root),
    late,
    control,
    ...(controlTransport ? { controlTransport } : {}),
  });
}
