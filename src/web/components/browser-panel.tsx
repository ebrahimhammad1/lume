import { useEffect, useState } from 'react';
import { Monitor, X } from './icons';
import { BrowserHandoff } from './browser-handoff';
import { BrowserScreen } from './browser-screen';
import { ChromeWindow, OpenBrowser } from './chrome-window';
import { Button, Loading, Notice } from './ui';
import { useBrowserState } from '../hooks/use-browser-state';
import { useBrowserView } from '../hooks/use-browser-view';
import { navigate } from '../lib/navigation';
import { viewerFrameUrl } from '../lib/viewer-url';
import { manualBrowser } from '../../shared/browser-handoff';

/* The Browser button in the chat toolbar, and the panel it opens: a fixed column beside the
   conversation, so the chat keeps scrolling behind it and the browser is watched while typing.
   The panel shows the same live view the Browser page shows; the button in its header opens
   the full page. */
export function BrowserButton({ open, onToggle }: { open: boolean; onToggle(): void }) {
  return (
    <Button
      variant={open ? 'outline' : 'ghost'}
      size="sm"
      aria-pressed={open}
      aria-label={open ? 'Hide the browser panel' : 'Show the browser panel'}
      title={open ? 'Hide the browser panel' : 'Show the browser panel'}
      onClick={onToggle}
    >
      <Monitor size={16} />
      Browser
    </Button>
  );
}

export function BrowserPanel({ open, onClose }: { open: boolean; onClose(): void }) {
  const { data, error, browserStopped } = useBrowserState();
  /* Lume's own browser is streamed by the KasmVNC viewer that runs beside Chromium in the
     browser container. A build without it falls back to the screencast below. */
  const viewer = useBrowserView();
  const browserId = data?.currentBrowser?.browserId;
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open, onClose]);
  if (!mounted) return null;
  return (
    <aside
      className={`browser-panel${open ? ' is-open' : ''}`}
      aria-label="Browser"
      aria-hidden={!open}
    >
      <header className="browser-panel-header">
        <Monitor size={16} />
        <span className="browser-panel-title">Browser</span>
        {data &&
          (browserId ? <ChromeWindow /> : <OpenBrowser onOpened={viewer.refresh} />)}
        <Button variant="ghost" size="sm" onClick={() => navigate('/browser')}>
          Open full page
        </Button>
        <Button variant="ghost" size="icon" aria-label="Close the browser panel" onClick={onClose}>
          <X size={16} />
        </Button>
      </header>
      <div className="browser-panel-body">
        {error && <Notice>{error}</Notice>}
        {viewer.error && <Notice>{viewer.error}</Notice>}
        {viewer.url ? (
          <iframe
            className="browser-viewer"
            src={viewerFrameUrl(viewer.url)}
            title="Lume's browser"
            allow="clipboard-read; clipboard-write"
          />
        ) : (
          <>
            {!data && !error && <Loading label="Opening the browser view…" />}
            {data &&
              (browserId ? (
                <BrowserHandoff key={browserId} turnId={manualBrowser} />
              ) : (
                <BrowserScreen data={data} onStopped={browserStopped} />
              ))}
          </>
        )}
      </div>
    </aside>
  );
}
