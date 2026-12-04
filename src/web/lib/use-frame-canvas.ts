import { useMemo, useRef } from 'react';

/* One decode at a time, newest frame wins. A frame that arrives while another is being
   decoded replaces the one waiting, so a slow decode costs a frame instead of building a
   queue, and the picture on screen is always the freshest one the browser sent. */
export function useFrameCanvas(
  onDraw?: (size: { width: number; height: number }) => void,
): {
  canvas: React.RefObject<HTMLCanvasElement | null>;
  drew: React.RefObject<number>;
  offer(blob: Blob): void;
  clear(): void;
} {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const pending = useRef<Blob | null>(null);
  const drawing = useRef(false);
  const drew = useRef(0);
  const report = useRef(onDraw);
  report.current = onDraw;
  const api = useRef<{ offer(blob: Blob): void; clear(): void } | null>(null);
  if (!api.current) {
    const draw = async () => {
      if (drawing.current) return;
      const blob = pending.current;
      if (!blob) return;
      pending.current = null;
      drawing.current = true;
      try {
        if (typeof createImageBitmap !== 'function') return;
        const bitmap = await createImageBitmap(blob);
        const target = canvas.current;
        if (target) {
          if (target.width !== bitmap.width || target.height !== bitmap.height) {
            target.width = bitmap.width;
            target.height = bitmap.height;
          }
          target.getContext('2d', { alpha: false })?.drawImage(bitmap, 0, 0);
          drew.current += 1;
          report.current?.({ width: bitmap.width, height: bitmap.height });
        }
        bitmap.close();
      } catch {
        // A frame cut short by the connection is skipped; the next one replaces it.
      } finally {
        drawing.current = false;
        if (pending.current) void draw();
      }
    };
    api.current = {
      offer(blob: Blob) {
        pending.current = blob;
        void draw();
      },
      clear() {
        pending.current = null;
        const target = canvas.current;
        target?.getContext('2d')?.clearRect(0, 0, target.width, target.height);
      },
    };
  }
  return useMemo(
    () => ({ canvas, drew, offer: api.current!.offer, clear: api.current!.clear }),
    [],
  );
}
