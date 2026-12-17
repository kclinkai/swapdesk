import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The two globstar changes from micromatch/picomatch#202 have no npm release yet.
const viteRequire = createRequire(createRequire(import.meta.url).resolve('vite/package.json'));
const pkgPath = viteRequire.resolve('picomatch/package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const path = join(dirname(pkgPath), 'lib/parse.js');
const source = readFileSync(path, 'utf8');
const digest = value => createHash('sha256').update(value).digest('hex');
const before = '4e1e05447668aa1e94366c5516a2bcd8f5fff800cc92b1d0cd7d77703b8618c4';
const after = 'a5f011fa9ee59a952c7bc7f2849e0daf6a0e6c2427ad8316c725a4a725022e69';
if (pkg.version !== '4.0.7') throw new Error('Review the released picomatch parser and retire the 4.0.7 backport.');
if (digest(source) !== after) {
  if (digest(source) !== before) throw new Error('Unexpected picomatch parser. Restore the locked npm install before applying its backport.');
  const patched = source.replaceAll('DOTS_SLASH : DOT_LITERAL}).)*?)', String.raw`DOTS_SLASH : DOT_LITERAL})[\\s\\S])*?)`);
  if (digest(patched) !== after) throw new Error('picomatch backport differs from the reviewed result.');
  writeFileSync(path, patched);
}
