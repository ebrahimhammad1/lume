import { useEffect, useRef, useState } from 'react';
import { Maximize2, Monitor } from './icons';
import { Button, Dialog, DialogContent, DialogTitle, Notice } from './ui';
import { post, errorMessage, apiResponse, apiStream } from '../lib/api';
import { browserFrames } from '../lib/browser-frames';
import { useFrameCanvas } from '../lib/use-frame-canvas';
import { formatTime } from '../lib/date-format';
import type { CurrentBrowser } from '../../shared/contracts';
import { browserErrorMessage } from '../../shared/browser-errors';

export function BrowserScreen({
  data,
  onStopped,
}: {
  data: { currentBrowser?: CurrentBrowser | null } | null;
  onStopped(browserId: string): void;
}) {
  const browserId = data?.currentBrowser?.browserId;
  const activity = useRef(data?.currentBrowser?.lastActivityAt);
  activity.current = data?.currentBrowser?.lastActivityAt;
  const [error, setError] = useState('');
  const [stoppingBrowser, setStoppingBrowser] = useState<string>();
  const frames = useFrameCanvas();
  const [hasFrame, setHasFrame] = useState(false);
  const [screenThread, setScreenThread] = useState<string>();
  const [screenState, setScreenState] = useState('Waiting for a browser session.');
  const [updated, setUpdated] = useState<Date | null>(null);
  const shownAt = useRef(0);
  const [enlarged, setEnlarged] = useState(false);
  const [still, setStill] = useState('');
  const [captureAttempt, setCaptureAttempt] = useState(0);
  const [capturePaused, setCapturePaused] = useState(false);
  const live = screenThread === browserId && hasFrame;

  /* The caption and the enlarge button only need to know that a picture is there, so React
     hears about a frame at most twice a second instead of on every frame. */
  const shown = (id: string) => {
    const now = Date.now();
    if (screenThread !== id) setScreenThread(id);
    if (!hasFrame) setHasFrame(true);
    if (now - shownAt.current > 500) {
      shownAt.current = now;
      setUpdated(new Date(now));
    }
  };

  useEffect(() => {
    if (!live) setEnlarged(false);
  }, [live]);

  useEffect(() => {
    let stopped = false,
      timer: ReturnType<typeof setTimeout>;
    let blockedActivity: string | null = null;
    const controller = new AbortController();
    setHasFrame(false);
    setUpdated(null);
    setCapturePaused(false);
    frames.clear();
    setScreenState(
      browserId ? 'Opening the browser view…' : 'The browser appears when Lume uses it.',
    );
    async function frame() {
      if (
        !browserId ||
        document.hidden ||
        (blockedActivity !== null && blockedActivity === (activity.current ?? ''))
      ) {
        if (!stopped) timer = setTimeout(() => void frame(), 1000);
        return;
      }
      blockedActivity = null;
      setCapturePaused(false);
      const requestedActivity = activity.current ?? '';
      try {
        const response = await apiResponse('/api/browser/screen', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (stopped) return;
        if (!response.ok) {
          setHasFrame(false);
          setUpdated(null);
          frames.clear();
          const payload = response.status === 409 ? await response.json().catch(() => null) : null;
          if (stopped) return;
          const message = browserErrorMessage(payload?.code);
          if (message || response.status === 423) {
            blockedActivity = requestedActivity;
            setCapturePaused(Boolean(message));
          }
          setScreenState(
            message
              ? message
              : response.status === 423
                ? ''
                : response.status === 404
                  ? 'No browser view is available yet.'
                  : 'The browser view is temporarily unavailable.',
          );
        } else {
          const bytes = await response.blob();
          if (stopped) return;
          frames.offer(bytes);
          shown(browserId);
          setScreenState('');
        }
      } catch {
        if (!stopped) {
          setHasFrame(false);
          setUpdated(null);
          frames.clear();
          setScreenState('Reconnecting to the browser…');
        }
      } finally {
        if (!stopped) timer = setTimeout(() => void frame(), 1000);
      }
    }
    /* The live view is the browser's screencast, one connection for every frame. If it will not
       start or it ends, the page falls back to asking for a screenshot every second. */
    async function stream() {
      if (!browserId || document.hidden) return;
      await apiStream(
        '/api/browser/stream',
        { cache: 'no-store', credentials: 'same-origin', signal: controller.signal },
        (body) =>
          browserFrames(body, (bytes) => {
            if (stopped) throw new DOMException('stopped', 'AbortError');
            frames.offer(new Blob([bytes], { type: 'image/jpeg' }));
            shown(browserId);
            setScreenState('');
          }),
      );
    }
    void stream()
      .catch(() => {})
      .then(() => {
        if (!stopped) void frame();
      });
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
      frames.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserId, captureAttempt]);

  useEffect(() => () => void (still && URL.revokeObjectURL(still)), [still]);

  return (
    <>
      {error && <Notice>{error}</Notice>}
      <section className="live-screen">
        <div className="browser-control">
          <div className="browser-control-heading" role="group" aria-label="Browser view">
            {live && (
              <Button
                variant="ghost"
                size="icon"
                aria-label="Enlarge browser screen"
                title="Enlarge browser screen"
                onClick={() => {
                  const target = frames.canvas.current;
                  if (!target) return;
                  target.toBlob((blob) => {
                    if (blob) setStill(URL.createObjectURL(blob));
                  }, 'image/png');
                  setEnlarged(true);
                }}
              >
                <Maximize2 size={16} />
              </Button>
            )}
            {capturePaused && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCaptureAttempt((value) => value + 1)}
              >
                Retry view
              </Button>
            )}
            {browserId &&
              data?.currentBrowser?.browserId === browserId &&
              data.currentBrowser.status === 'running' && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={stoppingBrowser === browserId}
                  aria-label="Stop Lume"
                  onClick={() => {
                    const id = browserId;
                    setStoppingBrowser(id);
                    void post('/api/thread/stop')
                      .then(() => {
                        setError('');
                        onStopped(id);
                      })
                      .catch((cause) => setError(errorMessage(cause)))
                      .finally(() => setStoppingBrowser(undefined));
                  }}
                >
                  Stop
                </Button>
              )}
          </div>
          {live ? (
            <button
              className="screen-preview"
              aria-label="Enlarge browser screen"
              onClick={() => {
                const target = frames.canvas.current;
                if (!target) return;
                target.toBlob((blob) => {
                  if (blob) setStill(URL.createObjectURL(blob));
                }, 'image/png');
                setEnlarged(true);
              }}
            >
              <canvas ref={frames.canvas} className="screen-canvas" aria-label="Browser screen" />
            </button>
          ) : (
            <div className="screen-empty">
              <Monitor size={24} />
              <p>{screenState}</p>
            </div>
          )}
        </div>
        {updated && (
          <div className="screen-caption">
            Updated {formatTime(updated, undefined, { seconds: true })}
          </div>
        )}
      </section>

      <Dialog open={enlarged && Boolean(still)} onOpenChange={setEnlarged}>
        <DialogContent className="screen-dialog">
          <DialogTitle>Browser screen</DialogTitle>
          {still && <img src={still} alt="Enlarged browser screen" />}
          <p className="field-hint">
            {updated && `Captured ${formatTime(updated, undefined, { seconds: true })}`}
          </p>
        </DialogContent>
      </Dialog>
    </>
  );
}
