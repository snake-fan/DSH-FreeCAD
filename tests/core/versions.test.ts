import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FreeCadService, VersionStore } from '../../packages/core/src/index.js';
import type { StoredVersion } from '../../packages/core/src/store.js';
import type { Bridge, LaunchOptions } from '../../packages/core/src/bridge.js';
import type { BracketParameters, GeometryReference, ModelInspection, ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';

const defaults: BracketParameters = { width: 40, depth: 30, height: 30, thickness: 4, holeDiameter: 5 };

/** Deliberately synthetic CAD geometry. These fixtures test publication and
 * provenance, while scripts/integration.ts verifies real FreeCAD geometry. */
function inspect(parameters: BracketParameters): ModelInspection {
  const { width, depth, height, thickness, holeDiameter } = parameters;
  const volume = width * thickness * (depth + height - thickness) - Math.PI * (holeDiameter / 2) ** 2 * thickness;
  return {
    documentName: 'TestBracket', label: 'Test bracket', objectId: 'Body', parameters: { ...parameters },
    geometry: {
      valid: volume > 0, solidCount: 1, volume,
      bounds: { min: [0, 0, 0], max: [width, depth, height] }, holeDiameter,
      cylinderFaces: [{ elementKey: 'Face7', radius: holeDiameter / 2, center: [width / 2, depth / 2, 0], axis: [0, 0, 1] }],
    },
    checks: [{ name: 'positive-volume', passed: volume > 0, actual: volume }],
  };
}

function preview(parameters: BracketParameters, modelId: string, versionId: string): PreviewScene {
  return {
    schemaVersion: 1, modelId, versionId, units: 'mm', bounds: inspect(parameters).geometry.bounds,
    meshes: [{ objectId: 'Body', label: 'Test bracket', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
      indices: [0, 1, 2, 0, 2, 3],
      faces: [{ elementKey: 'Face1', start: 0, count: 1 }, { elementKey: 'Face7', start: 1, count: 1 }],
      edges: [{ elementKey: 'Edge1', points: [[0, 0, 0], [1, 0, 0]] }],
    }],
  };
}

type BeforeCall = (method: string, options: LaunchOptions) => void | Promise<void>;

class FixtureCad {
  launches = 0;
  closes = 0;
  beforeCall?: BeforeCall;

  launch = async (options: LaunchOptions): Promise<Bridge> => {
    this.launches++;
    let parameters: BracketParameters | null = null;
    const active = () => {
      if (!parameters) throw new Error('No fixture document is open');
      return parameters;
    };
    return {
      call: async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
        await this.beforeCall?.(method, options);
        options.signal?.throwIfAborted();
        let result: unknown;
        switch (method) {
          case 'create_bracket':
            if (parameters) throw new Error('Close the fixture document before creating another');
            parameters = Object.fromEntries(Object.keys(defaults).map(key => [key, args[key]])) as unknown as BracketParameters;
            result = inspect(parameters);
            break;
          case 'open_document': {
            if (parameters) throw new Error('Close the fixture document before reopening');
            // Reload persisted bytes so a later job truly depends on the
            // published source file, rather than sharing in-memory test state.
            const bytes = await readFile(String(args.path), 'utf8');
            if (!bytes.startsWith('FIXTURE-FCSTD\n')) throw new Error('Corrupt fixture model');
            parameters = JSON.parse(bytes.slice('FIXTURE-FCSTD\n'.length)) as BracketParameters;
            result = inspect(parameters);
            break;
          }
          case 'set_hole_diameter':
            parameters = { ...active(), holeDiameter: Number(args.diameter) };
            result = inspect(parameters);
            break;
          case 'save':
            await writeFile(String(args.path), `FIXTURE-FCSTD\n${JSON.stringify(active())}`);
            result = { saved: true };
            break;
          case 'close_document': parameters = null; result = { closed: true }; break;
          case 'inspect': result = inspect(active()); break;
          case 'recompute_document': result = inspect(active()); break;
          case 'preview': result = preview(active(), String(args.modelId), String(args.versionId)); break;
          default: throw new Error(`Unexpected fixture CAD method ${method}`);
        }
        return result as T;
      },
      close: async () => { this.closes++; },
    };
  };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-versions-'));
  const cad = new FixtureCad();
  let service = new FreeCadService({ dataDir: directory, launch: cad.launch });
  t.after(async () => { await service.dispose(); await rm(directory, { recursive: true, force: true }); });
  return {
    directory, cad, get service() { return service; },
    reopen: async () => { await service.dispose(); service = new FreeCadService({ dataDir: directory, launch: cad.launch }); },
  };
}

