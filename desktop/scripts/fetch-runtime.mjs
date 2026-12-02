// Replaces the freshly built Windows runtime with the one hosted at the address the
// installer downloads from, so the installer, the file beside it and that address all
// carry the same bytes and checksum.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';
import { x as extract } from 'tar';

export function guestEntry({ bytes, sha256, expandedBytes }) {
  return { file: 'guest.tar.gz', bytes, sha256, expandedBytes };
}

export function withGuest(manifest, entry) {
  return { ...manifest, guest: entry };
}

const guestManifestPath = 'opt/nod-assets/manifest.json';

// The computer images travel inside the runtime archive, and the app runs them by the
// id the baked manifest names. A manifest built here would name this build's images,
// which are not the ones in the archive the installer downloads, so take the list from
// the archive itself.
async function archiveImages(archive) {
  const directory = await mkdtemp(join(tmpdir(), 'lume-runtime-manifest-'));
  try {
    await extract({ file: archive, cwd: directory, filter: (path) => path === guestManifestPath });
    const document = JSON.parse(
      await readFile(join(directory, guestManifestPath), 'utf8').catch(() => {
        throw new Error(`The runtime archive does not carry ${guestManifestPath}.`);
      }),
    );
    if (!Array.isArray(document.images) || document.images.length !== 3)
      throw new Error(`The runtime archive does not describe its computer images.`);
    return document.images;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
    const images = await archiveImages(partial);
    await rename(partial, target);
    const entry = guestEntry({ bytes, sha256, expandedBytes });
    const manifestPath = join(assets, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(
      manifestPath,
      JSON.stringify(withGuest({ ...manifest, images }, entry), null, 2) + '\n',
    );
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
    console.log(
      `computer images come from the archive: ${images
        .map((image) => `${image.name} ${image.id}`)
        .join(', ')}`,
    );
  } finally {
    await rm(partial, { force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
