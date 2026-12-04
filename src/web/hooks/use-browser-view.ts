import { useEffect, useState } from 'react';
import { api } from '../lib/api';

/* The address of the KasmVNC viewer that streams Lume's own browser, when this build has one.
   Null means the page keeps using the screencast. */
export function useBrowserView(): { url: string | null; checked: boolean } {
  const [url, setUrl] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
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
  }, []);
  return { url, checked };
}
