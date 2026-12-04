import { useState } from 'react';
import { Monitor } from '../components/icons';
import { BrowserHandoff } from '../components/browser-handoff';
import { InstinctBrowserBanner } from '../components/instinct-link';
import { BrowserScreen } from '../components/browser-screen';
import { BrowserSwitch } from '../components/browser-switch';
import { Button, Loading, Notice } from '../components/ui';
import { useBrowserState } from '../hooks/use-browser-state';
import { useBrowserView } from '../hooks/use-browser-view';
import { navigate } from '../lib/navigation';
import { viewerFrameUrl } from '../lib/viewer-url';
import { manualBrowser } from '../../shared/browser-handoff';

export function BrowserWindow() {
  const { data, error, browserStopped } = useBrowserState();
  const viewer = useBrowserView();
  // Live control is the default; the screenshot view stays as the fallback when the live
  // view cannot connect, and when no browser has been used yet there is nothing to control.
  const [screenshot, setScreenshot] = useState(false);
  const browserId = data?.currentBrowser?.browserId;
  const live = Boolean(browserId) && !screenshot;
  return (
    <main className="browser-window">
      <header className="browser-window-heading">
        <div>
          <Monitor size={24} />
          <h1>Workspace browser</h1>
        </div>
        <BrowserSwitch onChange={viewer.refresh} />
        {browserId && (
          <Button variant="outline" size="sm" onClick={() => setScreenshot((value) => !value)}>
            {screenshot ? 'Control the browser' : 'Show a screenshot instead'}
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={() => navigate('/')}>
          Back to chat
        </Button>
      </header>
      <InstinctBrowserBanner />
      {error && <Notice>{error}</Notice>}
      {viewer.error && <Notice>{viewer.error}</Notice>}
      {!data && !error && <Loading label="Opening the browser view…" />}
      {viewer.url ? (
        <iframe
          className="browser-viewer browser-viewer-page"
          src={viewerFrameUrl(viewer.url)}
          title="Lume's browser"
          allow="clipboard-read; clipboard-write"
        />
      ) : live ? (
        <BrowserHandoff key={browserId} turnId={manualBrowser} />
      ) : (
        <BrowserScreen data={data} onStopped={browserStopped} />
      )}
    </main>
  );
}
