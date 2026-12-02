import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { FreeCadService } from '../../packages/core/src/index.js';
import type { EditorRecord } from '../../packages/core/src/store.js';
import { BridgeRpcError, type Bridge, type LaunchOptions } from '../../packages/core/src/bridge.js';
import type { BracketParameters, ModelInspection, ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';

const parameters: BracketParameters = { width: 40, depth: 30, height: 30, thickness: 4, holeDiameter: 5 };
const bytesFor = (diameter: number) => Buffer.from(`MANUAL-TEST-FCSTD\n${JSON.stringify({ ...parameters, holeDiameter: diameter })}`);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function inspection(p: BracketParameters): ModelInspection {
  return { documentName: 'Fixture', label: 'Fixture', objectId: 'Body', parameters: { ...p },
    geometry: { valid: true, solidCount: 1, volume: 8960 - Math.PI * (p.holeDiameter / 2) ** 2 * p.thickness,
      bounds: { min: [0, 0, 0], max: [p.width, p.depth, p.height] }, holeDiameter: p.holeDiameter,
      cylinderFaces: [{ elementKey: 'Face6', radius: p.holeDiameter / 2, center: [20, 17, 4], axis: [0, 0, 1] }] },
    checks: [{ name: 'synthetic-fixture', passed: true }] };
}
function preview(p: BracketParameters, modelId: string, versionId: string): PreviewScene {
  return { schemaVersion: 1, modelId, versionId, units: 'mm', bounds: inspection(p).geometry.bounds,
    meshes: [{ objectId: 'Body', label: 'Fixture', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2],
      faces: [{ elementKey: 'Face6', start: 0, count: 1 }], edges: [] }] };
}
interface ProcessRecord {
  options: LaunchOptions; parameters: BracketParameters | null; closed: boolean; detached: boolean; killed: boolean;
}
class CadFixture {
  readonly processes: ProcessRecord[] = [];
  before?: (method: string, process: ProcessRecord) => void | Promise<void>;
  launch = async (options: LaunchOptions): Promise<Bridge> => {
    const process: ProcessRecord = { options, parameters: null, closed: false, detached: false, killed: false };
    this.processes.push(process);
    const abort = () => { process.killed = true; };
    options.signal?.addEventListener('abort', abort, { once: true });
    return {
      call: async <T>(method: string, args: Record<string, unknown> = {}) => {
        await this.before?.(method, process);
        if (!process.detached) options.signal?.throwIfAborted();
        let value: unknown;
        switch (method) {
          case 'create_bracket': process.parameters = Object.fromEntries(Object.keys(parameters).map(k => [k, args[k]])) as unknown as BracketParameters; break;
          case 'open_document': {
            const content = await readFile(String(args.path), 'utf8');
            if (!content.startsWith('MANUAL-TEST-FCSTD\n')) throw new Error('Malformed fixture file');
            process.parameters = JSON.parse(content.slice('MANUAL-TEST-FCSTD\n'.length)); break;
          }
          case 'set_hole_diameter': process.parameters = { ...process.parameters!, holeDiameter: Number(args.diameter) }; break;
          case 'save': await writeFile(String(args.path), `MANUAL-TEST-FCSTD\n${JSON.stringify(process.parameters)}`); break;
          case 'close_document': process.parameters = null; break;
          case 'inspect': value = inspection(process.parameters!); break;
          case 'preview': value = preview(process.parameters!, String(args.modelId), String(args.versionId)); break;
          case 'recompute_document': value = inspection(process.parameters!); break;
          case 'start_manual_watch': value = { watching: true }; break;
          default: throw new Error(`Unexpected bridge method ${method}`);
        }
        return value as T;
      },
      close: async () => { if (!process.detached) { process.closed = true; options.signal?.removeEventListener('abort', abort); } },
      detach: async () => { process.detached = true; options.signal?.removeEventListener('abort', abort); },
    };
  };
}
function gate() {
  let arrived!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return { reached, release, wait: async (signal?: AbortSignal) => {
    arrived();
    if (signal?.aborted) signal.throwIfAborted();
    let abort!: () => void;
    try {
      await Promise.race([released, new Promise<void>((_resolve, reject) => {
        abort = () => reject(signal?.reason ?? new Error('cancelled'));
        signal?.addEventListener('abort', abort, { once: true });
      })]);
    } finally { signal?.removeEventListener('abort', abort); }
  } };
}
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-manual-service-'));
  const cad = new CadFixture();
  let service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
  t.after(async () => { await service.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { directory, cad, get service() { return service; },
    reopen: async () => { await service.dispose(); service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 }); await service.status(); } };
}
async function save(editor: EditorRecord, diameter: number, createdAt = new Date().toISOString()) {
  const saveId = randomUUID();
  const root = join(editor.workspace, 'saves', saveId);
  const bytes = bytesFor(diameter);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'model.FCStd'), bytes);
  await writeFile(join(root, 'snapshot.json'), JSON.stringify({ schemaVersion: 1, saveId, createdAt, modelSha256: hash(bytes) }));
  return saveId;
}
const file = (directory: string, version: ModelVersion) => join(directory, 'versions', version.versionId, 'model.FCStd');