function holeRef(version: ModelVersion): GeometryReference {
  return { modelId: version.modelId, versionId: version.versionId, objectId: version.inspection.objectId,
    elementType: 'face', elementKey: 'Face7' };
}

function modelFile(directory: string, version: ModelVersion): string {
  return join(directory, 'versions', version.versionId, 'model.FCStd');
}

function latestJobState(directory: string): string {
  const db = new DatabaseSync(join(directory, 'models.sqlite'), { readOnly: true });
  try { return (db.prepare('SELECT state FROM jobs ORDER BY rowid DESC LIMIT 1').get() as { state: string }).state; }
  finally { db.close(); }
}

test('current edit advances once; editing a historical version preserves current and all historical files', async (t) => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat', holeDiameter: 5 });
  const originalBytes = await readFile(modelFile(f.directory, original));
  const current = await f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8, selection: holeRef(original) });
  const currentBytes = await readFile(modelFile(f.directory, current));
  const historical = await f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 6, selection: holeRef(original) });

  assert.equal(current.parentVersionId, original.versionId);
  assert.equal(historical.parentVersionId, original.versionId);
  assert.equal(historical.isCurrent, false);
  assert.equal((await f.service.getVersion('chat', current.versionId)).isCurrent, true);
  assert.equal((await f.service.getVersion('chat', original.versionId)).inspection.geometry.holeDiameter, 5);
  assert.equal(historical.inspection.geometry.holeDiameter, 6);
  assert.deepEqual(await readFile(modelFile(f.directory, original)), originalBytes);
  assert.deepEqual(await readFile(modelFile(f.directory, current)), currentBytes);
  assert.equal((await f.service.getPreview('chat', original.versionId)).versionId, original.versionId);
  assert.equal((await f.service.listVersions('chat')).length, 3);
  assert.equal(f.cad.launches, f.cad.closes);
});

test('a version cannot be read, previewed or edited from another conversation', async (t) => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'owner-chat' });
  const before = f.cad.launches;
  await assert.rejects(f.service.getVersion('other-chat', original.versionId), /not found in this session/);
  await assert.rejects(f.service.getPreview('other-chat', original.versionId), /not found in this session/);
  await assert.rejects(f.service.changeHole({ sessionId: 'other-chat', versionId: original.versionId, diameter: 8 }), /not found in this session/);
  assert.deepEqual(await f.service.listVersions('other-chat'), []);
  assert.equal(f.cad.launches, before, 'invalid provenance must be rejected before starting FreeCAD');
});

test('hole edits reject another version, object, face, edge or assembly instance before dispatch', async (t) => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const wrongRefs: GeometryReference[] = [
    { ...holeRef(original), versionId: 'another-version' },
    { ...holeRef(original), modelId: 'another-model' },
    { ...holeRef(original), objectId: 'OtherBody' },
    { ...holeRef(original), elementKey: 'Face1' },
    { ...holeRef(original), elementType: 'edge', elementKey: 'Edge1' },
    { ...holeRef(original), instancePath: 'Assembly/Instance2' },
  ];
  const before = f.cad.launches;
  for (const selection of wrongRefs) {
    await assert.rejects(f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8, selection }));
  }
  assert.equal(f.cad.launches, before);
  assert.equal((await f.service.listVersions('chat')).length, 1);
});

test('a failed CAD task publishes no version and leaves the original file untouched', async (t) => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const bytes = await readFile(modelFile(f.directory, original));
  f.cad.beforeCall = (method) => { if (method === 'inspect') throw new Error('Geometry recompute failed'); };
  await assert.rejects(f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 }), /recompute failed/);
  assert.equal(latestJobState(f.directory), 'failed');
  assert.equal((await f.service.listVersions('chat')).length, 1);
  assert.equal((await f.service.getVersion('chat', original.versionId)).isCurrent, true);
  assert.deepEqual(await readFile(modelFile(f.directory, original)), bytes);
  assert.equal(f.cad.launches, f.cad.closes);
});

