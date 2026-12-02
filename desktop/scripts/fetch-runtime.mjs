// Replaces the freshly built Windows runtime with the one hosted at the address the
// installer downloads from, so the installer, the file beside it and that address all
// carry the same bytes and checksum.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

export function guestEntry({ bytes, sha256, expandedBytes }) {
  return { file: 'guest.tar.gz', bytes, sha256, expandedBytes };
}

export function withGuest(manifest, entry) {
  return { ...manifest, guest: entry };
}

async function download(url, destination) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body)
    throw new Error(`The runtime address answered ${response.status}.`);
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(
    Readable.fromWeb(response.body),
    new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        bytes += chunk.length;
        done(null, chunk);
      },
    }),
    createWriteStream(destination),
  );
  return { bytes, sha256: hash.digest('hex') };
}

async function expandedSize(file) {
  let total = 0;
  await pipeline(
    createReadStream(file),
    createGunzip(),
    new Writable({
      write(chunk, _encoding, done) {
        total += chunk.length;
        done();
      },
    }),
  );
  return total;
}

async function main() {
  const assets = process.env.NOD_RUNTIME_ASSETS;
  const url = process.env.NOD_RUNTIME_DOWNLOAD_URL;
  if (!assets) throw new Error('NOD_RUNTIME_ASSETS is not set.');
  if (!url) throw new Error('NOD_RUNTIME_DOWNLOAD_URL is not set.');
  const target = join(assets, 'guest.tar.gz');
  const partial = `${target}.part`;
  await rm(partial, { force: true });
  try {
    const { bytes, sha256 } = await download(url, partial);
    const expandedBytes = await expandedSize(partial);
    await rename(partial, target);
    const entry = guestEntry({ bytes, sha256, expandedBytes });
    const manifestPath = join(assets, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(manifestPath, JSON.stringify(withGuest(manifest, entry), null, 2) + '\n');
    for (const name of await readdir(assets)) {
      if (!/^runtime-win32-x64-.*\.json$/.test(name)) continue;
      const path = join(assets, name);
      const document = JSON.parse(await readFile(path, 'utf8'));
      await writeFile(path, JSON.stringify(withGuest(document, entry), null, 2) + '\n');
    }
    console.log(`The runtime comes from ${url}`);
    console.log(
      `guest.tar.gz: ${bytes} bytes, sha256 ${sha256}, expands to ${expandedBytes} bytes`,
    );
  } finally {
    await rm(partial, { force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
