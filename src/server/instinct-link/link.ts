import { randomBytes } from 'node:crypto';
import type { InstinctTransport } from '../../ports/instinct-link.ts';
import { chunkFrames, maxMessageBytes, parseFrame, type Frame } from './protocol.ts';
import { isControlKind, type Control } from './control.ts';
import { ApprovalDenied, ProjectFileError, type ProjectFiles } from './project-files.ts';

const defaultAnswerMillis = 5 * 60_000;
/* The bridge carries an answer to Telegram in at most 6 messages of 4000 characters, so an
   answer bigger than that failed the whole turn ("message too long for Telegram, 11 parts,
   max 6") and left the link looking dead. Cut it here, where the marker can say so. */
const telegramBytes = 20_000;
const recentLimit = 8;

/* The stdio adapter answers its own failures with a TEXT frame ("Instinct link failed: ..."),
   so Lume never waits on a bridge that cannot reach Telegram. The link turns that answer back
   into a failure, which is what makes the resend state in the UI possible. */
const bridgeFailurePrefix = 'Instinct link failed:';

export type LinkFailureReason = 'timeout' | 'bridge' | 'transport' | 'aborted' | 'unknown';

export class LinkFailure extends Error {
  readonly requestId: string;
  readonly reason: LinkFailureReason;

  constructor(message: string, requestId: string, reason: LinkFailureReason) {
    super(message);
    this.name = 'LinkFailure';
    this.requestId = requestId;
    this.reason = reason;
  }
}

export interface LinkHealth {
  state: 'connected' | 'unreachable';
  detail: string;
  at: number;
}

export interface InstinctLink {
  ask(text: string, signal: AbortSignal, onRequestId?: (id: string) => void): Promise<string>;
  resend(requestId: string, signal: AbortSignal): Promise<string>;
  status(): LinkHealth;
  close(): Promise<void>;
}

function fit(text: string) {
  if (Buffer.byteLength(text) <= telegramBytes) return text;
  const cut = Buffer.from(text)
    .subarray(0, telegramBytes - 90)
    .toString('utf8')
    .replace(/\uFFFD$/, '');
  return `${cut}\n(cut: ${Buffer.byteLength(text)} bytes in all; the chat carries about ${telegramBytes})`;
}

