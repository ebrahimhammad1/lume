// Puts the Instinct link's Telegram bridge inside resources/engine so the shipped app
// needs no Python installed: an embeddable CPython, its site-packages with telethon, and
// the nodbridge package from instinct-bridge/. The app points NOD_INSTINCT_LINK_COMMAND at
// the bundled python.exe (desktop/main/main.mjs, instinctBridgeEnvironment).
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { run } from './release-tools.mjs';

const PYTHON_VERSION = '3.11.9';
const PYTHON_ZIP = `python-${PYTHON_VERSION}-embed-amd64.zip`;
const PYTHON_URL = `https://www.python.org/ftp/python/${PYTHON_VERSION}/${PYTHON_ZIP}`;
const PYTHON_SHA256 = '009d6bf7e3b2ddca3d784fa09f90fe54336d5b60f0e0f305c37f400bf83cfd3b';
const PYTHON_PTH = `python${PYTHON_VERSION.split('.').slice(0, 2).join('')}._pth`;
// Pinned wheels, extracted straight into Lib/site-packages: no pip bootstrap, no resolver.
const WHEELS = [
  ['telethon', '1.46.0'],
  ['pyaes', '1.6.1'],
  ['rsa', '4.9.1'],
  ['pyasn1', '0.6.3'],
];

// CPython writes __pycache__ next to every module it imports, and the import check below
// imports telethon and nodbridge. None of it belongs in the payload.
async function dropBytecode(root) {
  let removed = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (entry.name === '__pycache__') {
      await rm(path, { recursive: true, force: true });
      removed += 1;
      continue;
    }
    removed += await dropBytecode(path);
  }
  return removed;
}

async function sha256(file) {
  const hash = createHash('sha256');
  hash.update(await readFile(file));
  return hash.digest('hex');
}

async function fetchTo(url, file) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
}

async function packageFile(name, version, cache) {
  const response = await fetch(`https://pypi.org/pypi/${name}/${version}/json`);
  if (!response.ok) throw new Error(`PyPI has no ${name} ${version} (${response.status}).`);
  const { urls } = await response.json();
  const wheel = urls.find(
    (item) => item.filename.endsWith('.whl') && item.filename.includes('none-any'),
  );
  // pyaes ships only an sdist; it is pure Python, so extracting it is the same job.
  const chosen = wheel ?? urls.find((item) => item.filename.endsWith('.tar.gz'));
  if (!chosen) throw new Error(`${name} ${version} publishes no wheel or sdist.`);
  const file = join(cache, chosen.filename);
  await fetchTo(chosen.url, file);
  if ((await sha256(file)) !== chosen.digests.sha256)
    throw new Error(`${chosen.filename} does not match the hash PyPI published.`);
  return { file, sdist: !wheel };
}

export async function bundleInstinctBridge({ root, engine }) {
  const target = join(engine, 'instinct-bridge');
  await rm(target, { recursive: true, force: true });
  await cp(join(root, 'instinct-bridge/nodbridge'), join(target, 'nodbridge'), {
    recursive: true,
  });
  const python = join(engine, 'python');
  await rm(python, { recursive: true, force: true });
  await mkdir(python, { recursive: true });
  const cache = join(root, '.local/instinct-bridge-cache');
  await mkdir(cache, { recursive: true });
  const zip = join(cache, PYTHON_ZIP);
  await fetchTo(PYTHON_URL, zip);
  if ((await sha256(zip)) !== PYTHON_SHA256)
    throw new Error(`${PYTHON_ZIP} does not match the pinned hash.`);
  await run('tar', ['-xf', zip, '-C', python], { timeout: 120_000 });
  // An embeddable CPython reads python3XX._pth instead of PYTHONPATH, so the bridge folder
  // and site.main() have to be named there for `-m nodbridge` and `import telethon` to work.
  const pth = join(python, PYTHON_PTH);
  const entries = (await readFile(pth, 'utf8'))
    .split(/\r?\n/)
    .filter((line) => line.trim() && line.trim() !== '#import site');
  const lines = [...entries, 'import site', '..\\instinct-bridge'];
  await writeFile(pth, `${lines.join('\r\n')}\r\n`);
  const sitePackages = join(python, 'Lib/site-packages');
  await mkdir(sitePackages, { recursive: true });
  for (const [name, version] of WHEELS) {
    const { file, sdist } = await packageFile(name, version, cache);
    if (!sdist) {
      await run('tar', ['-xf', file, '-C', sitePackages], { timeout: 120_000 });
      continue;
    }
    const unpacked = join(cache, `${name}-${version}-sdist`);
    await rm(unpacked, { recursive: true, force: true });
    await mkdir(unpacked, { recursive: true });
    await run('tar', ['-xzf', file, '-C', unpacked], { timeout: 120_000 });
    await cp(join(unpacked, `${name}-${version}`, name), join(sitePackages, name), {
      recursive: true,
    });
  }
  const exe = join(python, 'python.exe');
  // -B and PYTHONDONTWRITEBYTECODE both stop CPython writing bytecode during the import
  // check; the sweep after it removes anything that still appeared.
  await run(exe, ['-B', '-c', 'import telethon, nodbridge; print("bridge ok")'], {
    cwd: target,
    timeout: 120_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  const bytecode = (await dropBytecode(python)) + (await dropBytecode(target));
  if (bytecode) console.log(`Removed ${bytecode} __pycache__ folders from the payload.`);
  const size = (await stat(exe)).size;
  if (!size) throw new Error('The bundled Python is empty.');
  console.log(
    `Instinct bridge bundled: python ${PYTHON_VERSION}, telethon, nodbridge at ${target}.`,
  );
}
