import { spawn } from 'node:child_process';
import type { InstinctTransport } from '../../ports/instinct-link.ts';

const escapeLine = (line: string) => line.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n');
const unescapeLine = (line: string) =>
  line.replace(/\\(\\|n)/g, (_, char: string) => (char === 'n' ? '\n' : '\\'));

export function createStdioTransport(options: {
  command: string;
  args?: string[];
  cwd?: string;
}): InstinctTransport {
  const child = spawn(options.command, options.args ?? [], {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  // Proof the reader exists, on the same stderr the app copies into its log: without this line
  // a frame that reaches nobody looks exactly like a reader that was never started.
  console.error(`nodbridge: reader start pid=${child.pid ?? 'pending'} cmd=${options.command}`);
  const listeners = new Set<(line: string) => void>();
  let failure: Error | undefined;
  let failedAt = Date.now();
  const startedAt = Date.now();
  const fail = (error: Error) => {
    failure ??= error;
    failedAt = Date.now();
  };
  child.on('error', (error) => {
    fail(new Error(`The Instinct bridge process failed: ${error.message}`));
  });
  child.on('exit', (code) => {
    flush();
    fail(new Error(`The Instinct bridge process exited with code ${code}.`));
  });
  child.stdin.on('error', () => {});
  // The bridge writes one escaped frame per line. Reading with a buffer of our own, split only
  // on \n, means a payload carrying a lone carriage return cannot cut a frame in half, and a
  // frame that arrives across two chunks is joined before it is read.
  let buffered = '';
  const describe = (line: string) => {
    const frame = /^NOD#([a-f0-9]{8,32}) ([A-Z]+)/.exec(line);
    return frame ? ` id=${frame[1]} kind=${frame[2]}` : ' id=none';
  };
  const deliver = (raw: string) => {
    const line = unescapeLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    console.error(`nodbridge: line chars=${line.length}${describe(line)}`);
    for (const listener of listeners) listener(line);
  };
  const flush = () => {
    if (!buffered) return;
    const rest = buffered;
    buffered = '';
    deliver(rest);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffered += chunk;
    let cut = buffered.indexOf('\n');
    while (cut >= 0) {
      deliver(buffered.slice(0, cut));
      buffered = buffered.slice(cut + 1);
      cut = buffered.indexOf('\n');
    }
  });
  return {
    async send(line) {
      if (failure) throw failure;
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(`${escapeLine(line)}\n`, (error) => (error ? reject(error) : resolve())),
      );
    },
    onLine(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    state() {
      return failure
        ? { state: 'unreachable' as const, detail: failure.message, at: failedAt }
        : { state: 'connected' as const, detail: '', at: startedAt };
    },
    async close() {
      listeners.clear();
      child.kill();
    },
  };
}
