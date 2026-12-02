// Build side of the partial updater. It walks the packaged app, writes every file once into
// one blob (each file deflated on its own, so a client can fetch just the files that changed
// with HTTP Range requests) and writes an index that names each file's hash and byte range.
import { createHash } from 'node:crypto';
import { open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { deflateRaw } from 'node:zlib';

const deflate = promisify(deflateRaw);

export const patchBlobName = 'lume-App.bin';
export const patchIndexName = 'lume-App-files.json';
// The copy of the index that the installer carries, so an installed app knows which files it has.
export const installedIndexPath = 'resources/lume-files.json';

async function* walk(root, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(root, path);
    else if (entry.isFile()) yield relative(root, path).split(sep).join('/');
  }
}

export async function writePatchAssets(application, output, { version }) {
  const blob = await open(join(output, patchBlobName), 'w');
  const files = [];
  let offset = 0;
  try {
    for await (const path of walk(application)) {
      if (path === installedIndexPath) continue;
      const data = await readFile(join(application, ...path.split('/')));
      const packed = await deflate(data, { level: 6 });
      await blob.write(packed, 0, packed.length, offset);
      files.push({
        path,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
        offset,
        length: packed.length,
      });
      offset += packed.length;
    }
  } finally {
    await blob.close();
  }
  const index = { format: 1, version, files };
  const text = JSON.stringify(index) + '\n';
  await writeFile(join(output, patchIndexName), text);
  await writeFile(join(application, ...installedIndexPath.split('/')), text);
  return {
    files: files.length,
    blobBytes: (await stat(join(output, patchBlobName))).size,
    indexBytes: Buffer.byteLength(text),
  };
}
