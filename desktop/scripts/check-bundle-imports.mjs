// Fails when a relative import of the packaged app or engine points at a file the bundle lists do not carry.
// Run from desktop/: node scripts/check-bundle-imports.mjs
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
const root = resolve('..');
const re = /(?:from\s*|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
function deps(file) {
  const src = readFileSync(file, 'utf8');
  return [...src.matchAll(re)].map((m) => resolve(dirname(file), m[1]));
}
// engine list from engine-source.mjs
const es = readFileSync('scripts/engine-source.mjs', 'utf8');
const listed = [...es.matchAll(/'(desktop\/[^']+|src|dist\/web)'/g)].map((m) => m[1]);
const bundled = (abs) => { const r = relative(root, abs).replaceAll('\\','/'); return listed.some((p) => r === p || r.startsWith(p + '/')); };
let bad = 0;
const seen = new Set();
function walk(file, ok, label) {
  if (seen.has(label + file)) return; seen.add(label + file);
  for (const d of deps(file)) {
    const ex = existsSync(d) ? d : existsSync(d + '.mjs') ? d + '.mjs' : null;
    if (!ex) { console.log(`MISSING on disk: ${relative(root, file)} -> ${relative(root, d)}`); bad++; continue; }
    if (!ok(ex)) { console.log(`NOT BUNDLED (${label}): ${relative(root, file)} -> ${relative(root, ex)}`); bad++; continue; }
    if (/\.(mjs|js)$/.test(ex)) walk(ex, ok, label);
  }
}
// app side: main + preload copied whole
const appOk = (f) => /\/desktop\/(main|preload)\//.test(f.replaceAll("\\","/")) || bundled(f);
for (const dir of ['main', 'preload']) for (const f of readdirSync(dir)) if (/\.mjs$/.test(f)) walk(resolve(dir, f), appOk, 'app');
// engine side: from each listed desktop .mjs file
for (const p of listed.filter((p) => p.endsWith('.mjs'))) walk(resolve(root, p), bundled, 'engine');
console.log('engine list:', listed.filter((p) => p.startsWith('desktop')).join(', '));
console.log(bad ? `${bad} problems` : 'all relative imports resolve inside their bundle');
process.exit(bad ? 1 : 0);
