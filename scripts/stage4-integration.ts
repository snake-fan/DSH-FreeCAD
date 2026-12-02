import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import { BridgeRpcError, type Bridge, type LaunchOptions } from '../packages/core/src/bridge.js';

// Isolated real-CAD integration. Saved changes use the normal FreeCAD save RPC
// to trigger the actual document observer; this is not a human-operated UI test.
const executable = process.env.DSH_FREECAD_EXECUTABLE ??
  (JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')) as { executable: string }).executable;
const dataDir = resolve('.test-output', `stage4-integration-${Date.now()}`);
await mkdir(dataDir, { recursive: true });
const sessionId = 'stage4-integration';
let editorBridge: Bridge | undefined;
let gate: { entered: () => void; release: Promise<void>; diameter: number } | undefined;
let failInspectionOnce = false;
const launch = async (options: LaunchOptions): Promise<Bridge> => {
  const real = await launchBridge(options);
  if (options.mode === 'manual') {
    editorBridge = real;
    // Retain this test-owned RPC connection so test code can exercise actual
    // save events. Detached lifetime is tested separately by bridge tests.
    return { call: real.call, close: real.close, detach: async () => {} };
  }
  return {
    close: real.close,
    call: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (method === 'set_hole_diameter' && gate && gate.diameter === params.diameter) {
        const currentGate = gate;
        currentGate.entered();
        await new Promise<void>((resolve, reject) => {
          const cancelled = () => reject(new Error('Test operation cancelled'));
          options.signal?.addEventListener('abort', cancelled, { once: true });
          currentGate.release.then(resolve, reject).finally(() => options.signal?.removeEventListener('abort', cancelled));
        });
      }
      if (method === 'inspect' && failInspectionOnce) {
        failInspectionOnce = false;
        throw new BridgeRpcError('Injected one-off recompute failure', -32015);
      }
      return real.call<T>(method, params);
    },
  };
};
const options = { dataDir, executable, bridgeDir: resolve('python'), launch, manualPollMs: 0 };
let service = new FreeCadService(options);
const hash = async (versionId: string) => createHash('sha256').update(await readFile(join(dataDir, 'versions', versionId, 'model.FCStd'))).digest('hex');
try {
  console.log('Create 5 mm source and open an independent editing copy');
  const original = await service.createBracket({ sessionId });
  const originalHash = await hash(original.versionId);
  const editor = await service.openEditor(sessionId, original.versionId);
  assert.ok(editorBridge);
  await editorBridge.call('set_hole_diameter', { diameter: 6 });
  await service.syncEditors();
  assert.equal((await service.listVersions(sessionId)).length, 1, 'unsaved edit must remain private to FreeCAD');
  assert.deepEqual(await readdir(join(editor.workspace, 'saves')), []);

  console.log('Race a saved manual 6 mm version against an in-flight Agent 8 mm task');
  let entered!: () => void; let release!: () => void;
  const atGate = new Promise<void>(r => { entered = r; });
  gate = { entered, release: new Promise<void>(r => { release = r; }), diameter: 8 };
  const agentTask = service.changeHole({ sessionId, versionId: original.versionId, diameter: 8 });
  await atGate;
  await editorBridge.call('save', { path: join(editor.workspace, 'model.FCStd') });
  await service.syncEditors();
  const manual = (await service.listVersions(sessionId)).find(v => v.source === 'manual')!;
  assert.equal(manual.inspection.geometry.holeDiameter, 6);
  assert.equal(manual.isCurrent, true);
  release(); gate = undefined;
  const agent = await agentTask;
  assert.equal(agent.inspection.geometry.holeDiameter, 8);
  assert.equal(agent.publication, 'conflict');
  assert.equal(agent.isCurrent, false);
  assert.equal(await hash(original.versionId), originalHash);
  await service.syncEditors();
  assert.equal((await service.listVersions(sessionId)).length, 3, 'snapshot polling must not duplicate versions');
  await assert.rejects(service.selectCurrent(sessionId, agent.versionId, original.versionId), /changed|stale|current/i);
  await service.selectCurrent(sessionId, agent.versionId, manual.versionId);
  assert.equal((await service.getVersion(sessionId, agent.versionId)).isCurrent, true);

  console.log('Save while DSH is stopped, reopen Host, and recover exactly once');
  await service.dispose();
  await editorBridge.call('set_hole_diameter', { diameter: 7 });
  await editorBridge.call('save', { path: join(editor.workspace, 'model.FCStd') });
  service = new FreeCadService(options);
  await service.syncEditors();
  const recovered = (await service.listVersions(sessionId)).find(v => v.source === 'manual' && v.inspection.geometry.holeDiameter === 7)!;
  assert.ok(recovered);
  assert.equal(recovered.parentVersionId, manual.versionId);
  assert.equal(recovered.isCurrent, false, 'offline manual branch must not replace an independently chosen Agent version');
  assert.equal((await service.getVersion(sessionId, agent.versionId)).isCurrent, true);
  const eventIds = (await service.listEvents(sessionId)).map(e => e.eventId);
  assert.equal(new Set(eventIds).size, eventIds.length);
  await service.syncEditors();
  assert.equal((await service.listVersions(sessionId)).length, 4);

  console.log('Cancel a dedicated Agent worker without closing the manual editor');
  let cancelEntered!: () => void;
  const atCancel = new Promise<void>(r => { cancelEntered = r; });
  gate = { entered: cancelEntered, release: new Promise<void>(() => {}), diameter: 9 };
  const cancelled = service.changeHole({ sessionId, versionId: agent.versionId, diameter: 9 });
  const cancelledResult = assert.rejects(cancelled, /cancelled|aborted/i);
  await atCancel;
  const job = (await service.listJobs(sessionId)).find(j => j.state === 'running' && j.operation === 'change-hole')!;
  await service.cancelJob(sessionId, job.jobId);
  await cancelledResult; gate = undefined;
  assert.equal((await editorBridge.call<{ parameters: { holeDiameter: number } }>('inspect')).parameters.holeDiameter, 7);
  assert.equal((await service.getVersion(sessionId, agent.versionId)).isCurrent, true);

  console.log('Exercise bounded recompute repair on a historical branch');
  failInspectionOnce = true;
  const repaired = await service.changeHole({ sessionId, versionId: original.versionId, diameter: 6.5 });
  assert.equal(repaired.publication, 'branch');
  assert.equal(repaired.inspection.geometry.holeDiameter, 6.5);
  const repairedJob = (await service.listJobs(sessionId)).find(j => j.versionId === repaired.versionId)!;
  assert.equal(repairedJob.attempt, 2);
  assert.equal(await hash(original.versionId), originalHash);
  const result = { observedAt: new Date().toISOString(), dataDir, platform: process.platform, executable,
    scope: 'Real FreeCAD saved-event integration with controlled RPC edits and task races, not human UI acceptance',
    original, manual, agent, recovered, repaired, jobs: await service.listJobs(sessionId), events: await service.listEvents(sessionId),
    checks: { unsavedExcluded: true, manualSaveSynced: true, concurrentVersionsPreserved: true, staleChoiceRejected: true,
      offlineSaveRecoveredOnce: true, cancelledWorkerDidNotCloseEditor: true, boundedRecomputeRepair: true, originalHashUnchanged: true } };
  await writeFile(resolve('.test-output/stage4-integration-latest.json'), JSON.stringify(result, null, 2));
  console.log(`PASS: stage 4 real CAD integration; ${dataDir}`);
} finally {
  await service.dispose();
  // This test owns the editor and has no user changes. Production always detaches.
  await editorBridge?.close();
}