function undoPublicationTransaction(directory: string, original: ModelVersion, changed: ModelVersion, jobId: string) {
  const db = new DatabaseSync(join(directory, 'models.sqlite'));
  try {
    db.exec('BEGIN');
    db.prepare('UPDATE models SET current_version_id=? WHERE id=?').run(original.versionId, original.modelId);
    db.prepare('DELETE FROM model_events WHERE version_id=?').run(changed.versionId);
    db.prepare('DELETE FROM versions WHERE id=?').run(changed.versionId);
    db.prepare("UPDATE jobs SET state='running', phase='publishing', version_id=NULL WHERE id=?").run(jobId);
    db.exec('COMMIT');
  } finally { db.close(); }
}

test('a write waiting on startup recovery is rejected if disposal starts before admission', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const creating = f.service.createBracket({ sessionId: 'chat' });
  const rejected = assert.rejects(creating, /disposed/);
  await f.service.dispose();
  await rejected;
  assert.equal(f.cad.processes.length, 0, 'no new task may start after Host shutdown has captured pending operations');
});

test('manual editor uses a private copy; only saved snapshots publish once and disposal preserves the editor', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const originalBytes = await readFile(file(f.directory, original));
  const editor = await f.service.openEditor('chat', original.versionId);
  const process = f.cad.processes.find(p => p.options.mode === 'manual')!;
  assert.ok(process.detached);
  assert.ok(!process.closed);
  assert.notEqual(join(editor.workspace, 'model.FCStd'), file(f.directory, original));
  assert.deepEqual(await readFile(join(editor.workspace, 'model.FCStd')), originalBytes);
  await writeFile(join(editor.workspace, 'model.FCStd'), bytesFor(9));
  await f.service.syncEditors();
  assert.equal((await f.service.listVersions('chat')).length, 1, 'working bytes alone are not a save event');
  await save(editor, 6);
  await Promise.all([f.service.syncEditors(), f.service.syncEditors()]);
  const [manual] = await f.service.listVersions('chat');
  assert.equal(manual.source, 'manual');
  assert.equal(manual.inspection.parameters?.holeDiameter, 6);
  assert.equal(manual.parentVersionId, original.versionId);
  assert.ok(manual.isCurrent);
  await f.service.syncEditors();
  assert.equal((await f.service.listVersions('chat')).length, 2);
  assert.equal((await f.service.listEvents('chat')).length, 2);
  assert.deepEqual(await readFile(file(f.directory, original)), originalBytes);
  await f.service.dispose();
  assert.ok(!process.closed && !process.killed, 'Host disposal must relinquish the manual process');
});

test('queued manual saves are processed chronologically and each extends the previous saved version', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const editor = await f.service.openEditor('chat', original.versionId);
  await save(editor, 7, '2026-12-02T08:00:02.000Z');
  await save(editor, 6, '2026-12-02T08:00:01.000Z');
  await f.service.syncEditors();
  const [seven, six] = await f.service.listVersions('chat');
  assert.equal(seven.inspection.parameters?.holeDiameter, 7);
  assert.equal(six.inspection.parameters?.holeDiameter, 6);
  assert.equal(seven.parentVersionId, six.versionId);
  assert.equal(six.parentVersionId, original.versionId);
  assert.ok(seven.isCurrent);
});

test('manual saves keep their historical turn after restart while later Agent edits own a new turn', async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat', presentationTurn: 3 });
  const editor = await f.service.openEditor('chat', original.versionId);
  await save(editor, 6);
  await f.service.syncEditors();
  const manual = (await f.service.listVersions('chat')).find(v => v.source === 'manual')!;
  assert.equal(manual.presentationTurn, 3);
  const changed = await f.service.changeHole({ sessionId: 'chat', versionId: manual.versionId, diameter: 8, presentationTurn: 7 });
  assert.equal(changed.presentationTurn, 7);
  await f.reopen();
  assert.equal((await f.service.getVersion('chat', original.versionId)).presentationTurn, 3);
  assert.equal((await f.service.getVersion('chat', manual.versionId)).presentationTurn, 3);
  assert.equal((await f.service.getVersion('chat', changed.versionId)).presentationTurn, 7);
});

