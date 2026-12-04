// Lists the project files the browser image is built from, one per line.
//
// Dockerfile.browser copies all of src but bundles only worker.ts and bridge.ts, so only the
// files those two entries import (plus the two shell scripts) reach the image. The cache key
// in ci-image-cache.sh hashes exactly this list, so a change anywhere else in src no longer
// rebuilds the image.
//
// browserInputs() finds the files by reading import lines. esbuild is the build's own source
// of truth, so the two lists are compared and any difference fails the step: an import form the
// reader does not follow (an alias, a path mapping) must never give a stale image.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { browserEntries, browserInputs } from './runtime-inputs.mjs';

const root = resolve(import.meta.dirname, '../..');
const run = promisify(execFile);
const read = await browserInputs(root);

const folder = await mkdtemp(join(tmpdir(), 'browser-inputs-'));
try {
  const metafile = join(folder, 'meta.json');
  await run(
    join(root, 'node_modules/.bin/esbuild'),
    [
      ...browserEntries,
      '--bundle',
      '--platform=node',
      '--format=esm',
      `--outdir=${folder}`,
      '--out-extension:.js=.mjs',
      `--metafile=${metafile}`,
      '--log-level=error',
    ],
    { cwd: root },
  );
  const meta = JSON.parse(await readFile(metafile, 'utf8'));
  const built = [
    ...new Set(
      Object.values(meta.outputs)
        .flatMap((output) => Object.keys(output.inputs))
        .filter((path) => !path.split('/').includes('node_modules'))
        .map((path) => relative(root, resolve(root, path)).split('\\').join('/')),
    ),
  ].sort();
  if (built.join('\n') !== read.sources.join('\n')) {
    const only = (a, b) => a.filter((path) => !b.includes(path));
    console.error(
      [
        'The browser image inputs read from the imports differ from what esbuild bundles.',
        `only esbuild: ${only(built, read.sources).join(', ') || 'none'}`,
        `only the reader: ${only(read.sources, built).join(', ') || 'none'}`,
      ].join('\n'),
    );
    process.exit(1);
  }
  console.log(read.sources.join('\n'));
} finally {
  await rm(folder, { recursive: true, force: true });
}
