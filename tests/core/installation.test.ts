import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { installFreeCad } from '../../packages/core/src/install.js';

// Fixed release metadata: the fixture represents a verified extraction that was
// committed before a process interruption, not an actual runnable FreeCAD app.
const release = '1.1.4';
const hashes: Record<string, string> = {
  'darwin-arm64': '071343b4abb70492b75c973f41eaf1d2528f9b9c7ea018d22a4f46ae14d27ac0',
  'darwin-x64': 'e173d0dcf47a5166b59cbb33adccf54cd751eb9ceaa2c86486230d0d079648c1',
  'linux-arm64': '675d1a4295b2183e0e1d816a4b5557dcb63aeced4e60aaa28d6c3686f4c71dc9',
  'linux-x64': 'f6dc6ba676e5ac96a565ebc8d657232f94c6158e85b4352141bd1a46f6b43434',
  'win32-x64': '4828741fc91ee37fafcdb97a1abacb18b04ba451ac4372d9ff7a7349b36f4d6d',
};
const platform = `${process.platform}-${process.arch}`;
const supported = Boolean(hashes[platform]);

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-freecad-install-recovery-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const runtime = join(dataDir, 'runtime');
  const destination = join(runtime, `${release}-${platform}`);
  await mkdir(destination, { recursive: true });
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('A completed installation must recover without network access');
  });
  const metadata = join(runtime, 'installation.json');
  const marker = join(destination, 'complete.json');
  const writeMarker = async (relativeExecutable: string) => {
    await writeFile(marker, JSON.stringify({ version: release, platform, sha256: hashes[platform], relativeExecutable }));
  };
  return { dataDir, runtime, destination, metadata, marker, fetch, writeMarker };
}

test('interrupted installation metadata commit recovers the completed app without downloading or replacing it', { skip: !supported }, async (t) => {
  const f = await fixture(t);
  const relativeExecutable = join('bin', process.platform === 'win32' ? 'FreeCAD.exe' : 'FreeCAD');
  const executable = join(f.destination, relativeExecutable);
  await mkdir(dirname(executable), { recursive: true });
  const bytes = Buffer.from('completed installation fixture; not a runnable application');
  await writeFile(executable, bytes);
  await f.writeMarker(relativeExecutable);
  const markerBytes = await readFile(f.marker);
  await assert.rejects(readFile(f.metadata), { code: 'ENOENT' });

  const messages: string[] = [];
  assert.equal(await installFreeCad(f.dataDir, { report: message => messages.push(message) }), executable);
  assert.deepEqual(JSON.parse(await readFile(f.metadata, 'utf8')), {
    version: release, platform, executable, sha256: hashes[platform],
  });
  assert.deepEqual(await readFile(executable), bytes, 'recovery must preserve the completed application');
  assert.deepEqual(await readFile(f.marker), markerBytes);
  assert.deepEqual(messages, ['Recovered the completed FreeCAD installation']);
  assert.equal(f.fetch.mock.callCount(), 0);

  // A second invocation follows the restored metadata and remains offline.
  assert.equal(await installFreeCad(f.dataDir), executable);
  assert.equal(f.fetch.mock.callCount(), 0);
  assert.deepEqual(await readFile(executable), bytes);
});

test('recovery rejects a completion marker whose relative executable escapes its installation directory', { skip: !supported }, async (t) => {
  const f = await fixture(t);
  const relativeExecutable = join('..', 'outside', 'FreeCAD');
  const outside = resolve(f.destination, relativeExecutable);
  await mkdir(dirname(outside), { recursive: true });
  await writeFile(outside, 'outside file must remain untouched');
  await f.writeMarker(relativeExecutable);

  await assert.rejects(installFreeCad(f.dataDir), /Invalid managed executable path/);
  await assert.rejects(readFile(f.metadata), { code: 'ENOENT' });
  assert.equal(await readFile(outside, 'utf8'), 'outside file must remain untouched');
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('recovery rejects an absolute executable outside the completed installation', { skip: !supported }, async (t) => {
  const f = await fixture(t);
  const outside = join(f.dataDir, 'external-app');
  await writeFile(outside, 'external application');
  await f.writeMarker(outside);

  await assert.rejects(installFreeCad(f.dataDir), /Invalid managed executable path/);
  await assert.rejects(readFile(f.metadata), { code: 'ENOENT' });
  assert.equal(await readFile(outside, 'utf8'), 'external application');
  assert.equal(f.fetch.mock.callCount(), 0);
});
