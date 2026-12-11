import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from './ui';
import { api, errorMessage, post } from '../lib/api';

type ChromeWindowState = {
  available: boolean;
  visible?: boolean;
  reason?: string;
  canStart?: boolean;
};

/* How often the panel asks where the window is. The owner can close the Chrome window with its own
   X, and the button has to follow that without the panel being reopened. Each answer costs a
   PowerShell call on Windows, so the panel asks at a walking pace, and not at all while it is
   hidden behind another window. */
const pollMs = 8000;

/* The browser in the panel is the owner's Chrome on a copy of their profile, and it is a browser
   with a window of its own. These two controls only move that window: hiding it leaves the browser
   and its tabs running behind the panel, and showing it puts the same window back in front. */
export function ChromeWindow() {
  const [state, setState] = useState<ChromeWindowState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const busyRef = useRef(false);

  const refresh = useCallback(() => {
    /* A press is in flight: its answer is newer than anything the poll would bring back. Nothing is
       asked while the panel is hidden, since nobody can see the answer. */
    if (busyRef.current || (typeof document !== 'undefined' && document.hidden)) return;
    void api<ChromeWindowState>('/api/browser/window')
      .then((answer) => setState(answer))
      .catch(() => setState({ available: false }));
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, pollMs);
    return () => clearInterval(timer);
  }, [refresh]);

  const move = (action: 'show' | 'hide') => {
    if (busy) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    void post<ChromeWindowState>('/api/browser/window', { action })
      .then((answer) => setState(answer))
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };

  if (!state) return null;
  /* One control, whichever way it points: a window that is on screen can be put away, and a
     browser that is running without one, or not running at all, can be brought forward. */
  const hiding = state.available && state.visible === true;
  const opening = !hiding && (state.available || state.canStart === true);
  const note = error || (!state.available ? (state.reason ?? '') : '');
  return (
    <div className="browser-switch" role="group" aria-label="Chrome window">
      {hiding ? (
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => move('hide')}>
          Back in the panel
        </Button>
      ) : opening ? (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => move('show')}>
          Open a Chrome window
        </Button>
      ) : null}
      {note && <span className="browser-switch-note">{note}</span>}
    </div>
  );
}

/* Opens the browser itself, for a panel that has none yet: the Chrome on the profile copy is
   started if it is not running, and the panel attaches to it. */
export function OpenBrowser({ onOpened }: { onOpened?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="browser-switch" role="group" aria-label="Open the browser">
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => {
          if (busy) return;
          setBusy(true);
          setError('');
          void post<{ browserId: string }>('/api/browser/open', {})
            .then(() => onOpened?.())
            .catch((cause) => setError(errorMessage(cause)))
            .finally(() => setBusy(false));
        }}
      >
        Show the browser here
      </Button>
      {error && <span className="browser-switch-note">{error}</span>}
    </div>
  );
}
