import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { browserFrames } from '../../src/web/lib/browser-frames';
import { useFrameCanvas } from '../../src/web/lib/use-frame-canvas';

type Result = {
  mode: 'old' | 'new';
  received: number;
  drawn: number;
  spanMs: number;
  fps: number;
  medianGapMs: number;
  worstGapMs: number;
};

const report = (result: Result) =>
  fetch('/result', { method: 'POST', body: JSON.stringify(result) });

/* The strategy the app used before: one object URL and one <img> load per frame, and a frame
   dropped whenever it arrived less than 66 ms after the previous one. */
function oldStrategy(seconds: number, done: (result: Result) => void) {
  let received = 0;
  let drawn = 0;
  let last = 0;
  const times: number[] = [];
  const controller = new AbortController();
  void fetch('/frames', { signal: controller.signal }).then(async (response) => {
    const img = document.createElement('img');
    document.body.append(img);
    await browserFrames(response.body!, (bytes) => {
      received += 1;
      const now = performance.now();
      if (now - last < 66) return;
      last = now;
      return new Promise<void>((resolve) => {
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
        img.onload = () => {
          drawn += 1;
          times.push(now);
          URL.revokeObjectURL(url);
          resolve();
        };
        img.onerror = () => resolve();
        img.src = url;
      });
    });
  });
  window.setTimeout(() => {
    controller.abort();
    const gaps = times.slice(1).map((time, index) => time - times[index]).sort((a, b) => a - b);
    done({
      mode: 'old',
      received,
      drawn,
      spanMs: Math.round((times.at(-1) ?? 0) - (times[0] ?? 0)),
      fps: Number(((drawn - 1) / (((times.at(-1) ?? 0) - (times[0] ?? 1)) / 1000)).toFixed(1)),
      medianGapMs: Math.round(gaps[Math.floor(gaps.length / 2)] ?? 0),
      worstGapMs: Math.round(gaps.at(-1) ?? 0),
    });
  }, seconds * 1000);
}

function CanvasView({
  seconds,
  onDone,
}: {
  seconds: number;
  onDone: (result: Result) => void;
}) {
  const received = useRef(0);
  const times = useRef<number[]>([]);
  const done = useRef(onDone);
  done.current = onDone;
  const frames = useFrameCanvas(() => {
    times.current.push(performance.now());
  });
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/frames', { signal: controller.signal }).then(async (response) => {
      await browserFrames(response.body!, (bytes) => {
        received.current += 1;
        frames.offer(new Blob([bytes], { type: 'image/jpeg' }));
      });
    });
    const timer = window.setTimeout(() => {
      controller.abort();
      const drawn = times.current;
      const gaps = drawn.slice(1).map((time, index) => time - drawn[index]).sort((a, b) => a - b);
      done.current({
        mode: 'new',
        received: received.current,
        drawn: drawn.length,
        spanMs: Math.round((drawn.at(-1) ?? 0) - (drawn[0] ?? 0)),
        fps: Number(
          ((drawn.length - 1) / (((drawn.at(-1) ?? 0) - (drawn[0] ?? 1)) / 1000)).toFixed(1),
        ),
        medianGapMs: Math.round(gaps[Math.floor(gaps.length / 2)] ?? 0),
        worstGapMs: Math.round(gaps.at(-1) ?? 0),
      });
    }, seconds * 1000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [seconds, frames]);
  return <canvas ref={frames.canvas} />;
}

function App() {
  const [phase, setPhase] = useState<'old' | 'new' | 'done'>('old');
  useEffect(() => {
    if (phase !== 'old') return;
    oldStrategy(5, (result) => {
      void report(result);
      setPhase('new');
    });
  }, [phase]);
  if (phase === 'new')
    return (
      <CanvasView
        seconds={5}
        onDone={(result) => {
          void report(result);
          setPhase('done');
        }}
      />
    );
  return <p>{phase}</p>;
}

createRoot(document.getElementById('root')!).render(<App />);
