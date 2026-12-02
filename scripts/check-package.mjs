import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
for (const name of Object.keys(manifest.dependencies ?? {})) {
  assert.ok(!name.startsWith('@deepseek-ai/dsh-') && name !== '@deepseek-ai/cordis',
    `Host-provided SDK must be a peer dependency to preserve singleton identity: ${name}`);
}
for (const target of Object.values(manifest.exports)) await access(new URL(`../${target}`, import.meta.url));
await access(new URL('../python/startup.FCMacro', import.meta.url));
const require = createRequire(import.meta.url);
const shared = new Set(['react', 'react/jsx-runtime']);
let registered = false;
runInNewContext(await readFile(new URL('../dist/client.js', import.meta.url), 'utf8'), {
  console,
  window: { __ModuleLoader__: { load(entry) {
    assert.equal(entry.id, manifest.name);
    const exported = entry.factory((name) => {
      assert.ok(shared.has(name), `Client requires unregistered host module: ${name}`);
      return require(name);
    });
    assert.equal(typeof exported.apply, 'function');
    registered = true;
  } } },
}, { timeout: 10_000 });
assert.ok(registered, 'Client must register with the actual DSH module-loader convention');
console.log('PASS: package entry points and client module-loader dependencies');
