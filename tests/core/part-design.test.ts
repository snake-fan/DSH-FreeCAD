import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FreeCadService, assertOperationResult, assertPartDesignInspection, evaluateDimension, validatePartDesign } from '../../packages/core/src/index.js';
import type { Bridge, LaunchOptions } from '../../packages/core/src/bridge.js';
import type { GeometryReference, ModelInspection, ModelOperation, ModelVersion, PartDesignDefinition } from '../../packages/contracts/src/index.js';
import { enclosureDesign, plateDesign } from '../fixtures/parts.js';

// These reports exercise the service's trust boundary and immutable publication.
// Native Sketcher constraints and geometry are tested by the real part integration.
function reportFor(design: PartDesignDefinition): ModelInspection {
  const bounds = { min: [0, 0, 0] as [number, number, number], max: [100, 60, 6] as [number, number, number] };
  const parameters = design.parameters.map(parameter => ({ ...parameter, objectId: 'Parameters', unit: 'mm' as const }));
  const bodies = design.bodies.map(body => ({ objectId: body.id, label: body.label ?? body.id, tipObjectId: body.features.at(-1)!.id,
    features: body.features.map(feature => ({ objectId: feature.id, label: feature.id, typeId: feature.kind === 'pad' ? 'PartDesign::Pad' : 'PartDesign::Pocket' })) }));
  return { kind: 'document', documentName: 'Part', label: 'Part', objectId: bodies[0].tipObjectId, parameters: null,
    editableProperties: structuredClone(parameters), partDesign: { parameters, bodies },
    objects: bodies.map(body => ({ objectId: body.tipObjectId, label: body.label, kind: 'shape', solidCount: 1,
      volume: 1000, bounds: structuredClone(bounds), dependencies: ['Parameters', body.objectId, ...body.features.slice(0, -1).map(feature => feature.objectId)] })),
    geometry: { valid: true, solidCount: bodies.length, volume: 1000 * bodies.length, bounds, holeDiameter: null, cylinderFaces: [] },
    checks: [{ name: 'native-parameters', passed: true }, { name: 'native-features', passed: true }] };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'freecad-parametric-')), dataDir = join(directory, 'data');
  let launches = 0, closed = 0;
  let corrupt: ((report: ModelInspection) => void) | undefined;
  let creating: (() => void) | undefined;
  const launch = async (options: LaunchOptions): Promise<Bridge> => {
    launches++;
    let report: ModelInspection;
    return { close: async () => { closed++; }, call: async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
      let result: unknown;
      if (method === 'create_part') {
        assert.equal(options.mode, undefined); creating?.();
        report = reportFor(args.design as PartDesignDefinition);
      } else if (method === 'save') await writeFile(String(args.path), JSON.stringify(report));
      else if (method === 'open_document') report = JSON.parse(await readFile(String(args.path), 'utf8'));
      else if (method === 'inspect') { corrupt?.(report); result = report; }
      else if (method === 'edit_model') {
        const operation = args.operation as ModelOperation;
        if (operation.kind === 'set-property') {
          report.editableProperties!.find(property => property.objectId === operation.objectId && property.name === operation.property)!.value = operation.value;
          report.partDesign!.parameters.find(parameter => parameter.name === operation.property)!.value = operation.value;
        } else if (operation.kind === 'fillet' || operation.kind === 'chamfer') {
          const body = report.partDesign!.bodies.find(body => body.tipObjectId === operation.objectId)!;
          const replacement = `${operation.kind}Result${body.features.length}`;
          body.features.push({ objectId: replacement, label: replacement, typeId: operation.kind === 'fillet' ? 'PartDesign::Fillet' : 'PartDesign::Chamfer' });
          body.tipObjectId = replacement;
          const object = report.objects!.find(object => object.objectId === operation.objectId)!;
          object.objectId = replacement; object.volume! -= 10; object.dependencies!.push(operation.objectId);
          report.objectId = replacement; report.geometry.volume -= 10;
          report.checks.push({ name: `requested-${operation.kind}`, passed: true,
            actual: { objectId: replacement, baseObjectId: operation.objectId, edges: operation.edges, size: operation.size } });
        } else if (operation.kind === 'add-feature') {
          const body = report.partDesign!.bodies.find(body => body.tipObjectId === operation.objectId)!;
          const feature = operation.feature, parameters = new Map(report.partDesign!.parameters.map(parameter => [parameter.name, parameter.value]));
          body.features.push({ objectId: feature.id, label: feature.id, typeId: feature.kind === 'pad' ? 'PartDesign::Pad' : 'PartDesign::Pocket' });
          body.tipObjectId = feature.id;
          const object = report.objects!.find(object => object.objectId === operation.objectId)!, delta = feature.kind === 'pad' ? 20 : -20;
          object.objectId = feature.id; object.volume! += delta; object.dependencies!.push(operation.objectId);
          report.objectId = feature.id; report.geometry.volume += delta;
          report.checks.push({ name: 'requested-add-feature', passed: true, actual: { objectId: feature.id, baseObjectId: operation.objectId,
            kind: feature.kind, length: evaluateDimension(feature.length, parameters), z: evaluateDimension(feature.z, parameters) } });
        }
      } else if (method === 'preview') result = { schemaVersion: 1, modelId: args.modelId, versionId: args.versionId, units: 'mm', bounds: report.geometry.bounds,
        meshes: report.objects!.map(object => ({ objectId: object.objectId, label: object.label, geometryKind: 'shape', positions: [0, 0, 0, 10, 0, 0, 0, 10, 0],
          indices: [0, 1, 2], faces: [{ elementKey: 'Face1', start: 0, count: 1 }],
          edges: ['Edge1', 'Edge2'].map(elementKey => ({ elementKey, points: [[0, 0, 0], [10, 0, 0]] })) })) };
      return result as T;
    } };
  };
  const service = new FreeCadService({ dataDir, launch, manualPollMs: 0 });
  t.after(async () => { await service.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { service, dataDir, launches: () => launches, closed: () => closed,
    corrupt: (callback: typeof corrupt) => { corrupt = callback; }, creating: (callback: typeof creating) => { creating = callback; },
    bytes: (model: ModelVersion) => readFile(join(dataDir, 'versions', model.versionId, 'model.FCStd')) };
}

const reference = (model: ModelVersion, edge = 'Edge1'): GeometryReference => ({ modelId: model.modelId, versionId: model.versionId,
  objectId: model.inspection.objectId, elementType: 'edge', elementKey: edge });

test('parametric recipes reject expression injection, ambiguous identities and impossible dimensions before CAD', () => {
  assert.deepEqual(validatePartDesign(enclosureDesign), enclosureDesign);
  const parameters = new Map([['Width', 100], ['Wall', 3]]);
  assert.equal(evaluateDimension('(Width - 2 * Wall) / 2 + .5', parameters), 47.5);
  for (const expression of ['import("os")', 'Width.__class__', 'Width[0]', 'Width ** 2', 'max(1,2)', 'Missing + 1', '1 / (Wall - 3)', '1e999', '1 +', '1 2', 'true', '()']) {
    assert.throws(() => evaluateDimension(expression, parameters), Error, expression);
  }
  for (const change of [
    (design: PartDesignDefinition) => { design.bodies[0].features[0].length = '-1'; },
    (design: PartDesignDefinition) => { design.bodies[0].features[0].length = '10001'; },
    (design: PartDesignDefinition) => { design.bodies[0].features[0].kind = 'pocket'; },
    (design: PartDesignDefinition) => { design.bodies[0].id = 'Parameters'; },
    (design: PartDesignDefinition) => { design.bodies[0].features[1].id = 'PlatePadSketch'; },
    (design: PartDesignDefinition) => { design.parameters[0].value = NaN; },
    (design: PartDesignDefinition) => { design.parameters[1].name = 'Width'; },
    (design: PartDesignDefinition) => { design.parameters[0].name = 'Shape'; },
    (design: PartDesignDefinition) => { design.parameters[0].name = 'None'; },
    (design: PartDesignDefinition) => { design.bodies[0].features[0].profiles = Array.from({ length: 17 }, () => design.bodies[0].features[0].profiles[0]); },
  ]) { const input = structuredClone(plateDesign); change(input); assert.throws(() => validatePartDesign(input)); }
});

test('native part publication, parameter edits and historical branching preserve fixed source files and session ownership', async t => {
  const f = await fixture(t);
  const original = await f.service.createPart({ sessionId: 'chat', title: 'Plate', presentationTurn: 3, design: plateDesign });
  assert.equal(original.presentationTurn, 3); assert.equal(original.inspection.partDesign!.bodies[0].tipObjectId, 'MountingHoles');
  assert.equal((await f.service.listJobs('chat'))[0].operation, 'create-part');
  const bytes = await f.bytes(original);
  const edit = (value: number) => f.service.editModel({ sessionId: 'chat', versionId: original.versionId,
    operation: { kind: 'set-property', objectId: 'Parameters', property: 'Width', value }, selection: reference(original) });
  const current = await edit(120), historical = await edit(110);
  assert.equal(current.parentVersionId, original.versionId); assert.equal(historical.isCurrent, false);
  assert.equal((await f.service.getVersion('chat', current.versionId)).isCurrent, true);
  assert.deepEqual(await f.bytes(original), bytes);
  await assert.rejects(f.service.getVersion('other', original.versionId), /not found/);
  await assert.rejects(f.service.editModel({ sessionId: 'other', versionId: original.versionId,
    operation: { kind: 'set-property', objectId: 'Parameters', property: 'Width', value: 150 } }), /not found/);
  assert.equal(f.closed(), f.launches());
});

test('all-true check flags cannot publish missing native features, altered parameters or unexpected bodies', async t => {
  const f = await fixture(t);
  for (const corrupt of [
    (report: ModelInspection) => { delete report.partDesign; },
    (report: ModelInspection) => { report.partDesign!.bodies[0].features.pop(); },
    (report: ModelInspection) => { report.partDesign!.bodies[0].features[0].typeId = 'Part::Feature'; },
    (report: ModelInspection) => { report.partDesign!.parameters[0].value = 99; report.editableProperties![0].value = 99; },
    (report: ModelInspection) => { report.geometry.solidCount++; },
    (report: ModelInspection) => { report.objects![0].solidCount = 0; },
  ]) {
    f.corrupt(corrupt);
    await assert.rejects(f.service.createPart({ sessionId: 'chat', design: plateDesign }));
    assert.deepEqual(await f.service.listVersions('chat'), []);
  }
  assert.ok((await f.service.listJobs('chat')).every(job => job.state === 'failed'));
  assert.equal(f.closed(), f.launches());
});

test('edge treatments require exact source edges, retain native dependencies and permit a second treatment', async t => {
  const f = await fixture(t);
  const source = await f.service.createPart({ sessionId: 'chat', design: plateDesign }), before = f.launches();
  const operation = { kind: 'fillet' as const, objectId: source.inspection.objectId, edges: ['Edge1'], size: 1 };
  for (const input of [
    { operation: { ...operation, edges: ['Edge999'] }, selection: reference(source) },
    { operation, selection: reference(source, 'Edge2') },
    { operation, selection: { ...reference(source), versionId: 'foreign' } },
    { operation: { ...operation, edges: ['Edge1', 'Edge1'] }, selection: reference(source) },
  ]) await assert.rejects(f.service.editModel({ sessionId: 'chat', versionId: source.versionId, ...input }));
  assert.equal(f.launches(), before);
  const rounded = await f.service.editModel({ sessionId: 'chat', versionId: source.versionId, operation, selection: reference(source) });
  const roundedAgain = await f.service.editModel({ sessionId: 'chat', versionId: rounded.versionId,
    operation: { ...operation, objectId: rounded.inspection.objectId, edges: ['Edge2'], size: 0.5 }, selection: reference(rounded, 'Edge2') });
  assert.equal(roundedAgain.inspection.partDesign!.bodies[0].features.length, 4);
  const malformed = structuredClone(rounded.inspection);
  (malformed.checks.find(check => check.name === 'requested-fillet')!.actual as { size: number }).size = 5;
  assert.throws(() => assertOperationResult(source.inspection, malformed, operation), /differs/);
  const lost = structuredClone(rounded.inspection); delete lost.partDesign;
  assert.throws(() => assertOperationResult(source.inspection, lost, operation), /feature tree/);
});

test('cancelled parametric creation publishes no partial model and closes its worker', async t => {
  const f = await fixture(t), controller = new AbortController();
  f.creating(() => controller.abort(new Error('cancelled by test')));
  await assert.rejects(f.service.createPart({ sessionId: 'chat', design: plateDesign, signal: controller.signal }), /cancelled/);
  assert.deepEqual(await f.service.listVersions('chat'), []);
  assert.equal((await f.service.listJobs('chat'))[0].state, 'cancelled');
  assert.equal(f.closed(), 1);
  await assert.rejects(f.service.createPart({ sessionId: 'chat', design: plateDesign, signal: controller.signal }), /cancelled/);
  assert.equal(f.launches(), 1);
});

test('appending native features validates the exact body, parameter expressions and history including prior edge treatments', async t => {
  const f = await fixture(t);
  const original = await f.service.createPart({ sessionId: 'chat', design: enclosureDesign });
  const target = original.inspection.partDesign!.bodies[0].tipObjectId, launches = f.launches();
  const feature = { id: 'Boss', kind: 'pad' as const, z: 'BaseThickness', length: 'Wall * 2', profiles: [{ kind: 'circle' as const, x: 'Width / 2', y: 'Depth / 2', diameter: 'Wall * 4' }] };
  for (const operation of [
    { kind: 'add-feature' as const, objectId: 'CasePad', feature },
    { kind: 'add-feature' as const, objectId: target, feature: { ...feature, id: 'CavitySketch' } },
    { kind: 'add-feature' as const, objectId: target, feature: { ...feature, length: 'UnreportedParameter' } },
  ]) await assert.rejects(f.service.editModel({ sessionId: 'chat', versionId: original.versionId, operation }));
  assert.equal(f.launches(), launches);
  const rounded = await f.service.editModel({ sessionId: 'chat', versionId: original.versionId,
    operation: { kind: 'fillet', objectId: target, edges: ['Edge1'], size: 0.5 }, selection: reference(original) });
  const operation = { kind: 'add-feature' as const, objectId: rounded.inspection.objectId, feature };
  const added = await f.service.editModel({ sessionId: 'chat', versionId: rounded.versionId, operation, selection: reference(rounded) });
  assert.equal(added.parentVersionId, rounded.versionId);
  assert.deepEqual(added.inspection.partDesign!.bodies[0].features.map(feature => feature.typeId),
    ['PartDesign::Pad', 'PartDesign::Pocket', 'PartDesign::Fillet', 'PartDesign::Pad']);
  assert.deepEqual(added.inspection.objects![1], original.inspection.objects![1], 'lid body is untouched');
  const malformed = structuredClone(added.inspection);
  (malformed.checks.find(check => check.name === 'requested-add-feature')!.actual as { z: number }).z += 5;
  assert.throws(() => assertOperationResult(rounded.inspection, malformed, operation), /dimensions/);
  const removed = await f.service.editModel({ sessionId: 'chat', versionId: added.versionId,
    operation: { kind: 'add-feature', objectId: feature.id, feature: { ...feature, id: 'BossHole', kind: 'pocket', z: 'BaseThickness + Wall * 2', length: 'Wall * 2' } } });
  assert.ok(removed.inspection.geometry.volume < added.inspection.geometry.volume);
});

test('parametric result validation rejects a hidden or noneditable requested parameter', () => {
  const report = reportFor(enclosureDesign);
  assert.doesNotThrow(() => assertPartDesignInspection(report, enclosureDesign));
  report.editableProperties!.shift();
  assert.throws(() => assertPartDesignInspection(report, enclosureDesign), /editable/);
});