test('manual six-mm save wins current while an already-running eight-mm Agent result is retained as a conflict', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const editor = await f.service.openEditor('chat', original.versionId);
  const paused = gate();
  f.cad.before = async (method, process) => {
    if (method === 'inspect' && process.parameters?.holeDiameter === 8) await paused.wait(process.options.signal);
  };
  const agentTask = f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 });
  await paused.reached;
  await save(editor, 6);
  await f.service.syncEditors();
  const [manual] = await f.service.listVersions('chat');
  paused.release();
  const agent = await agentTask;
  assert.equal(agent.publication, 'conflict');
  assert.equal(agent.isCurrent, false);
  assert.equal((await f.service.getVersion('chat', manual.versionId)).isCurrent, true);
  assert.equal((await f.service.listVersions('chat')).length, 3);
  const selected = await f.service.selectCurrent('chat', agent.versionId, manual.versionId);
  assert.ok(selected.isCurrent);
  assert.ok((await f.service.getVersion('chat', agent.versionId)).conflictResolved);
});

test('another conversation cannot cancel a running task; cancelling its owner task preserves detached editors', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'owner' });
  await f.service.openEditor('owner', original.versionId);
  const paused = gate();
  f.cad.before = async (method, process) => {
    if (method === 'inspect' && process.parameters?.holeDiameter === 8) await paused.wait(process.options.signal);
  };
  const task = f.service.changeHole({ sessionId: 'owner', versionId: original.versionId, diameter: 8 });
  const rejected = assert.rejects(task, /cancelled/i);
  await paused.reached;
  const [job] = await f.service.listJobs('owner');
  await assert.rejects(f.service.cancelJob('intruder', job.jobId), /not found in this session/);
  assert.equal((await f.service.listJobs('owner'))[0].state, 'running');
  await f.service.cancelJob('owner', job.jobId);
  await rejected;
  assert.equal((await f.service.listJobs('owner'))[0].state, 'cancelled');
  const editor = f.cad.processes.find(p => p.options.mode === 'manual')!;
  assert.ok(editor.detached && !editor.closed && !editor.killed);
  assert.equal((await f.service.listVersions('owner')).length, 1);
});

test('manual handoff initialization cannot be cancelled and Host shutdown waits without killing its window', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const paused = gate();
  f.cad.before = async (method, process) => {
    if (method === 'start_manual_watch') await paused.wait(process.options.signal);
  };
  const opening = f.service.openEditor('chat', original.versionId);
  await paused.reached;
  const process = f.cad.processes.find(p => p.options.mode === 'manual')!;
  assert.equal(process.options.signal, undefined, 'manual process must never inherit task cancellation');
  const [job] = await f.service.listJobs('chat');
  await assert.rejects(f.service.cancelJob('chat', job.jobId), /人工编辑窗口/);
  const stopping = f.service.dispose();
  assert.equal(process.killed, false);
  paused.release();
  await opening;
  await stopping;
  assert.ok(process.detached && !process.closed && !process.killed);
});

test('offline saves are discovered after reopening and replayed once without launching another manual editor', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const editor = await f.service.openEditor('chat', original.versionId);
  await f.service.dispose();
  await save(editor, 6);
  await f.reopen();
  await f.service.syncEditors();
  assert.equal((await f.service.listVersions('chat'))[0].inspection.parameters?.holeDiameter, 6);
  await f.reopen();
  await f.service.syncEditors();
  assert.equal((await f.service.listVersions('chat')).length, 2);
  assert.equal((await f.service.listEvents('chat')).length, 2);
  assert.equal(f.cad.processes.filter(p => p.options.mode === 'manual').length, 1);
});

test('Host shutdown during manual validation preserves its durable snapshot for the next service', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const editor = await f.service.openEditor('chat', original.versionId);
  await save(editor, 6);
  const paused = gate();
  f.cad.before = async (method, process) => {
    if (method === 'inspect' && process.parameters?.holeDiameter === 6) await paused.wait(process.options.signal);
  };
  const sync = f.service.syncEditors();
  await paused.reached;
  await f.service.dispose();
  await sync;
  f.cad.before = undefined;
  await f.reopen();
  await f.service.syncEditors();
  assert.equal((await f.service.listVersions('chat')).length, 2);
  assert.equal((await f.service.listVersions('chat'))[0].inspection.parameters?.holeDiameter, 6);
  assert.equal((await f.service.listEvents('chat')).length, 2);
});

