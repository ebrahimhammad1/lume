import { useEffect, useState } from 'react';
import { Bot, Folder, Monitor, Sparkles, X } from './icons';
import { usePageData } from '../hooks/use-page-data';
import { api, errorMessage } from '../lib/api';
import { pageDataCache } from '../lib/page-data-cache';
import {
  linkStatusMessage,
  sharedFolderLabel,
  type LinkApproval,
  type LinkMode,
  type LinkState,
} from '../lib/instinct-status';
import { ActionMenu, ActionMenuItem } from './action-menu';
import { Button, Notice } from './ui';

type Mode = LinkMode;
type Approval = LinkApproval;

const path = '/api/instinct-link';
const pollMillis = 2000;

function useLinkState() {
  const page = usePageData<LinkState>(path);
  return { state: page.data, error: page.error, refresh: page.refresh };
}

/**
 * The browser banner: while Instinct is using the browser, this says so and carries the button
 * that ends it. Stopping it does not end the rest of the link; the second button turns it back on.
 */
export function InstinctBrowserBanner() {
  const { state, refresh } = useLinkState();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const browser = state?.browser ?? null;
  if (!state?.available || state.mode !== 'instinct' || !browser) return null;
  if (!browser.active && !browser.stopped) return null;

  async function switchTo(action: 'stop' | 'start') {
    setBusy(action);
    setError('');
    try {
      const next = await api<LinkState>(`${path}/browser/${action}`, { method: 'POST' });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
      void refresh();
    } finally {
      setBusy('');
    }
  }

  return (
    <div
      className="instinct-browser-banner"
      data-stopped={browser.stopped ? 'true' : 'false'}
      role="status"
    >
      <Monitor size={16} aria-hidden="true" />
      <span>
        {browser.stopped
          ? 'Instinct cannot use the browser.'
          : 'Instinct is using the browser. Every action was approved by you.'}
      </span>
      <Button
        type="button"
        size="sm"
        variant={browser.stopped ? 'outline' : 'ghost'}
        disabled={busy !== ''}
        onClick={() => void switchTo(browser.stopped ? 'start' : 'stop')}
      >
        {browser.stopped ? 'Allow again' : 'Stop Instinct'}
      </Button>
      {error && <small className="instinct-browser-error">{error}</small>}
    </div>
  );
}

/**
 * Shows a dead link instead of a chat that silently never answers: either Lume's own
 * backend cannot be reached, or the Instinct bridge behind it is down.
 */
export function InstinctLinkStatus() {
  const { state, error } = useLinkState();
  const message = linkStatusMessage(state, error);
  if (!message) return null;
  return (
    <p className="instinct-status" data-state="unreachable" role="status">
      {message}
    </p>
  );
}

export function InstinctModePicker() {
  const { state } = useLinkState();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!state?.available) return null;
  const label = state.mode === 'instinct' ? 'Instinct' : 'Lume model';

  async function choose(mode: Mode) {
    if (saving || mode === state?.mode) return;
    setSaving(true);
    setError('');
    try {
      const next = await api<LinkState>(`${path}/mode`, {
        method: 'PUT',
        body: JSON.stringify({ mode }),
      });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ActionMenu
      label={`Answered by: ${label}`}
      side="top"
      disabled={saving}
      trigger={
        <Button
          variant="ghost"
          size="sm"
          className="instinct-mode-toggle"
          data-mode={state.mode}
          disabled={saving}
          title={error || `Answered by ${label}. Choose who answers your messages.`}
          aria-label={`Answered by: ${label}`}
        >
          {state.mode === 'instinct' ? (
            <Sparkles size={16} aria-hidden="true" />
          ) : (
            <Bot size={16} aria-hidden="true" />
          )}
          <span>{label}</span>
        </Button>
      }
    >
      {(close) => (
        <>
          <ActionMenuItem
            checked={state.mode === 'nod'}
            textValue="Lume model"
            onClick={() => {
              close();
              void choose('nod');
            }}
          >
            <span>
              Lume model
              <small>Lume's own model answers and uses Lume's tools</small>
            </span>
          </ActionMenuItem>
          <ActionMenuItem
            checked={state.mode === 'instinct'}
            textValue="Instinct"
            onClick={() => {
              close();
              void choose('instinct');
            }}
          >
            <span>
              Instinct
              <small>Your messages go to Instinct, no model runs in Lume</small>
            </span>
          </ActionMenuItem>
        </>
      )}
    </ActionMenu>
  );
}

/**
 * Project-folder mode: share exactly one folder with Instinct from the composer, see its name
 * next to the send control while it is on, and close it to end access. Nothing is persisted:
 * closing it, switching to Lume's model or restarting Lume all end it.
 */
