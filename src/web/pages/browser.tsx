import { useState } from 'react';
import { Monitor } from '../components/icons';
import { BrowserHandoff } from '../components/browser-handoff';
import { InstinctBrowserBanner } from '../components/instinct-link';
import { BrowserScreen } from '../components/browser-screen';
import { Button, Loading, Notice } from '../components/ui';
import { useBrowserState } from '../hooks/use-browser-state';
import { navigate } from '../lib/navigation';
import { manualBrowser } from '../../shared/browser-handoff';

export function BrowserWindow() {
  const { data, error, browserStopped } = useBrowserState();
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
      {!data && !error && <Loading label="Opening the browser view…" />}
      {live ? (
        <BrowserHandoff key={browserId} turnId={manualBrowser} />
      ) : (
        <BrowserScreen data={data} onStopped={browserStopped} />
      )}
    </main>
  );
}
