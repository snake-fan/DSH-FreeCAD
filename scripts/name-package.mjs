import { createHash } from 'node:crypto';
import { copyFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const base = `${manifest.name.replace(/^@/, '').replaceAll('/', '-')}-${manifest.version}`;
const original = resolve('.runtime/packages', `${base}.tgz`);
const digest = createHash('sha256').update(await readFile(original)).digest('hex');
const target = resolve('.runtime/packages', `${base}-${digest.slice(0, 12)}.tgz`);
await copyFile(original, target);
console.log(`Install this content-addressed development package to avoid stale local tarball caches:\n${target}`);
