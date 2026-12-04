import { createRoot } from 'react-dom/client';
import { BrowserButton, BrowserPanel } from '../../src/web/components/browser-panel';
import { BrowserWindow } from '../../src/web/pages/browser';

/* A stand-in for the app around the panel: the chat column behind it, and enough of the API
   to let the real components run, so the panel can be looked at as it will appear. */
const now = new Date().toISOString();
const frames = (() => {
  const canvas = document.createElement('canvas');
  canvas.width = 1440;
  canvas.height = 900;
  const context = canvas.getContext('2d')!;
  let page = 0;
  return async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const encoder = new TextEncoder();
    void encoder;
    for (let index = 0; index < 400; index += 1) {
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, 1440, 900);
      context.fillStyle = '#e8eaee';
      context.fillRect(0, 0, 1440, 56);
      context.fillStyle = '#1c1e21';
      context.font = '600 22px system-ui';
      context.fillText('Facebook', 24, 36);
      for (let row = 0; row < 6; row += 1) {
        context.fillStyle = '#f5f6f7';
        context.fillRect(40, 90 + row * 130, 1360, 112);
        context.fillStyle = '#4b6cb7';
        context.fillRect(56, 104 + row * 130, 84, 84);
        context.fillStyle = '#1c1e21';
        context.font = '500 18px system-ui';
        context.fillText(`Post ${row + 1} from the feed`, 160, 140 + row * 130);
        context.fillStyle = '#606770';
        context.font = '15px system-ui';
        context.fillText('Scrolling the group feed…', 160, 172 + row * 130);
      }
      context.fillStyle = '#4b6cb7';
      context.fillRect(1280, 780 + (index % 3) * 8, 120, 40);
      page += 1;
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.7));
      if (!blob) break;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, bytes.length);
      controller.enqueue(length);
      controller.enqueue(bytes);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    controller.close();
  };
})();

const params = new URLSearchParams(location.search);
/* Which browser the switch has been set to, as the app would keep it. */
let chosen = params.get('backend') ?? 'lume';
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
  if (url.includes('/api/browser-handoff/stream'))
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => void frames(controller),
      }),
      { headers: { 'content-type': 'application/octet-stream' } },
    );
  if (url.includes('/api/browser/backend')) {
    const posted = init?.body ? (JSON.parse(String(init.body)) as { backend?: string }).backend : undefined;
    if (posted === 'lume' || posted === 'kasm') chosen = posted;
    return json({ backend: chosen, available: { lume: true, kasm: params.get('kasm') !== '0' } });
  }
  if (url.includes('/api/browser/view'))
    return json({
      url: (chosen === 'kasm' ? params.get('viewKasm') : params.get('view')) || params.get('view') || null,
      backend: chosen,
    });
  if (url.includes('/api/browser')) return json({ currentBrowser: { browserId: 'preview', status: 'running', lastActivityAt: now } });
  if (url.includes('/api/trust')) return json({ limit: { reached: false } });
  if (url.includes('/api/apps')) return json([]);
  if (url.includes('/api/browser-handoff')) return json({ ok: true });
  if (url.includes('/api/thread/stop')) return json({ ok: true });
  return json({});
}) as typeof fetch;

function App() {
  if (params.get('page') === 'browser')
    return (
      <BrowserWindow />
    );
  return (
    <div className="chat-page" style={{ minHeight: '100dvh' }}>
      <div className="conversation-scroll" style={{ padding: '24px' }}>
        <div style={{ maxWidth: 720, margin: '0 auto', display: 'grid', gap: 16 }}>
          {[
            'open facebook and go to the group feed',
            'scroll down and open the newest post',
            'read the comments on that post',
          ].map((line, index) => (
            <div key={line} className={index % 2 ? 'message-row' : 'message-row message-user'}>
              <div className="message-bubble" style={{ padding: '10px 14px', borderRadius: 12, background: index % 2 ? '#f2f3f5' : '#e7f0ff' }}>
                {line}
              </div>
            </div>
          ))}
        </div>
      </div>
      <BrowserPanel open onClose={() => {}} />
      <div style={{ position: 'fixed', left: 16, bottom: 16 }}>
        <BrowserButton open onToggle={() => {}} />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
