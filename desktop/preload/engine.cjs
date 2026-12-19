const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...values) =>
  ipcRenderer.invoke(channel, ...values).catch((error) => {
    throw new Error(
      String(error?.message).replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ''),
    );
  });

const focusListeners = new Set();
const settingsListeners = new Set();
const navigationListeners = new Set();
let pendingNavigation;
const feedbackListeners = new Set();
let pendingSettings;
let pendingFeedback = false;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let pendingFocus;
ipcRenderer.on('nod:focus-message', (_event, value) => {
  if (value !== null && (!value || !uuid.test(value.threadId) || !uuid.test(value.messageId)))
    return;
  const target = value === null ? null : { threadId: value.threadId, messageId: value.messageId };
  if (focusListeners.size === 0) pendingFocus = target;
  else for (const listener of focusListeners) listener(target);
});

ipcRenderer.on('nod:settings:focus', (_event, section) => {
  if (!['general', 'models', 'preferences'].includes(section)) return;
  if (!settingsListeners.size) pendingSettings = section;
  else for (const listener of settingsListeners) listener(section);
});

ipcRenderer.on('nod:navigate', (_event, path) => {
  if (typeof path !== 'string') return;
  if (!navigationListeners.size) pendingNavigation = path;
  else for (const listener of navigationListeners) listener(path);
});

ipcRenderer.on('nod:feedback:open', () => {
  if (!feedbackListeners.size) pendingFeedback = true;
  else for (const listener of feedbackListeners) listener();
});

const remote = process.argv.includes('--nod-remote');
const localRuntime = remote
  ? undefined
  : {
      status: () => invoke('nod:status'),
      subscribeStatus: (listener) => {
        const receive = (_event, value) => listener(value);
        ipcRenderer.on('nod:status', receive);
        return () => ipcRenderer.removeListener('nod:status', receive);
      },
      prepare: (options) => invoke('nod:prepare', options),
      setup: () => invoke('nod:setup:get'),
      completePreferences: () => invoke('nod:setup:preferences'),
      reconcileSetup: () => invoke('nod:setup:reconcile'),
    };

contextBridge.exposeInMainWorld('lumeCall', {
  close: () => invoke('nod:call:close'),
});

