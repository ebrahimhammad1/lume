import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';

/* The address of the KasmVNC viewer that streams the browser the switch has chosen, when this
   build has one. Null means the page keeps using the screencast. Asked again when the switch
   moves, so the frame follows the choice instead of keeping the browser that was showing. */
export function useBrowserView(): { url: string | null; checked: boolean; refresh(): void } {
  const [url, setUrl] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ url: string | null }>('/api/browser/view', { signal: controller.signal })
      .then((answer) => {
        if (!controller.signal.aborted) setUrl(answer.url);
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setChecked(true);
      });
    return () => controller.abort();
  }, [version]);
  return { url, checked, refresh };
}
