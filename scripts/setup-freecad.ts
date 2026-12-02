import { resolve } from 'node:path';
import { installFreeCad } from '../packages/core/src/install.js';

const args = process.argv.slice(2);
function arg(name: string, fallback: string): string {
  const index = args.indexOf(name); return index >= 0 ? args[index + 1] ?? fallback : fallback;
}
const dataDir = resolve(arg('--data-dir', '.dsh-freecad'));
const cacheDir = resolve(arg('--cache-dir', '.runtime/downloads'));
const executable = await installFreeCad(dataDir, { cacheDir, report: console.log });
console.log(JSON.stringify({ dataDir, executable }, null, 2));
