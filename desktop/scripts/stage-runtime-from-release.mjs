// Stages the Windows runtime already published on the release as this build's runtime
// assets, for a dispatch that reuses it instead of preparing the images again. The
// archive is the file the installer downloads, so what the build packages and what the
// release serves are the same bytes.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { x as extract } from 'tar';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const assets = resolve(
  process.env.NOD_RUNTIME_ASSETS || join(root, '.local/windows-runtime-assets'),
);
const archive = resolve(process.argv[2] || join(assets, 'lume-Runtime-win32-x64.tar.gz'));
const guestManifestPath = 'opt/nod-assets/manifest.json';

async function digest(file) {
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(
    createReadStream(file),
    new Writable({
      write(chunk, _encoding, done) {
        hash.update(chunk);
        bytes += chunk.length;
        done();
      },
    }),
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

// The computer images travel inside the archive, and the app runs them by the id the
// baked manifest names, so take the list from the archive itself.
async function archiveImages(file) {
  const directory = await mkdtemp(join(tmpdir(), 'lume-runtime-stage-'));
  try {
    await extract({ file, cwd: directory, filter: (path) => path === guestManifestPath });
    const document = JSON.parse(
      await readFile(join(directory, guestManifestPath), 'utf8').catch(() => {
        throw new Error(`The runtime archive does not carry ${guestManifestPath}.`);
      }),
    );
    if (!Array.isArray(document.images) || document.images.length !== 3)
      throw new Error('The runtime archive does not describe its computer images.');
    return document.images;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await mkdir(assets, { recursive: true });
const { bytes, sha256 } = await digest(archive);
const expandedBytes = await expandedSize(archive);
const images = await archiveImages(archive);
const target = join(assets, 'guest.tar.gz');
if (resolve(target) !== archive) await copyFile(archive, target);
await writeFile(
  join(assets, 'manifest.json'),
  JSON.stringify(
    { version: 1, platform: 'win32-x64', images, guest: { file: 'guest.tar.gz', bytes, sha256, expandedBytes } },
    null,
    2,
  ) + '\n',
);
console.log(`The runtime comes from ${archive}`);
console.log(`guest.tar.gz: ${bytes} bytes, sha256 ${sha256}, expands to ${expandedBytes} bytes`);
console.log(`computer images come from the archive: ${images.map((image) => `${image.name} ${image.id}`).join(', ')}`);