export function ProjectFolderControl() {
  const { state, refresh } = useLinkState();
  const [open, setOpen] = useState(false);
  const [folderPath, setFolderPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!state?.available || state.mode !== 'instinct') return null;
  const shared = state.shared ?? null;

  async function share() {
    const wanted = (folderPath || state?.suggested || '').trim();
    if (!wanted) {
      setError('Type the folder path to share.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const next = await api<LinkState>(`${path}/folder`, {
        method: 'POST',
        body: JSON.stringify({ path: wanted }),
      });
      pageDataCache.update(path, () => next);
      setOpen(false);
      setFolderPath('');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    setBusy(true);
    setError('');
    try {
      const next = await api<LinkState>(`${path}/folder`, { method: 'DELETE' });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
      void refresh();
    } finally {
      setBusy(false);
    }
  }

  if (shared)
    return (
      <span
        className="project-chip"
        data-on="true"
        title={`Instinct can read, edit and run in ${shared.path}, with your approval, until you close this.`}
      >
        <Folder size={14} aria-hidden="true" />
        <span className="project-chip-name">{sharedFolderLabel(shared)}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="project-chip-close"
          aria-label={`Stop sharing ${shared.name}`}
          disabled={busy}
          onClick={() => void stop()}
        >
          <X size={12} aria-hidden="true" />
        </Button>
      </span>
    );

  return (
    <div className="project-share">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="project-share-button"
        aria-expanded={open}
        title="Share one folder with Instinct for this chat only"
        onClick={() => {
          setOpen((value) => !value);
          setFolderPath(state.suggested ?? '');
        }}
      >
        <Folder size={16} aria-hidden="true" />
        <span>Share folder</span>
      </Button>
      {open && (
        <div
          className="project-share-panel"
          role="dialog"
          aria-label="Share a folder with Instinct"
        >
          <p className="project-share-title">Share one folder with Instinct</p>
          <input
            className="project-share-input"
            value={folderPath}
            aria-label="Folder path"
            placeholder="/home/you/project"
            spellCheck={false}
            onChange={(event) => setFolderPath(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void share();
            }}
          />
          <p className="project-share-note">
            Read, edit and run stay behind your approval buttons. Access ends when you close it,
            when you switch back to the Lume model, or when Lume restarts.
          </p>
          {error && <p className="project-share-error">{error}</p>}
          <div className="instinct-approval-actions">
            <Button type="button" size="sm" disabled={busy} onClick={() => void share()}>
              {busy ? 'Sharing' : 'Share'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function InstinctLinkPanel() {
  const { state, refresh } = useLinkState();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const instinct = Boolean(state?.available && state.mode === 'instinct');

  useEffect(() => {
    if (!instinct) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, pollMillis);
    return () => window.clearInterval(timer);
  }, [instinct, refresh]);

  if (!state?.available || !instinct) return null;

  async function resend(id: string) {
    setBusy('resend');
    setError('');
    try {
      const next = await api<LinkState>(`${path}/resend`, {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
      void refresh();
    } finally {
      setBusy('');
    }
  }

  async function killSwitch() {
    setBusy('stop');
    setError('');
    try {
      const next = await api<LinkState>(`${path}/stop`, { method: 'POST' });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
      void refresh();
    } finally {
      setBusy('');
    }
  }

  async function decide(code: string, decision: 'approve' | 'deny') {
    setBusy(code);
    setError('');
    try {
      const next = await api<LinkState>(`${path}/approvals/${code}`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
      void refresh();
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="instinct-panel">
      {state.link?.state !== 'unreachable' && (
        <Notice kind="info">
          Instinct is answering this chat. No model runs in Lume.
          {state.project ? ` Project folder: ${state.project}.` : ''}
        </Notice>
      )}
      <div className="instinct-kill-switch">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy === 'stop'}
          title="Close the share, refuse every waiting card and stop the bridge until Lume restarts"
          onClick={() => void killSwitch()}
        >
          {busy === 'stop' ? 'Stopping' : 'Stop Instinct now'}
        </Button>
        <small>Ends the share, the browser control and the bridge until Lume restarts.</small>
      </div>
      {state.resend && (
        <Notice kind="error">
          {state.resend.message}
          <div className="instinct-approval-actions">
            <Button
              size="sm"
              disabled={busy === 'resend'}
              onClick={() => void resend(state.resend!.id)}
            >
              {busy === 'resend' ? 'Resending' : 'Resend'}
            </Button>
            <small className="instinct-resend-note">
              Resend sends the same request id, so nothing is asked twice.
            </small>
          </div>
        </Notice>
      )}
      {error && (
        <Notice kind="error" onDismiss={() => setError('')}>
          {error}
        </Notice>
      )}
      {state.approvals.map((item) => (
        <div className="instinct-approval" key={item.code} role="group" aria-label="Instinct asks">
          <p className="instinct-approval-title">
            {item.kind === 'edit'
              ? 'Instinct wants to edit a file'
              : item.kind === 'run'
                ? 'Instinct wants to run a command'
                : item.kind === 'settings'
                  ? 'Instinct wants to change a setting'
                  : item.kind === 'models'
                    ? 'Instinct wants to change the model'
                    : item.kind === 'browser'
                      ? 'Instinct wants to use the browser'
                      : 'Instinct wants to add a tool'}
          </p>
          <pre className="instinct-approval-body">{item.summary}</pre>
          <div className="instinct-approval-actions">
            <Button disabled={busy === item.code} onClick={() => void decide(item.code, 'approve')}>
              Approve
            </Button>
            <Button
              variant="outline"
              disabled={busy === item.code}
              onClick={() => void decide(item.code, 'deny')}
            >
              Deny
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
