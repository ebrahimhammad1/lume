import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveBrowserView } from '../src/server/browser-backend.ts';

const answers = { ok: true as const };
const down = { ok: false as const, detail: 'fetch failed' };
const containerViewer = 'http://127.0.0.1:56242';

/* The panel used to ask the browser container's viewer for every backend, so a browser that was
   never in the container reported a port that was never meant to answer, and the owner saw an
   error line over screenshots that were working. */
test('the container viewer is asked only for the browser that runs inside Lume', async () => {
  const asked: string[] = [];
  const probe = async (url: string) => {
    asked.push(url);
    return answers;
  };

  assert.deepEqual(
    await resolveBrowserView({
      backend: 'chrome',
      viewerUrl: containerViewer,
      kasmViewer: null,
      probe,
    }),
    { url: null, backend: 'chrome' },
  );
  assert.deepEqual(asked, []);

  assert.deepEqual(
    await resolveBrowserView({
      backend: 'kasm',
      viewerUrl: containerViewer,
      kasmViewer: null,
      probe,
    }),
    { url: null, backend: 'kasm' },
  );
  assert.deepEqual(asked, []);

  assert.deepEqual(
    await resolveBrowserView({
      backend: 'lume',
      viewerUrl: containerViewer,
      kasmViewer: null,
      probe,
    }),
    { url: containerViewer, backend: 'lume' },
  );
  assert.deepEqual(asked, [containerViewer]);
});

test('a container viewer that is down is reported, a Kasm viewer that is down is not', async () => {
  const container = await resolveBrowserView({
    backend: 'lume',
    viewerUrl: containerViewer,
    kasmViewer: null,
    probe: async () => down,
  });
  assert.equal(container.url, null);
  assert.match(container.error ?? '', /not answering at http:\/\/127\.0\.0\.1:56242/);

  assert.deepEqual(
    await resolveBrowserView({
      backend: 'kasm',
      viewerUrl: containerViewer,
      kasmViewer: 'http://127.0.0.1:6901',
      probe: async () => down,
    }),
    { url: null, backend: 'kasm' },
  );

  assert.deepEqual(
    await resolveBrowserView({
      backend: 'kasm',
      viewerUrl: containerViewer,
      kasmViewer: 'http://127.0.0.1:6901',
      probe: async () => answers,
    }),
    { url: 'http://127.0.0.1:6901', backend: 'kasm' },
  );
});
