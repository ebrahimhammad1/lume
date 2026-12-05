// The Telegram login for the Instinct link, driven from Lume's settings instead of a terminal.
// It runs the bundled bridge in its JSON login mode (`-m nodbridge login-json`): one request
// line in, one event line out. The phone, the code and the two-step password go straight to
// that process and are never logged or kept.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

const COMMANDS = new Set(['status', 'start', 'code', 'password', 'cancel']);
const REPLY_TIMEOUT_MS = 120_000;
const KEPT = ['SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'PATH', 'Path', 'USERPROFILE', 'HOME'];
// The helper's stderr used to be thrown away, so a dead helper left the owner with "The
// Telegram login stopped" and no reason at all. The tail is kept and put in the message.
const KEPT_ERROR_CHARS = 1200;
const SHOWN_ERROR_CHARS = 300;

function text(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit)
    throw new Error('Check what you entered and try again.');
  return value.trim();
}

export function telegramLoginRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !COMMANDS.has(input.cmd))
    throw new Error('This action is unavailable.');
  if (input.cmd === 'start') {
    const phone = text(input.phone, 24);
    if (!/^\+?[\d\s().-]{6,24}$/.test(phone))
      throw new Error('Enter the phone number with its country code, like +201234567890.');
    return { cmd: 'start', phone };
  }
  if (input.cmd === 'code') return { cmd: 'code', code: text(input.code, 12) };
  if (input.cmd === 'password') {
    if (typeof input.password !== 'string' || !input.password || input.password.length > 256)
      throw new Error('Enter your Telegram two-step verification password.');
    return { cmd: 'password', password: input.password };
  }
  return { cmd: input.cmd };
}

/**
 * The folder `python -m nodbridge` resolves from: <engine>/instinct-bridge sits beside the
 * <engine>/python/python.exe the app points the link at. Without it the module is only found
 * when the working directory happens to be right, which is how the helper could die with an
 * ImportError and say nothing.
 */
function bridgeRoot(python) {
  if (!python) return undefined;
  const root = join(dirname(dirname(python)), 'instinct-bridge');
  return existsSync(join(root, 'nodbridge')) ? root : undefined;
}

/** The line of a Python traceback that says what actually went wrong. */
function reasonFrom(output) {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith('Traceback (most recent call last)'));
  if (!lines.length) return '';
  const last = lines[lines.length - 1];
  const before = lines.slice(0, -1).reverse().find((line) => line.startsWith('File "'));
  const reason = before ? `${last} (${before})` : last;
  return reason.length > SHOWN_ERROR_CHARS ? `${reason.slice(0, SHOWN_ERROR_CHARS)}...` : reason;
}

/**
 * `environment()` returns the bridge settings (NOD_TG_API_ID, NOD_TG_API_HASH, NOD_TG_SESSION,
 * NOD_INSTINCT_LINK_COMMAND) or an empty object when the link is not set up on this machine.
 */
export function createTelegramLogin({
  environment,
  spawn = nodeSpawn,
  base = process.env,
  timeoutMs = REPLY_TIMEOUT_MS,
}) {
  let child = null;
  let waiting = null;
  let pending = '';
  let errors = '';

  function finish(error, event) {
    const current = waiting;
    waiting = null;
    if (!current) return;
    clearTimeout(current.timer);
    if (error) current.reject(error);
    else current.resolve(event);
  }

  function stopped(prefix) {
    const reason = reasonFrom(errors);
    return new Error(reason ? `${prefix} ${reason}` : prefix);
  }

  function stop(prefix = 'The Telegram login stopped. Start again.') {
    const current = child;
    child = null;
    pending = '';
    if (current && !current.killed) current.kill();
    finish(stopped(prefix));
  }

  /* Telegram's flood wait is not an answer to a step: the step keeps waiting, with its clock
     pushed past the wait, instead of failing and making him start again. */
  function hold(seconds) {
    const current = waiting;
    if (!current) return;
    const wait = Math.min(Math.max(Number(seconds) || 0, 1), 900) * 1000 + 60_000;
    clearTimeout(current.timer);
    current.timer = setTimeout(() => {
      finish(new Error('Telegram did not answer in time. Start again.'));
      stop('Telegram did not answer in time. Start again.');
    }, wait);
  }

  function read(chunk) {
    pending += chunk;
    let at;
    while ((at = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, at).trim();
      pending = pending.slice(at + 1);
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (!event || typeof event.event !== 'string') continue;
        // "ready" says the helper reached Telegram. It is not an answer to a step, and it is
        // what tells a connect failure apart from a failure later in the login.
        if (event.event === 'ready') continue;
        if (event.event === 'waiting') {
          hold(event.seconds);
          continue;
        }
        finish(null, event);
      } catch {
        // Anything that is not an event line (a library warning) is not a reply.
      }
    }
  }

  function readError(chunk) {
    errors = `${errors}${chunk}`;
    if (errors.length > KEPT_ERROR_CHARS) errors = errors.slice(-KEPT_ERROR_CHARS);
  }

  async function ensure() {
    if (child) return;
    const settings = await environment();
    const python = settings.NOD_INSTINCT_LINK_COMMAND;
    if (!python || !settings.NOD_TG_API_ID || !settings.NOD_TG_API_HASH)
      throw new Error(
        'Save the api_id and api_hash first. Telegram login works in the installed Lume app.',
      );
    const apiId = String(settings.NOD_TG_API_ID).trim();
    if (!/^\d{1,12}$/.test(apiId))
      throw new Error(
        'The Telegram app id must be the number my.telegram.org gave you. Save it in Settings > General > Telegram app.',
      );
    const env = Object.fromEntries(KEPT.filter((key) => base[key]).map((key) => [key, base[key]]));
    const root = bridgeRoot(python);
    errors = '';
    const started = spawn(python, ['-m', 'nodbridge', 'login-json'], {
      ...(root ? { cwd: root } : {}),
      env: {
        ...env,
        ...(root
          ? { PYTHONPATH: [root, base.PYTHONPATH].filter(Boolean).join(delimiter) }
          : {}),
        NOD_TG_API_ID: apiId,
        NOD_TG_API_HASH: settings.NOD_TG_API_HASH,
        NOD_TG_SESSION: settings.NOD_TG_SESSION ?? '',
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = started;
    started.stdout.setEncoding('utf8');
    started.stdout.on('data', read);
    started.stderr?.setEncoding?.('utf8');
    started.stderr?.on('data', readError);
    // A helper that is already gone makes the write below fail; that failure is reported by
    // the exit handler, and this listener only stops it from becoming an uncaught throw.
    started.stdin?.on('error', () => {});
    started.on('error', () => {
      if (child === started) stop('The Telegram login could not start.');
    });
    started.on('exit', () => {
      if (child === started) stop();
    });
  }

  async function step(input) {
    const request = telegramLoginRequest(input);
    if (request.cmd === 'cancel') {
      stop('The Telegram login stopped. Start again.');
      return { event: 'cancelled' };
    }
    if (waiting) throw new Error('Wait for the last step to finish.');
    await ensure();
    const active = child;
    const event = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(new Error('Telegram did not answer in time. Start again.'));
        stop('Telegram did not answer in time. Start again.');
      }, timeoutMs);
      waiting = { resolve, reject, timer };
      active.stdin.write(`${JSON.stringify(request)}\n`);
    });
    // A finished login, or one that cannot continue, needs no process kept alive.
    if (event.event === 'logged_in' || request.cmd === 'status') stop();
    return event.event === 'error'
      ? { event: 'error', message: String(event.message ?? 'Telegram login failed.') }
      : event;
  }

  return { step, stop };
}
