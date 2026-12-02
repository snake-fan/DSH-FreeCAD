import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import type { Bridge, LaunchOptions } from '../packages/core/src/bridge.js';
import type { ModelInspection, ModelVersion } from '../packages/contracts/src/index.js';

// Same native observer and replacement callback as a manual editor, but all
// processes run offscreen in this test-owned profile. Never open a user window.
const executable = process.env.DSH_FREECAD_EXECUTABLE ?? JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')).executable;
const root = resolve('.test-output', `working-model-integration-${Date.now()}`), dataDir = join(root, 'data');
await mkdir(root, { recursive: true });
const sessionId = 'shared-working-model';
let editorBridge: Bridge | undefined, editorLaunches = 0;
const backgrounds: unknown[] = [], failures: string[] = [];
let gate: { diameter: number; entered: () => void; release: Promise<void> } | undefined;
const launch = async (options: LaunchOptions): Promise<Bridge> => {
  const real = await launchBridge({ ...options, mode: 'task' });
  const check = async () => {
    const hello = await real.call<{ executionMode: string; qtPlatform: string; mainWindowVisible: boolean }>('hello');
    assert.equal(hello.executionMode, 'task'); assert.equal(hello.qtPlatform, 'offscreen'); assert.equal(hello.mainWindowVisible, false);
    backgrounds.push(hello);
  };
  await check();
  const wrapped: Bridge = { close: async () => {
    try { await check(); } catch (error) { failures.push(String(error)); }
    finally { await real.close(); }
  }, call: async <T>(method: string, params: Record<string, unknown> = {}) => {
    if (options.mode !== 'manual' && method === 'set_hole_diameter' && gate && gate.diameter === params.diameter) {
      const pending = gate; pending.entered(); await pending.release;
    }
    return real.call<T>(method, params);
  } };
  if (options.mode === 'manual') {
    editorLaunches++; editorBridge = wrapped;
    return { ...wrapped, detach: async () => {} };
  }
  return wrapped;
};
const options = { dataDir, executable, bridgeDir: resolve('python'), launch, manualPollMs: 0 };
let service = new FreeCadService(options);
const hash = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const file = (version: ModelVersion) => join(dataDir, 'versions', version.versionId, 'model.FCStd');
const current = async () => (await service.listVersions(sessionId)).find(version => version.isCurrent)!;
const editor = async () => (await service.listEditors(sessionId)).find(item => item.state !== 'closed')!;
const nativeDiameter = async () => (await editorBridge!.call<ModelInspection>('inspect')).geometry.holeDiameter;
const waitDirty = async (dirty: boolean) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(100); await service.syncEditors();
    if ((await editor()).dirty === dirty) return;
  }
  assert.fail(`Editor dirty=${dirty} did not arrive`);
};
const report: Record<string, unknown> = { observedAt: new Date().toISOString(), root, dataDir,
  scope: 'Native save callbacks, editor mailbox and race checks in isolated offscreen processes; not Desktop human acceptance',
  platform: process.platform, architecture: process.arch, backgrounds, failures };
