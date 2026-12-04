import { useEffect, useState } from 'react';
import { Button } from './ui';
import { api, errorMessage, post } from '../lib/api';

type Backend = 'lume' | 'kasm';

/* The switch between Lume's own browser and the separate Kasm browser that already runs on
   this computer. The choice is stored by the app and applies when the next browser session
   starts, so it never pulls a session out from under someone who is using it. */
export function BrowserSwitch({ onChange }: { onChange?: (backend: Backend) => void }) {
  const [backend, setBackend] = useState<Backend>('lume');
  const [kasmAvailable, setKasmAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api<{ backend: Backend; available: { lume: boolean; kasm: boolean } }>(
      '/api/browser/backend',
      { signal: controller.signal },
    )
      .then((answer) => {
        if (controller.signal.aborted) return;
        setBackend(answer.backend);
        setKasmAvailable(answer.available.kasm);
      })
      .catch(() => {})
    return () => controller.abort();
  }, []);
  const choose = (next: Backend) => {
    if (next === backend || busy) return;
    setBusy(true);
    setError('');
    void post<{ backend: Backend }>('/api/browser/backend', { backend: next })
      .then((answer) => {
        setBackend(answer.backend);
        onChange?.(answer.backend);
      })
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="browser-switch" role="group" aria-label="Which browser">
      <Button
        variant={backend === 'lume' ? 'outline' : 'ghost'}
        size="sm"
        aria-pressed={backend === 'lume'}
        disabled={busy}
        onClick={() => choose('lume')}
      >
        Lume
      </Button>
      <Button
        variant={backend === 'kasm' ? 'outline' : 'ghost'}
        size="sm"
        aria-pressed={backend === 'kasm'}
        disabled={busy || !kasmAvailable}
        title={kasmAvailable ? undefined : 'Start the Kasm browser on this computer first'}
        onClick={() => choose('kasm')}
      >
        Kasm
      </Button>
      {error && <span className="browser-switch-note">{error}</span>}
    </div>
  );
}