export function createInstinctLink(options: {
  transport: InstinctTransport;
  files: ProjectFiles;
  answerMillis?: number;
  newId?: () => string;
  now?: () => number;
  /* A reply can land after the turn that asked for it stopped waiting. It is still the answer
     the owner asked for, so it is handed over instead of being thrown away. */
  onLateReply?: (text: string) => void;
  /* Settings, models, browser and tools: what Instinct may change in Lume itself. Every one of
     them waits for an approval card, exactly like a file edit. */
  control?: Pick<Control, 'handle'>;
}): InstinctLink {
  const pending = new Map<string, { answer: (text: string) => void; signal: AbortSignal }>();
  const more = new Map<string, string[]>();
  const recent = new Map<string, { text: string; at: number }>();
  // A reply can land just after the turn that asked for it stopped waiting. Keeping the last
  // few lets a resend pick the answer up instead of asking again.
  const late = new Map<string, { text: string; at: number }>();
  const now = options.now ?? (() => Date.now());
  let health: LinkHealth = { state: 'connected', detail: '', at: now() };
  const mark = (state: LinkHealth['state'], detail: string) => {
    health = { state, detail, at: now() };
  };
  const sendFrames = async (
    id: string,
    kind: Parameters<typeof chunkFrames>[1],
    payload: string,
  ) => {
    for (const line of chunkFrames(id, kind, payload)) await options.transport.send(line);
  };
  const newId = options.newId ?? (() => randomBytes(4).toString('hex'));

  async function respond(frame: Frame, signal: AbortSignal) {
    try {
      let text: string;
      if (frame.kind === 'READ') text = await options.files.read(frame.payload.trim());
      else if (frame.kind === 'RUN') text = await options.files.run(frame.payload, signal);
      else {
        const input = JSON.parse(frame.payload) as { path?: unknown; edits?: unknown };
        if (typeof input.path !== 'string' || !Array.isArray(input.edits))
          throw new ProjectFileError('EDIT needs {"path": string, "edits": [{oldText, newText}]}.');
        const edits = input.edits.map((item: Record<string, unknown>) => {
          if (typeof item?.oldText !== 'string' || typeof item?.newText !== 'string')
            throw new ProjectFileError('Each edit needs string oldText and newText.');
          return { oldText: item.oldText, newText: item.newText };
        });
        text = await options.files.edit(input.path, edits, signal);
      }
      await sendFrames(frame.id, 'RESULT', fit(text));
    } catch (error) {
      const denied = error instanceof ApprovalDenied;
      const reason =
        error instanceof ProjectFileError || denied
          ? error.message
          : error instanceof SyntaxError
            ? 'The payload is not valid JSON.'
            : `The request failed: ${error instanceof Error ? error.message : 'unknown error'}`;
      await sendFrames(frame.id, 'DENIED', fit(reason)).catch(() => {});
    }
  }

  const stop = options.transport.onLine((line) => {
    const first = parseFrame(line);
    if (!first) {
      console.error('nodbridge: drop reason=unparsed');
      return;
    }
    const entry = pending.get(first.id);
    if (!entry) {
      if (first.kind === 'TEXT') {
        late.set(first.id, { text: first.payload, at: now() });
        for (const key of late.keys()) {
          if (late.size <= recentLimit) break;
          late.delete(key);
        }
      }
      console.error(`nodbridge: drop id=${first.id} kind=${first.kind} reason=no-pending`);
      if (first.kind === 'TEXT' && first.payload.trim()) options.onLateReply?.(first.payload);
      return;
    }
    if (first.kind === 'MORE') {
      const parts = more.get(first.id) ?? [];
      parts.push(first.payload);
      if (Buffer.byteLength(parts.join('')) > maxMessageBytes) {
        more.delete(first.id);
        return;
      }
      more.set(first.id, parts);
      return;
    }
    const frame = { ...first, payload: [...(more.get(first.id) ?? []), first.payload].join('') };
    more.delete(first.id);
    if (frame.kind === 'TEXT') entry.answer(frame.payload);
    else if (frame.kind === 'READ' || frame.kind === 'EDIT' || frame.kind === 'RUN')
      void respond(frame, entry.signal);
    else if (isControlKind(frame.kind)) void respondControl(frame, entry.signal);
  });

  /* A control frame is answered twice. The result answers the command, and a short line on the same
     id answers the message the command came from: that message is still a question in the chat
     until a TEXT closes it, and without the second answer the chat sits waiting with its send
     button locked until the question times out. */
  async function respondControl(frame: Frame, signal: AbortSignal) {
    let closing = 'Done.';
    try {
      if (!options.control) throw new ProjectFileError('This Lume build has no control channel.');
      const answer = await options.control.handle(frame, signal);
      const text = typeof answer === 'string' ? answer : answer.text;
      await sendFrames(frame.id, 'RESULT', fit(text));
      // A picture travels as its path: the bridge reads the file and sends it to Telegram.
      if (typeof answer !== 'string' && answer.photo)
        await sendFrames(frame.id, 'PHOTO', fit(answer.photo));
      if (text.trim() !== '') closing = text;
    } catch (error) {
      const denied = error instanceof ApprovalDenied;
      const reason = denied || error instanceof ProjectFileError
        ? error.message
        : `The request failed: ${error instanceof Error ? error.message : 'unknown error'}`;
      await sendFrames(frame.id, 'DENIED', fit(reason)).catch(() => {});
      closing = reason;
    }
    /* Short on purpose: the result has already been sent, and a second full copy would cost the
       chat another message and a second trip through the same size limit. */
    const line = closing.trim() === '' ? 'Done.' : closing.trim().split('\n')[0]!.slice(0, 200);
    await sendFrames(frame.id, 'TEXT', fit(line)).catch(() => {});
  }

  async function request(id: string, text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const early = late.get(id);
    if (early) {
      late.delete(id);
      if (now() - early.at <= (options.answerMillis ?? defaultAnswerMillis)) {
        mark('connected', '');
        return early.text;
      }
    }
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), options.answerMillis ?? defaultAnswerMillis);
    const either = AbortSignal.any([signal, timeout.signal]);
    const answer = new Promise<string>((resolve, reject) => {
      pending.set(id, { answer: resolve, signal: either });
      either.addEventListener(
        'abort',
        () =>
          reject(
            signal.aborted
              ? signal.reason
              : new LinkFailure(
                  'Instinct did not answer in time. A late answer still appears in this chat.',
                  id,
                  'timeout',
                ),
          ),
        { once: true },
      );
    });
    try {
      await sendFrames(id, 'ASK', text);
      const reply = await answer;
      if (reply.startsWith(bridgeFailurePrefix)) {
        const detail = reply.slice(bridgeFailurePrefix.length).trim();
        mark('unreachable', detail || 'The Instinct bridge reported a failure.');
        throw new LinkFailure(reply, id, 'bridge');
      }
      mark('connected', '');
      return reply;
    } catch (error) {
      if (error instanceof LinkFailure) throw error;
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : 'unknown error';
      mark('unreachable', detail);
      throw new LinkFailure(detail, id, 'transport');
    } finally {
      clearTimeout(timer);
      pending.delete(id);
      more.delete(id);
    }
  }

  async function ask(text: string, signal: AbortSignal, onRequestId?: (id: string) => void) {
    const id = newId();
    recent.set(id, { text, at: now() });
    for (const key of recent.keys()) {
      if (recent.size <= recentLimit) break;
      recent.delete(key);
    }
    onRequestId?.(id);
    return request(id, text, signal);
  }

  async function resend(requestId: string, signal: AbortSignal) {
    const entry = recent.get(requestId);
    if (!entry)
      throw new LinkFailure(
        'That request is no longer waiting to be resent. Send the message again.',
        requestId,
        'unknown',
      );
    return request(requestId, entry.text, signal);
  }

  function status(): LinkHealth {
    const transport = options.transport.state?.();
    if (transport?.state === 'unreachable') return transport;
    return health;
  }

  return {
    ask,
    resend,
    status,
    async close() {
      stop();
      pending.clear();
      await options.transport.close();
    },
  };
}