try {
  console.log('Open one working document; reuse it and synchronize a completed manual save');
  const initial = await service.createBracket({ sessionId });
  const initialHash = await hash(file(initial)); report.initial = initial;
  const opened = await service.openEditor(sessionId, initial.versionId);
  const workingPath = join(opened.workspace, 'model.FCStd');
  const again = await service.openEditor(sessionId, initial.versionId);
  assert.equal(again.editId, opened.editId); assert.equal(editorLaunches, 1);
  await editorBridge!.call('set_hole_diameter', { diameter: 6 });
  await waitDirty(true);
  assert.equal((await current()).versionId, initial.versionId, 'Unsaved geometry must not update the preview');
  await editorBridge!.call('save', { path: workingPath });
  await service.syncEditors();
  const manual = await current(); report.manual = manual;
  assert.equal(manual.source, 'manual'); assert.equal(manual.inspection.geometry.holeDiameter, 6);
  assert.equal(await hash(workingPath), await hash(file(manual)));
  assert.equal((await service.getPreview(sessionId, manual.versionId)).versionId, manual.versionId);

  console.log('Apply an Agent edit into the already-open clean FreeCAD document');
  const automatic = await service.changeHole({ sessionId, versionId: manual.versionId, diameter: 8 });
  assert.equal(automatic.isCurrent, true, JSON.stringify(await editor())); report.automatic = automatic;
  assert.equal(await nativeDiameter(), 8);
  assert.equal(await hash(workingPath), await hash(file(automatic)));
  assert.equal(editorLaunches, 1); assert.equal((await editor()).workspace, opened.workspace);
  assert.equal((await editor()).dirty, false);

  console.log('Reject automatic overwrite of unsaved changes and stale user choices');
  await editorBridge!.call('set_hole_diameter', { diameter: 7 }); await waitDirty(true);
  const candidate = await service.changeHole({ sessionId, versionId: automatic.versionId, diameter: 9 });
  assert.equal(candidate.publication, 'conflict'); assert.equal(candidate.isCurrent, false);
  assert.equal(await nativeDiameter(), 7); assert.equal((await current()).versionId, automatic.versionId);
  const staleRevision = (await editor()).revision!;
  await editorBridge!.call('set_hole_diameter', { diameter: 7.5 }); await waitDirty(true);
  await assert.rejects(service.selectCurrent(sessionId, candidate.versionId, automatic.versionId, staleRevision), /变化|changed|refresh/i);
  assert.equal(await nativeDiameter(), 7.5);
  const selected = await service.selectCurrent(sessionId, candidate.versionId, automatic.versionId, (await editor()).revision);
  assert.equal(selected.isCurrent, true); assert.equal(await nativeDiameter(), 9);
  assert.equal(await hash(workingPath), await hash(file(selected))); report.selectedAgent = selected;

  console.log('Race a manual save against an Agent task; keep the saved manual result');
  let entered!: () => void, release!: () => void;
  const atGate = new Promise<void>(r => { entered = r; });
  gate = { diameter: 11, entered, release: new Promise<void>(r => { release = r; }) };
  const task = service.changeHole({ sessionId, versionId: selected.versionId, diameter: 11 });
  await atGate;
  await editorBridge!.call('set_hole_diameter', { diameter: 10 });
  await editorBridge!.call('save', { path: workingPath }); await service.syncEditors();
  const manualRace = await current(); assert.equal(manualRace.inspection.geometry.holeDiameter, 10);
  release(); gate = undefined;
  const agentRace = await task; assert.equal(agentRace.publication, 'conflict'); assert.equal(agentRace.isCurrent, false);
  assert.equal(await nativeDiameter(), 10);
  await service.selectCurrent(sessionId, manualRace.versionId, manualRace.versionId, (await editor()).revision);
  assert.equal(await nativeDiameter(), 10); assert.equal(await hash(workingPath), await hash(file(manualRace)));
  assert.equal((await service.getVersion(sessionId, agentRace.versionId)).conflictResolved, true);
  report.manualRace = manualRace; report.agentRace = agentRace;

  console.log('Continue saving while Host is stopped, then recover into the same working model');
  await service.dispose();
  await editorBridge!.call('set_hole_diameter', { diameter: 12 });
  await editorBridge!.call('save', { path: workingPath });
  service = new FreeCadService(options); await service.syncEditors();
  const recovered = await current(); assert.equal(recovered.inspection.geometry.holeDiameter, 12);
  assert.equal(recovered.parentVersionId, manualRace.versionId);
  const count = (await service.listVersions(sessionId)).length;
  await service.syncEditors(); assert.equal((await service.listVersions(sessionId)).length, count);
  assert.equal((await service.openEditor(sessionId, recovered.versionId)).editId, opened.editId);
  assert.equal(editorLaunches, 1); assert.equal(await hash(file(initial)), initialHash);
  assert.equal(await hash(workingPath), await hash(file(recovered))); report.recovered = recovered;

  console.log('Continue editing the explicit Save As file, including later Agent replacements');
  const renamed = join(opened.workspace, 'renamed.FCStd');
  await editorBridge!.call('set_hole_diameter', { diameter: 13 });
  await editorBridge!.call('save', { path: renamed }); await service.syncEditors();
  const savedAs = await current(); assert.equal(savedAs.inspection.geometry.holeDiameter, 13);
  const afterSaveAs = await service.changeHole({ sessionId, versionId: savedAs.versionId, diameter: 14 });
  assert.equal(afterSaveAs.isCurrent, true); assert.equal(await nativeDiameter(), 14);
  assert.equal(await hash(renamed), await hash(file(afterSaveAs)));
  assert.equal(editorLaunches, 1); report.afterSaveAs = afterSaveAs;
  report.checks = { savedPreviewMatchesFile: true, sameEditorReused: true, automaticAgentReload: true,
    unsavedOverwriteBlocked: true, staleChoiceRejected: true, chosenAgentUnified: true,
    chosenManualUnified: true, offlineSaveRecoveredOnce: true, saveAsFollowsActiveFile: true, originalSnapshotUnchanged: true };
} finally {
  await service.dispose(); await editorBridge?.close();
}
assert.deepEqual(failures, []);
report.editorLaunches = editorLaunches;
await writeFile(resolve('.test-output/working-model-integration-latest.json'), JSON.stringify(report, null, 2));
console.log(`PASS: shared working model, ${backgrounds.length} background checks; ${root}`);
