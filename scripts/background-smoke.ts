import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { launchBridge } from '../packages/core/src/bridge.js';

const executable = process.env.DSH_FREECAD_EXECUTABLE ?? JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')).executable;
const root = resolve('.test-output', `background-${Date.now()}`);
await mkdir(root, { recursive: true });
const bridge = await launchBridge({ executable, bridgeDir: resolve('python'), jobDir: root });
try {
  const before = await bridge.call<{ executionMode: string; qtPlatform: string; mainWindowVisible: boolean }>('hello');
  assert.equal(before.executionMode, 'task');
  assert.equal(before.qtPlatform, 'offscreen');
  assert.equal(before.mainWindowVisible, false);
  console.log('Background handshake verified');
  await bridge.call('create_bracket', { outputPath: join(root, 'model.FCStd') });
  console.log('Background bracket created');
  await bridge.call('close_document');
  await bridge.call('open_document', { path: join(root, 'model.FCStd') });
  const inspection = await bridge.call<{ geometry: { holeDiameter: number; valid: boolean } }>('inspect');
  assert.equal(inspection.geometry.holeDiameter, 5); assert.ok(inspection.geometry.valid);
  const preview = await bridge.call<{ meshes: unknown[] }>('preview', { modelId: 'background', versionId: 'background-version' });
  assert.equal(preview.meshes.length, 1);
  const after = await bridge.call<typeof before>('hello');
  assert.equal(after.qtPlatform, 'offscreen'); assert.equal(after.mainWindowVisible, false);
  await writeFile(resolve('.test-output/background-latest.json'), JSON.stringify({ passed: true, root, before, after, inspection }, null, 2));
  console.log('PASS: offscreen task, no visible main window before/after create, saved reopen and preview');
} finally { await bridge.close(); }
