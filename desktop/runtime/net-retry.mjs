// One lost connection should not fail an update.
//
// Node's fetch gives each connection attempt about ten seconds and never retries, so a
// single dropped SYN reached the user as "fetch failed UND_ERR_CONNECT_TIMEOUT" and the
// whole update stopped. These helpers retry the connection phase only: they act when the
// request failed before any response existed, and ask the same address again after a short
// pause. A response that arrives and then stalls is left to the download's own resume.

const retryableCodes = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ERR_SOCKET_CLOSED',
]);

function retryableNetworkError(error) {
  for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
    if (retryableCodes.has(current?.code)) return true;
    // A cancellation is not a lost connection, and the caller asked for it.
    if (current?.name === 'AbortError' || current?.name === 'TimeoutError') return false;
  }
  return false;
}

function unreachableError(what) {
  return new Error(`Lume could not reach ${what}. Check your connection, then try again.`);
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('The Lume update was cancelled.'));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

export async function fetchWithRetry(
  request,
  url,
  options = {},
  { attempts = 4, delays = [1_000, 2_000, 4_000], signal, what = 'the update server' } = {},
) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    signal?.throwIfAborted();
    try {
      return await request(url, options);
    } catch (error) {
      if (!retryableNetworkError(error)) throw error;
      last = error;
      if (attempt === attempts - 1) break;
      await pause(delays[Math.min(attempt, delays.length - 1)], signal);
    }
  }
  throw Object.assign(unreachableError(what), { cause: last });
}