contextBridge.exposeInMainWorld('nodDesktop', {
  openCall: () => invoke('nod:call:open'),
  nativeStatus: () => invoke('nod:native:status'),
  nativeInject: (text, delayMs) => invoke('nod:native:inject', text, delayMs),
  nativeKey: (combo) => invoke('nod:native:key', combo),
  nativeFocus: () => invoke('nod:native:focus'),
  nativeWatch: (vk) => invoke('nod:native:watch', vk),
  nativeUnwatch: () => invoke('nod:native:unwatch'),
  nativeClipboard: (op, text) => invoke('nod:native:clipboard', op, text),
  nativeDictate: (text) => invoke('nod:native:dictate', text),
  onNativeKey: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on('nod:native:key', receive);
    return () => ipcRenderer.removeListener('nod:native:key', receive);
  },
  closeCall: () => invoke('nod:call:close'),
  protocolVersion: 1,
  mode: remote ? 'remote' : 'local',
  ...(localRuntime
    ? {
        localRuntime,
        status: localRuntime.status,
        prepare: localRuntime.prepare,
        onStatus: localRuntime.subscribeStatus,
      }
    : {}),
  remote,
  fileAction: (id, action) => invoke('nod:file:action', id, action),
  fileMenu: (id, image) => invoke('nod:file:menu', id, image),
  ready: () => invoke('nod:renderer-ready'),
  updateStatus: () => invoke('nod:updates:status'),
  dismissUpdate: (version) => invoke('nod:updates:dismiss', version),
  retryUpdate: (id) => invoke('nod:updates:retry', id),
  downloadUpdate: () => invoke('nod:updates:download'),
  restartUpdate: () => invoke('nod:updates:restart'),
  onUpdateStatus: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on('nod:updates:status', receive);
    return () => ipcRenderer.removeListener('nod:updates:status', receive);
  },
  /* Small patch releases. The page asks for the current status, can ask for an install, and
     subscribes to progress; the install itself runs in the main process. */
  patchStatus: () => invoke('nod:patches:status'),
  installPatch: () => invoke('nod:patches:install'),
  pickFolder: () => invoke('nod:folder:pick'),
  onPatchStatus: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on('nod:patches:status', receive);
    return () => ipcRenderer.removeListener('nod:patches:status', receive);
  },
  openSettings: (section = 'general') => invoke('nod:settings:open', section),
  onNavigate: (listener) => {
    if (typeof listener !== 'function') throw new TypeError('A navigation listener is required.');
    navigationListeners.add(listener);
    if (pendingNavigation !== undefined) {
      const path = pendingNavigation;
      pendingNavigation = undefined;
      listener(path);
    }
    return () => navigationListeners.delete(listener);
  },
  openExternal: (url) => invoke('nod:external', url),
  getSettings: () => invoke('nod:settings:get'),
  saveSettings: (input) => invoke('nod:settings:save', input),
  saveTelegram: (input) => invoke('nod:settings:telegram', input),
  telegramLogin: (input) => invoke('nod:telegram:login', input),
  savePreferences: (input) => invoke('nod:preferences:save', input),
  getZoomFactor: () => invoke('nod:zoom:get'),
  setZoomFactor: (factor) => invoke('nod:zoom:set', factor),
  removeAllData: () => invoke('nod:data:remove'),
  onOpenSettings: (listener) => {
    if (typeof listener !== 'function') throw new TypeError('A settings listener is required.');
    settingsListeners.add(listener);
    if (pendingSettings !== undefined) {
      const section = pendingSettings;
      pendingSettings = undefined;
      listener(section);
    }
    return () => settingsListeners.delete(listener);
  },
  getPreferences: () => invoke('nod:preferences:get'),
  takeAppOpening: (consented, distinctId) => invoke('nod:analytics:opening', consented, distinctId),
  getFeedbackContext: () => invoke('nod:feedback:context'),
  captureFeedbackScreenshot: () => invoke('nod:feedback:capture'),
  onFeedbackRequested: (listener) => {
    if (typeof listener !== 'function') throw new TypeError('A feedback listener is required.');
    feedbackListeners.add(listener);
    if (pendingFeedback) {
      pendingFeedback = false;
      listener();
    }
    return () => feedbackListeners.delete(listener);
  },
  setTheme: (theme) => invoke('nod:preferences:theme', theme),
  getChatReadCursor: (ownerId, threadId) => invoke('nod:chat-read:get', ownerId, threadId),
  setChatReadCursor: (ownerId, threadId, cursor) =>
    invoke('nod:chat-read:set', ownerId, threadId, cursor),
  onFocusMessage: (listener) => {
    if (typeof listener !== 'function') throw new TypeError('A message listener is required.');
    focusListeners.add(listener);
    if (pendingFocus !== undefined) {
      const target = pendingFocus;
      pendingFocus = undefined;
      listener(target);
    }
    return () => focusListeners.delete(listener);
  },
  onPreferences: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on('nod:preferences', receive);
    return () => ipcRenderer.removeListener('nod:preferences', receive);
  },
});

/*
 * The update panel.
 *
 * It lives here rather than in the page because the page is served by the engine: a panel built
 * in the preload needs no change to the web bundle, no extra request, and no relaxation of the
 * page's content policy. It shows what changed, how the install is going, and says plainly when
 * a restart is still needed.
 */
const patchPhases = new Set(['available', 'downloading', 'applying', 'installed', 'failed']);