test('a validated publication renamed before a crash is recovered from its files and incomplete SQLite job', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const changed = await f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 });
  const [job] = await f.service.listJobs('chat');
  await f.service.dispose();
  // Recreate the actual crash boundary: durable files exist but the SQLite
  // transaction did not commit. This tests public recovery, not private methods.
  undoPublicationTransaction(f.directory, original, changed, job.jobId);
  await f.reopen();
  assert.equal((await f.service.listVersions('chat')).length, 2);
  assert.equal((await f.service.getVersion('chat', changed.versionId)).isCurrent, true);
  assert.equal((await f.service.listJobs('chat'))[0].state, 'completed');
  await f.reopen();
  assert.equal((await f.service.listEvents('chat')).length, 2);
});

test('recovery rejects altered preview bytes even when their mesh structure remains valid', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const changed = await f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 });
  const [job] = await f.service.listJobs('chat');
  await f.service.dispose();
  undoPublicationTransaction(f.directory, original, changed, job.jobId);
  const previewPath = join(f.directory, 'versions', changed.versionId, 'preview.json');
  const scene = JSON.parse(await readFile(previewPath, 'utf8')) as PreviewScene;
  scene.meshes[0].positions[0] = 999;
  await writeFile(previewPath, JSON.stringify(scene));
  const before = f.cad.processes.length;
  await f.reopen();
  assert.equal((await f.service.listVersions('chat')).length, 1);
  assert.equal((await f.service.getVersion('chat', original.versionId)).isCurrent, true);
  assert.ok((await f.service.status()).recoveryWarnings?.some(warning => /integrity check/.test(warning)));
  assert.equal(f.cad.processes.length, before, 'recovery validates durable bytes without replaying CAD operations');
});

test('a transient SQLite error after publication rename remains recoverable instead of stranding valid files', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const db = new DatabaseSync(join(f.directory, 'models.sqlite'));
  try {
    db.exec("CREATE TRIGGER test_fail_publication BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT, 'test database unavailable'); END;");
    await assert.rejects(f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 }), /test database unavailable/);
    assert.equal((await readdir(join(f.directory, 'versions'))).length, 2);
    db.exec('DROP TRIGGER test_fail_publication');
  } finally { db.close(); }
  await f.reopen();
  const versions = await f.service.listVersions('chat');
  assert.equal(versions.length, 2);
  assert.equal(versions[0].inspection.parameters?.holeDiameter, 8);
  assert.equal(versions[0].isCurrent, true);
});

test('a deferred manual publication blocks later saves until recovery, preserving the saved parent chain', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const editor = await f.service.openEditor('chat', original.versionId);
  await save(editor, 6, '2026-12-02T08:00:01.000Z');
  await save(editor, 7, '2026-12-02T08:00:02.000Z');
  const db = new DatabaseSync(join(f.directory, 'models.sqlite'));
  try {
    db.exec("CREATE TRIGGER test_fail_six BEFORE INSERT ON versions WHEN json_extract(NEW.payload, '$.inspection.parameters.holeDiameter')=6 BEGIN SELECT RAISE(ABORT, 'defer six-mm publication'); END;");
    await f.service.syncEditors();
    await f.service.syncEditors();
    assert.equal((await f.service.listVersions('chat')).length, 1, 'later seven-mm save must not overtake deferred six-mm save');
    db.exec('DROP TRIGGER test_fail_six');
  } finally { db.close(); }
  await f.reopen();
  await f.service.syncEditors();
  const [seven, six] = await f.service.listVersions('chat');
  assert.equal(seven.inspection.parameters?.holeDiameter, 7);
  assert.equal(six.inspection.parameters?.holeDiameter, 6);
  assert.equal(seven.parentVersionId, six.versionId);
  assert.equal(six.parentVersionId, original.versionId);
  assert.equal((await f.service.listEvents('chat')).length, 3);
});

test('authentication failures during a repair never trigger another modeling attempt', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const before = f.cad.processes.length;
  f.cad.before = async (method, process) => {
    if (process.parameters?.holeDiameter !== 8) return;
    if (method === 'inspect') throw new BridgeRpcError('Model geometry validation failed', -32015);
    if (method === 'recompute_document') throw new BridgeRpcError('Authentication failed', -32001);
  };
  await assert.rejects(f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 }), /Authentication failed/);
  assert.equal(f.cad.processes.length, before + 1, 'authentication failure cannot cause a rebuild in another process');
  assert.equal((await f.service.listVersions('chat')).length, 1);
});
