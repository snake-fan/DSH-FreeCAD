import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// This probe uses the installed macOS application, without opening or changing a profile.
const application = resolve(process.argv[2] ?? '/Applications/DeepSeek Harness.app');
const executable = join(application, 'Contents/MacOS/DeepSeek Harness');
const runtime = join(application, 'Contents/Resources/app.asar/dsh');
await access(executable);
const result = spawnSync(executable, ['--expose-internals', fileURLToPath(new URL('./runtime-contract.mjs', import.meta.url)), runtime], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.signal) throw new Error(`Desktop runtime probe stopped by ${result.signal}`);
process.exitCode = result.status ?? 1;
