// Fails the build when the Windows admission policy drifts: the source gate in
// windows-installer.nsi and the OS list the produced installer's own manifest declares.
// The manifest is plain XML inside the exe's stub, so it can be read without unpacking
// the installer; NSIS compresses the script strings, so the manifest is the only OS
// metadata the artifact actually carries.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const installer =
  process.argv[2] ||
  join(process.env.NOD_OUTPUT_DIR || join(root, 'dist/windows'), 'lume-Setup-x64.exe');
const WINDOWS_10 = '{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}';
const GONE = 'Lume needs Windows 11 or later.';

let failed = false;
const fail = (message) => {
  console.error(`FAIL ${message}`);
  failed = true;
};
const pass = (message) => console.log(`PASS ${message}`);

const source = await readFile(join(root, 'desktop/scripts/windows-installer.nsi'), 'utf8');
const onInit = source.slice(source.indexOf('Function .onInit'));
const warning = onInit.slice(onInit.indexOf('!else'));
const normal = warning.slice(0, warning.indexOf('!endif'));
if (normal.includes('${If} $0 < 19041') && !normal.includes('22000'))
  pass('the source admits Windows 10 2004 and refuses only below it');
else fail('the source no longer admits Windows 10 2004 without a prompt');
if ((normal.match(/MessageBox/g) ?? []).length === 1 && !normal.includes('MB_OKCANCEL'))
  pass('the admit path shows no dialog and only the floor is refused');
else fail('the admit path asks the user something or warns on Windows 10');
if (source.includes(GONE)) fail('the source refuses Windows 11 below the floor again');
else pass('the Windows 11-only refusal is gone from the source');

let manifest;
try {
  const bytes = await readFile(installer);
  const start = bytes.indexOf(Buffer.from('<assembly'));
  const end = bytes.indexOf(Buffer.from('</assembly>'), start);
  if (start < 0 || end < 0) fail(`${installer} carries no assembly manifest`);
  else manifest = bytes.subarray(start, end).toString('utf8');
} catch {
  fail(`${installer} is missing`);
}
if (manifest) {
  const declared = [...manifest.matchAll(/supportedOS Id="(\{[0-9a-f-]+\})"/g)].map((m) => m[1]);
  console.log(
    `the installer manifest declares ${declared.length} supportedOS entries: ${declared.join(' ')}`,
  );
  if (declared.includes(WINDOWS_10)) pass('the manifest declares Windows 10 compatibility');
  else fail('the manifest does not declare Windows 10 compatibility');
  if (!/minVersion/i.test(manifest)) pass('the manifest declares no minVersion restriction');
  else fail('the manifest restricts the minimum OS version');
}
if (failed) process.exitCode = 1;