function patchPanel() {
  if (remote || typeof document === 'undefined') return;
  let element;
  let body;
  let title;
  let actions;
  let status;

  const style = {
    position: 'fixed',
    right: '18px',
    bottom: '18px',
    zIndex: '2147483000',
    width: '320px',
    padding: '14px 16px',
    borderRadius: '14px',
    background: 'rgba(20, 20, 24, 0.96)',
    color: '#f5f5f7',
    font: '13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif',
    boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)',
    border: '1px solid rgba(255, 255, 255, 0.12)',
  };

  function mount() {
    if (element) return;
    element = document.createElement('aside');
    element.setAttribute('role', 'status');
    element.setAttribute('aria-label', 'Lume update');
    Object.assign(element.style, style);
    title = document.createElement('strong');
    body = document.createElement('p');
    body.style.margin = '6px 0 10px';
    body.style.color = 'rgba(245, 245, 247, 0.78)';
    actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '8px';
    const hide = document.createElement('button');
    hide.textContent = 'Hide';
    hide.style.cssText =
      'margin-left:auto;background:none;border:none;color:rgba(245,245,247,0.6);cursor:pointer;font:inherit';
    hide.onclick = () => element?.remove();
    element.append(title, body, actions);
    actions.append(hide);
    document.body.append(element);
  }

  function button(label, onClick) {
    const control = document.createElement('button');
    control.textContent = label;
    control.style.cssText =
      'background:#f5f5f7;color:#101014;border:none;border-radius:8px;padding:5px 12px;cursor:pointer;font:inherit;font-weight:600';
    control.onclick = onClick;
    return control;
  }

  function render(next) {
    status = next;
    if (!status || !patchPhases.has(status.phase)) {
      element?.remove();
      element = undefined;
      return;
    }
    mount();
    const version = status.version ? ` ${status.version}` : '';
    if (status.phase === 'failed') {
      title.textContent = 'Lume could not install the update';
      body.textContent = `${status.failure?.message ?? 'Something went wrong.'} Your installed files are unchanged.`;
      return;
    }
    if (status.phase === 'available') {
      title.textContent = `Lume${version} is available`;
      body.textContent = status.notes || 'A small update is ready.';
      if (![...actions.querySelectorAll('button')].some((item) => item.dataset.install))
        actions.prepend(
          Object.assign(
            button('Install now', () => invoke('nod:patches:install')),
            {
              dataset: { install: '1' },
            },
          ),
        );
      return;
    }
    if (status.phase === 'downloading') {
      title.textContent = `Installing Lume${version}`;
      body.textContent = status.total
        ? `${status.done} of ${status.total} files`
        : 'Starting the install.';
      return;
    }
    if (status.phase === 'applying') {
      title.textContent = `Installing Lume${version}`;
      body.textContent = 'Replacing the files.';
      return;
    }
    title.textContent = `Lume${version} is installed`;
    body.textContent = status.restart
      ? 'Restart Lume to finish. Everything else can keep running.'
      : 'This is live now.';
  }

  ipcRenderer.on('nod:patches:status', (_event, value) => render(value));
  const start = () =>
    invoke('nod:patches:status')
      .then(render)
      .catch(() => {});
  if (document.readyState === 'loading')
    window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}

/*
 * Share folder.
 *
 * The composer's Share folder button opens a panel whose only input is a typed path. On the
 * desktop the operating system draws the folder picker instead: the panel asks for a folder as
 * soon as it appears and fills in what was chosen. Cancelling leaves the panel exactly as it
 * was, typed path and all, so nothing is lost when the picker cannot open.
 */
function shareFolderPicker() {
  if (remote || typeof document === 'undefined' || typeof MutationObserver !== 'function') return;
  let picking = false;
  let styled = false;

  /* The panel's text field is turned into a quiet line of text by a stylesheet of its own, and the
     chosen folder is written into the field the page already keeps, so nothing is ever inserted
     into the page's own markup: the page re-renders that panel, and a foreign node inside it makes
     it rebuild the field on every render. Clicking the line opens the picker again. */
  const style = () => {
    if (styled || typeof document.head === 'undefined') return;
    styled = true;
    const sheet = document.createElement('style');
    sheet.dataset.lumeShare = '1';
    sheet.textContent = `
      .project-share-panel input.project-share-input {
        border: none !important;
        background: transparent !important;
        color: rgba(245, 245, 247, 0.55) !important;
        font-size: 12px !important;
        padding: 0 !important;
        margin: 0 0 10px !important;
        caret-color: transparent;
        cursor: pointer;
        text-overflow: ellipsis;
      }
      .project-share-panel input.project-share-input::placeholder {
        color: rgba(245, 245, 247, 0.45);
      }
    `;
    document.head.append(sheet);
  };

  const shorten = (value, limit = 44) => {
    if (value.length <= limit) return value;
    const head = Math.ceil((limit - 1) / 2);
    const tail = limit - 1 - head;
    return `${value.slice(0, head)}\u2026${value.slice(-tail)}`;
  };

  const choose = (input) => {
    if (picking) return;
    picking = true;
    Promise.resolve()
      .then(() => invoke('nod:folder:pick'))
      .then((picked) => {
        if (typeof picked !== 'string' || !picked) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (!setter) return;
        setter.call(input, picked);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.title = picked;
      })
      .catch(() => {})
      .finally(() => {
        picking = false;
      });
  };

  const dress = (input) => {
    style();
    if (!input.dataset.lumeDressed) {
      input.dataset.lumeDressed = '1';
      input.placeholder = 'No folder chosen yet.';
      input.title = 'Click to choose a folder';
      input.addEventListener('click', () => choose(input));
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') choose(input);
      });
    }
    if (input.value && input.title !== input.value) input.title = input.value;
  };

  const seen = new WeakSet();
  const scan = () => {
    const input = document.querySelector('.project-share-panel input.project-share-input');
    if (!input) return;
    dress(input);
    if (seen.has(input)) return;
    seen.add(input);
    choose(input);
  };
  const start = () => {
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}