test('in-flight cancellation waits for CAD cleanup and never publishes its partial model', async (t) => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const bytes = await readFile(modelFile(f.directory, original));
  let notifyReached!: () => void;
  const reached = new Promise<void>((resolve) => { notifyReached = resolve; });
  const controller = new AbortController();
  f.cad.beforeCall = async (method, options) => {
    if (method !== 'inspect') return;
    notifyReached();
    await new Promise<void>((_resolve, reject) => {
      options.signal!.addEventListener('abort', () => reject(new Error('Fixture CAD cancelled')), { once: true });
    });
  };
  const task = f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8, signal: controller.signal });
  const rejection = assert.rejects(task, /cancelled|aborted/);
  await reached;
  controller.abort();
  await rejection;
  assert.equal(latestJobState(f.directory), 'cancelled');
  assert.equal((await f.service.listVersions('chat')).length, 1);
  assert.deepEqual(await readFile(modelFile(f.directory, original)), bytes);
  assert.equal(f.cad.launches, f.cad.closes);
  assert.equal((await f.service.status()).activeJobs, 0);
});

test('saved model identities, current pointer and previews survive reopening the service', async (t) => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  const modified = await f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 });
  const before = await f.service.listVersions('chat');
  await f.reopen();
  assert.deepEqual(await f.service.listVersions('chat'), before);
  assert.equal((await f.service.getVersion('chat', modified.versionId)).isCurrent, true);
  assert.equal((await f.service.getPreview('chat', original.versionId)).versionId, original.versionId);
  assert.equal((await f.service.getVersion('chat', original.versionId)).inspection.parameters?.holeDiameter, 5);
});

test('source integrity failure cannot be used as a base for a new version', async (t) => {
  const f = await fixture(t);
  const original = await f.service.createBracket({ sessionId: 'chat' });
  await writeFile(modelFile(f.directory, original), 'externally changed bytes');
  await assert.rejects(f.service.changeHole({ sessionId: 'chat', versionId: original.versionId, diameter: 8 }), /integrity check/);
  assert.equal((await f.service.listVersions('chat')).length, 1);
  assert.equal(latestJobState(f.directory), 'failed');
});

async function storedVersion(directory: string, id: string, source: StoredVersion['source'] = 'agent'): Promise<StoredVersion> {
  const file = join(directory, `${id}.FCStd`);
  const content = Buffer.from(`version:${id}`);
  await writeFile(file, content);
  return { modelId: 'shared-model', versionId: id, sessionId: 'chat', parentVersionId: null,
    title: id, createdAt: new Date().toISOString(), source, inspection: inspect(defaults), modelPath: file,
    previewPath: join(directory, `${id}.json`), modelSha256: createHash('sha256').update(content).digest('hex') };
}

test('SQLite compare-and-set retains a later human version alongside an independently completed Agent version', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-store-'));
  const store = new VersionStore(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.publish(await storedVersion(directory, 'v1'), null, true);
  store.publish({ ...await storedVersion(directory, 'manual', 'manual'), parentVersionId: 'v1' }, 'v1', true);
  const agent = store.publish({ ...await storedVersion(directory, 'agent'), parentVersionId: 'v1' }, 'v1', true);
  assert.equal(agent.isCurrent, false);
  assert.equal(store.current('chat', 'shared-model'), 'manual');
  assert.deepEqual(store.list('chat').map(item => item.versionId).sort(), ['agent', 'manual', 'v1']);
  assert.throws(() => store.publish({ ...store.get('chat', 'v1'), versionId: 'cross-chat', sessionId: 'other' }, 'manual', true), /another session/);
  assert.equal(store.current('chat', 'shared-model'), 'manual');
  assert.deepEqual(store.list('other'), []);
});

test('reopening SQLite marks unfinished jobs interrupted without rerunning or losing completed model metadata', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-recovery-'));
  let store = new VersionStore(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.publish(await storedVersion(directory, 'v1'), null, true);
  store.startJob('interrupted-job', 'chat');
  store.close();
  store = new VersionStore(directory);
  assert.equal((store.db.prepare('SELECT state FROM jobs WHERE id=?').get('interrupted-job') as { state: string }).state, 'interrupted');
  assert.equal(store.current('chat', 'shared-model'), 'v1');
  assert.equal(store.list('chat').length, 1);
});

test('a second SQLite owner is refused without changing the first owner’s running jobs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-owner-'));
  let store = new VersionStore(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.startJob('active-job', 'chat');
  assert.throws(() => new VersionStore(directory), /already owned by a running service/);
  assert.equal((store.db.prepare('SELECT state FROM jobs WHERE id=?').get('active-job') as { state: string }).state, 'running');
  store.finishJob('active-job', 'completed');
  store.close();
  store = new VersionStore(directory);
  assert.equal((store.db.prepare('SELECT state FROM jobs WHERE id=?').get('active-job') as { state: string }).state, 'completed');
});
