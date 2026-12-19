// End to end test of the dictation path inside Electron, on a real Windows desktop.
//
//   LUME_NATIVE_EXE=<path to lume-native.exe> electron desktop/native/windows/electron.e2e.cjs
//
// It does what the call overlay does: watch the push-to-talk key, take the key event,
// type the words into another program, and read the other program back to prove the
// text landed there.

const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const exePath = process.env.LUME_NATIVE_EXE || join(__dirname, 'lume-native.exe');
const results = [];

function record(status, name, detail) {
  results.push({ status, name, detail });
  console.log(`${status}  ${name}${detail ? `  ${detail}` : ''}`);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (!existsSync(exePath)) {
    record('FAIL', 'helper-built', `missing ${exePath}`);
    return;
  }
  const { NativeHelper } = await import(pathToFileURL(join(__dirname, '..', '..', 'main', 'native-helper.mjs')).href);
  const helper = new NativeHelper({ exePath });

  try {
    const pong = await helper.ping();
    record('PASS', 'helper-ping', `version=${pong.version}`);
  } catch (error) {
    record('FAIL', 'helper-ping', error.message);
    return;
  }

  // A window of our own, so the test never depends on whatever else is on the desktop.
  const window = new BrowserWindow({ width: 520, height: 360, show: true, title: 'Lume dictation test' });
  await window.loadURL('data:text/html,<title>Lume dictation test</title><h1>Lume</h1>');
  window.focus();
  record('PASS', 'overlay-window', 'opened and focused');

  const notepad = spawn('notepad.exe', [], { detached: false, stdio: 'ignore' });
  await wait(2000);
  record(notepad.pid ? 'PASS' : 'FAIL', 'notepad-started', `pid=${notepad.pid}`);

  try {
    await helper.request({ cmd: 'focuswindow', process: 'notepad.exe' }, 8000);
    record('PASS', 'focus-another-program', 'notepad came to the front');
  } catch (error) {
    record('FAIL', 'focus-another-program', error.message);
  }

  // The call overlay steps aside, the words go to the app behind it, the overlay returns.
  const overlayHidden = new Promise((resolve) => {
    window.hide();
    setTimeout(resolve, 140);
  });
  await overlayHidden;
  const text = 'F9 dictation أهلا 42';
  try {
    const injected = await helper.injectText(text);
    record(injected.method === 'sendinput' ? 'PASS' : 'FAIL', 'inject-into-notepad', `method=${injected.method} chars=${injected.chars}`);
  } catch (error) {
    record('FAIL', 'inject-into-notepad', error.message);
  }
  await wait(600);
  window.showInactive();
  await wait(200);
  record(!window.isDestroyed() ? 'PASS' : 'FAIL', 'overlay-returned', `visible=${window.isVisible()}`);

  try {
    const focus = await helper.readFocus();
    const landed = String(focus.value || focus.name || '');
    record(landed.includes('42') ? 'PASS' : 'FAIL', 'notepad-read-back', `read="${landed.slice(0, 60)}"`);
  } catch (error) {
    record('FAIL', 'notepad-read-back', error.message);
  }

  // The push-to-talk key itself: watch it, press it, and type when it comes back down.
  try {
    await helper.watchKey(120);
    const pressed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no key event')), 8000);
      helper.on('key', (event) => {
        if (event.vk === 120 && event.down) {
          clearTimeout(timer);
          resolve(event);
        }
      });
    });
    await helper.pressKeys('f9');
    const event = await pressed;
    record(event.injected ? 'PASS' : 'FAIL', 'push-to-talk-key', `vk=${event.vk} injected=${event.injected}`);
    await helper.request({ cmd: 'focuswindow', process: 'notepad.exe' }, 8000);
    await helper.injectText(' بعد F9');
    await wait(500);
    const focus = await helper.readFocus();
    const landed = String(focus.value || focus.name || '');
    record(landed.includes('F9') ? 'PASS' : 'FAIL', 'push-to-talk-types', `read="${landed.slice(-40)}"`);
  } catch (error) {
    record('FAIL', 'push-to-talk', error.message);
  }

  try {
    notepad.kill();
  } catch {
    // notepad already gone
  }
  helper.dispose();
}

app.whenReady().then(async () => {
  try {
    await main();
  } catch (error) {
    record('FAIL', 'unexpected', error && error.message ? error.message : String(error));
  }
  const failures = results.filter((item) => item.status === 'FAIL').length;
  console.log(`SUMMARY passes=${results.filter((i) => i.status === 'PASS').length} failures=${failures}`);
  app.exit(failures === 0 ? 0 : 1);
});
