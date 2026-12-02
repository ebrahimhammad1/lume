import { Monitor } from '../components/icons';
import { BrowserScreen } from '../components/browser-screen';
import { Button, Loading, Notice } from '../components/ui';
import { navigate } from '../lib/navigation';
import { useBrowserState } from '../hooks/use-browser-state';

export function BrowserWindow() {
  const { data, error, browserStopped } = useBrowserState();
  return (
    <main className="browser-window">
      <header className="browser-window-heading">
        <div>
          <Monitor size={24} />
          <h1>Workspace browser</h1>
        </div>
        <Button variant="outline" size="sm" onClick={() => navigate('/')}>
          Back to chat
        </Button>
      </header>
      {error && <Notice>{error}</Notice>}
      {!data && !error && <Loading label="Opening the browser view…" />}
      <BrowserScreen data={data} onStopped={browserStopped} />
    </main>
  );
}
