import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/* The Chrome Lume started on the copy of the owner's profile is an ordinary browser with an
   ordinary window. The panel is a view of one of its tabs, so the same browser is both "in the
   panel" and "a Chrome window": these two calls only move that window in and out of sight. Nothing
   here closes the browser or its tabs. */

export interface ChromeWindowState {
  available: boolean;
  visible?: boolean;
  reason?: string;
  /* Whether pressing the control can start a browser when there is no window to move. */
  canStart?: boolean;
}

const runCommand = promisify(execFile);

export type WindowRunner = (script: string) => Promise<string>;

const powershell: WindowRunner = async (script) => {
  const { stdout } = await runCommand(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, maxBuffer: 1024 * 1024 },
  );
  return stdout;
};

/* Windows' own calls, compiled in the same process so no helper file is left behind. */
const user32 = [
  "Add-Type -Namespace LumeWindow -Name Native -MemberDefinition '",
  '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
  '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);',
  '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
  "';",
].join(' ');

function script(pid: number, visible?: boolean): string {
  const handle =
    "$p = Get-Process -Id " +
    pid +
    " -ErrorAction SilentlyContinue; if (-not $p) { '{\"ok\":false,\"reason\":\"gone\"}' } else { $h = $p.MainWindowHandle; if ($h -eq 0) { '{\"ok\":false,\"reason\":\"no window\"}' } else {";
  if (visible === undefined)
    return [user32, handle, "'{\"ok\":true,\"visible\":' + ([LumeWindow.Native]::IsWindowVisible($h)).ToString().ToLower() + '}' } }"].join(
      ' ',
    );
  const show = visible
    ? '[LumeWindow.Native]::ShowWindow($h, 5) | Out-Null; [LumeWindow.Native]::SetForegroundWindow($h) | Out-Null;'
    : '[LumeWindow.Native]::ShowWindow($h, 0) | Out-Null;';
  return [
    user32,
    handle,
    show,
    "'{\"ok\":true,\"visible\":' + ([LumeWindow.Native]::IsWindowVisible($h)).ToString().ToLower() + '}' } }",
  ].join(' ');
}

function parse(answer: string): ChromeWindowState {
  const line = answer
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith('{'))
    .pop();
  if (!line) return { available: false, reason: 'The Windows helper did not answer.' };
  try {
    const value = JSON.parse(line) as { ok?: unknown; visible?: unknown; reason?: unknown };
    if (value.ok !== true)
      return {
        available: false,
        reason: typeof value.reason === 'string' ? value.reason : 'Chrome has no window to move.',
      };
    return { available: true, visible: value.visible === true };
  } catch {
    return { available: false, reason: 'The Windows helper did not answer.' };
  }
}

export async function readChromeWindow(
  pid: number,
  platform: NodeJS.Platform,
  run: WindowRunner = powershell,
): Promise<ChromeWindowState> {
  if (platform !== 'win32')
    return { available: false, reason: 'This works on Windows only.', canStart: false };
  try {
    return parse(await run(script(pid)));
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'The Windows helper could not run.',
    };
  }
}

export async function setChromeWindow(
  pid: number,
  visible: boolean,
  platform: NodeJS.Platform,
  run: WindowRunner = powershell,
): Promise<ChromeWindowState> {
  if (platform !== 'win32')
    return { available: false, reason: 'This works on Windows only.', canStart: false };
  try {
    return parse(await run(script(pid, visible)));
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'The Windows helper could not run.',
    };
  }
}