/* The approval card's session option.
 *
 * The card is the page's own, and the page is served by the engine: a patch can replace this
 * preload and the engine sources, but not the web bundle. So the extra button is added here, on
 * the card's own action row, and the line that turns the allowance off again is a pill outside
 * the page's markup. A timer checks both, never a MutationObserver: a re-render can drop the
 * button and the next tick puts it back, but nothing can feed itself.
 */
function sessionAllowance() {
  if (remote || typeof document === 'undefined' || typeof fetch !== 'function') return;
  const api = '/api/instinct-link';
  let pill;
  let pillText;
  let busy = false;

  const post = async (path, body) => {
    const answer = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!answer.ok) throw new Error(`Lume answered ${answer.status}.`);
    return answer.json();
  };

  const stylePill = {
    position: 'fixed',
    left: '18px',
    bottom: '18px',
    zIndex: '2147483000',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '8px 12px',
    maxWidth: '440px',
    borderRadius: '12px',
    background: 'rgba(20, 20, 24, 0.94)',
    color: '#f5f5f7',
    font: '12px/1.4 system-ui, -apple-system, Segoe UI, sans-serif',
    border: '1px solid rgba(255, 255, 255, 0.12)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28)',
  };

  const mountPill = () => {
    if (pill) return;
    pill = document.createElement('aside');
    pill.setAttribute('role', 'status');
    pill.setAttribute('aria-label', 'Approvals allowed for this session');
    Object.assign(pill.style, stylePill);
    pillText = document.createElement('span');
    const off = document.createElement('button');
    off.type = 'button';
    off.textContent = 'Turn off';
    Object.assign(off.style, {
      border: 'none',
      background: 'none',
      color: '#9ecbff',
      font: 'inherit',
      fontWeight: '600',
      cursor: 'pointer',
      padding: '0',
      flexShrink: '0',
    });
    off.addEventListener('click', () => {
      if (busy) return;
      busy = true;
      post(`${api}/allowance`, { allow: false })
        .then(apply)
        .catch(() => {})
        .finally(() => {
          busy = false;
        });
    });
    pill.append(pillText, off);
  };

  const showPill = (allowance) => {
    mountPill();
    const count = allowance.allowed ?? { edit: 0, run: 0 };
    const parts = [];
    if (count.edit) parts.push(`${count.edit} edit${count.edit === 1 ? '' : 's'}`);
    if (count.run) parts.push(`${count.run} command${count.run === 1 ? '' : 's'}`);
    pillText.textContent = `Instinct may edit and run in the shared folder for this session${
      parts.length ? ` (${parts.join(', ')} so far)` : ''
    }.`;
    if (pill.parentNode !== document.body) document.body.append(pill);
  };

  const hidePill = () => {
    if (pill?.parentNode) pill.remove();
  };

  const dressCards = (approvals) => {
    const cards = document.querySelectorAll('.instinct-approval');
    if (!cards.length || cards.length !== approvals.length) return;
    approvals.forEach((item, index) => {
      if (item?.kind !== 'edit' && item?.kind !== 'run') return;
      const row = cards[index].querySelector('.instinct-approval-actions');
      if (!row || row.querySelector('[data-lume-session]')) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.lumeSession = '1';
      /* The page's own outline button, so it follows the theme and sits level with Approve. */
      button.className = 'button button-outline button-sm';
      button.textContent = 'Allow for this session';
      button.addEventListener('click', () => {
        if (busy) return;
        busy = true;
        button.disabled = true;
        button.textContent = 'Allowing';
        post(`${api}/approvals/${item.code}`, { decision: 'approve', scope: 'session' })
          .then(apply)
          .catch(() => {
            button.disabled = false;
            button.textContent = 'Allow for this session';
          })
          .finally(() => {
            busy = false;
          });
      });
      row.append(button);
    });
  };

  const apply = (state) => {
    if (!state || typeof state !== 'object') return;
    const allowance = state.allowance;
    if (allowance && (allowance.edit || allowance.run)) showPill(allowance);
    else hidePill();
    if (Array.isArray(state.approvals)) dressCards(state.approvals);
  };

  const poll = () => {
    if (document.visibilityState !== 'visible') return;
    fetch(api, { headers: { accept: 'application/json' } })
      .then((answer) => (answer.ok ? answer.json() : undefined))
      .then((state) => {
        if (state?.mode === 'instinct') apply(state);
        else hidePill();
      })
      .catch(() => {});
  };

  poll();
  setInterval(poll, 1200);
}

sessionAllowance();

patchPanel();
shareFolderPicker();
