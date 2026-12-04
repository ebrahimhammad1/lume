import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';

/* The address of the KasmVNC viewer that streams the browser the switch has chosen, when this
   build has one. Null means the page keeps using the screencast; error says why when the viewer
   was expected and did not answer. Asked again when the switch moves, so the frame follows the
   choice instead of keeping the browser that was showing. */
export function useBrowserView(): {
  url: string | null;
  error: string | null;
  checked: boolean;
  refresh(): void;
} {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ url: string | null; error?: string }>('/api/browser/view', {
      signal: controller.signal,
    })
      .then((answer) => {
        if (controller.signal.aborted) return;
        setUrl(answer.url);
        setError(answer.error ?? null);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setUrl(null);
        setError(
          `The live browser view could not be checked (${failure instanceof Error ? failure.message : 'unknown error'}). Showing screenshots instead.`,
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setChecked(true);
      });
    return () => controller.abort();
  }, [version]);
  /* The viewer starts with the browser, on first use, so a miss is asked again until it answers. */
  useEffect(() => {
    if (!checked || !error) return;
    const timer = window.setTimeout(refresh, 5000);
    return () => window.clearTimeout(timer);
  }, [checked, error, refresh]);
  return { url, error, checked, refresh };
}
