import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Computer } from '../../ports/computer.ts';
import { serviceEnvironment } from '../process.ts';
import { createBridgeComputer } from './client.ts';

export type BrowserBridgeLauncher = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;
export function browserNamespace(dataRoot: string) {
  return `sk-${createHash('sha256').update(resolve(dataRoot)).digest('hex').slice(0, 24)}`;
}

/* The browser lives in a container that is created once, when Lume starts. Nothing else in
   the app starts it again, so a container that stops (the memory limit, a crash) used to
   keep every later browser step failing until the whole app restarted. This brings it back. */
const socketProbe =
  'const s=require("node:net").connect("/data/control.sock");' +
  's.on("connect",()=>{s.end();process.exit(0)});s.on("error",()=>process.exit(1))';

function dockerCommand(
  launch: BrowserBridgeLauncher,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = launch('docker', args, { env: serviceEnvironment(), shell: false });
    } catch {
      resolve({ code: null, out: '', err: '' });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      err += chunk;
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code));
  });
}

export async function ensureBrowserContainer(
  launch: BrowserBridgeLauncher,
  container: string,
  waitMs = 20_000,
): Promise<boolean> {
  const inspected = await dockerCommand(
    launch,
    ['inspect', '--format', '{{.State.Running}}', container],
    15_000,
  );
  if (inspected.code !== 0) return false;
  const ready = async () =>
    (await dockerCommand(launch, ['exec', container, 'node', '-e', socketProbe], 15_000)).code ===
    0;
  const running = inspected.out.trim() === 'true';
  if (running && (await ready())) return true;
  const restarted = await dockerCommand(launch, [running ? 'restart' : 'start', container], 90_000);
  if (restarted.code !== 0) return false;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await ready()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

export function createContainerBrowserComputer(options: {
  dataRoot: string;
  container?: string;
  spawn?: BrowserBridgeLauncher;
  timeoutMs?: number;
  drainTimeoutMs?: number;
}): Computer {
  const container = options.container ?? 'nod-browser';
  if (!/^nod-browser(?:-[a-zA-Z0-9_-]+)?$/.test(container))
    throw new Error('BROWSER_CONTAINER must identify a Lume browser.');
  const launch = options.spawn ?? spawn;
  return createBridgeComputer({
    namespace: browserNamespace(options.dataRoot),
    timeoutMs: options.timeoutMs,
    drainTimeoutMs: options.drainTimeoutMs,
    // The container is started with the real docker, never with an injected launcher: the
    // launcher exists to stand in for the browser frame channel, not for the container.
    ensure: () => ensureBrowserContainer(spawn, container),
    launch: () =>
      launch('docker', ['exec', '-i', '--user', 'node', container, 'node', '/app/bridge.mjs'], {
        env: serviceEnvironment(),
        shell: false,
      }),
  });
}
