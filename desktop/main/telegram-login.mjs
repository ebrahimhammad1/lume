// The Telegram login for the Instinct link, driven from Lume's settings instead of a terminal.
// It runs the bundled bridge in its JSON login mode (`-m nodbridge login-json`): one request
// line in, one event line out. The phone, the code and the two-step password go straight to
// that process and are never logged or kept.
import { spawn as nodeSpawn } from 'node:child_process';

const COMMANDS = new Set(['status', 'start', 'code', 'password', 'cancel']);
const REPLY_TIMEOUT_MS = 120_000;
const KEPT = ['SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'PATH', 'Path', 'USERPROFILE', 'HOME'];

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

  function finish(error, event) {
    const current = waiting;
    waiting = null;
    if (!current) return;
    clearTimeout(current.timer);
    if (error) current.reject(error);
    else current.resolve(event);
  }

  function stop() {
    const current = child;
    child = null;
    pending = '';
    if (current && !current.killed) current.kill();
    finish(new Error('The Telegram login stopped. Start again.'));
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
        if (event && typeof event.event === 'string') finish(null, event);
      } catch {
        // Anything that is not an event line (a library warning) is not a reply.
      }
    }
  }

  async function ensure() {
    if (child) return;
    const settings = await environment();
    const python = settings.NOD_INSTINCT_LINK_COMMAND;
    if (!python || !settings.NOD_TG_API_ID || !settings.NOD_TG_API_HASH)
      throw new Error(
        'Save the api_id and api_hash first. Telegram login works in the installed Lume app.',
      );
    const env = Object.fromEntries(KEPT.filter((key) => base[key]).map((key) => [key, base[key]]));
    const started = spawn(python, ['-m', 'nodbridge', 'login-json'], {
      env: {
        ...env,
        NOD_TG_API_ID: settings.NOD_TG_API_ID,
        NOD_TG_API_HASH: settings.NOD_TG_API_HASH,
        NOD_TG_SESSION: settings.NOD_TG_SESSION ?? '',
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    child = started;
    started.stdout.setEncoding('utf8');
    started.stdout.on('data', read);
    started.on('error', () => {
      if (child === started) stop();
    });
    started.on('exit', () => {
      if (child === started) stop();
    });
  }

  async function step(input) {
    const request = telegramLoginRequest(input);
    if (request.cmd === 'cancel') {
      stop();
      return { event: 'cancelled' };
    }
    if (waiting) throw new Error('Wait for the last step to finish.');
    await ensure();
    const active = child;
    const event = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(new Error('Telegram did not answer in time. Start again.'));
        stop();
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
