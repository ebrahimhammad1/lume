import { useCallback, useEffect, useState } from 'react';
import { Button } from './ui';
import { api, errorMessage, post } from '../lib/api';

type ChromeWindowState = { available: boolean; visible?: boolean; reason?: string };

/* The browser in the panel is the owner's Chrome on a copy of their profile, and it is a browser
   with a window of its own. These two controls only move that window: hiding it leaves the browser
   and its tabs running behind the panel, and showing it puts the same window back in front. */
export function ChromeWindow() {
  const [state, setState] = useState<ChromeWindowState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    void api<ChromeWindowState>('/api/browser/window')
      .then((answer) => setState(answer))
      .catch(() => setState({ available: false }));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const move = (action: 'show' | 'hide') => {
    if (busy) return;
    setBusy(true);
    setError('');
    void post<ChromeWindowState>('/api/browser/window', { action })
      .then((answer) => setState(answer))
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  if (!state?.available) return null;
  return (
    <div className="browser-switch" role="group" aria-label="Chrome window">
      {state.visible ? (
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => move('hide')}>
          Back in the panel
        </Button>
      ) : (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => move('show')}>
          Open a Chrome window
        </Button>
      )}
      {error && <span className="browser-switch-note">{error}</span>}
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
