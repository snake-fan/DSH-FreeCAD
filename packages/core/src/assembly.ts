import type { AssemblyInspection, AssemblyInstance, AssemblyJoint, AssemblyPlacement, CreateAssemblyInput, ModelInspection, PreviewScene, GeometryReference } from '../../contracts/src/index.js';

export const identityPlacement = (): AssemblyPlacement => ({ position: [0, 0, 0], rotation: [0, 0, 0, 1] });
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value);
export function assemblyId(value: unknown, label: string): string {
  if (!identifier(value)) throw new Error(`${label} must be an identifier of at most 64 characters`);
  return value;
}
export function assemblyPlacement(value: AssemblyPlacement | undefined): AssemblyPlacement {
  if (value === undefined) return identityPlacement();
  if (!value || !Array.isArray(value.position) || value.position.length !== 3
    || !value.position.every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)
    || !Array.isArray(value.rotation) || value.rotation.length !== 4 || !value.rotation.every(Number.isFinite)
    || Math.abs(Math.hypot(...value.rotation) - 1) > 1e-5) throw new Error('Assembly placement requires finite millimeter position and a unit x/y/z/w quaternion');
  return { position: [...value.position], rotation: [...value.rotation] };
}

export function assemblyDefinition(input: CreateAssemblyInput) {
  if (!Array.isArray(input.parts) || input.parts.length < 2 || input.parts.length > 64) throw new Error('Assembly requires between 2 and 64 part instances');
  if (!Array.isArray(input.joints) || input.joints.length < 1 || input.joints.length > 128) throw new Error('Assembly requires between 1 and 128 joints');
  const parts = input.parts.map((part, index) => {
    if (!part || typeof part.versionId !== 'string' || !part.versionId) throw new Error('Every assembly part requires an exact source version');
    return { ...part, objectId: assemblyId(part.objectId, 'Source objectId'), instanceId: assemblyId(part.instanceId ?? `Part${index + 1}`, 'instanceId'), placement: assemblyPlacement(part.placement) };
  });
  const ids = new Set(parts.map(part => part.instanceId));
  if (ids.size !== parts.length) throw new Error('Assembly instanceId values must be unique');
  const groundedInstanceId = input.groundedInstanceId ?? parts[0].instanceId;
  if (!ids.has(groundedInstanceId)) throw new Error('The grounded instance must exist in this assembly');
  const joints: AssemblyJoint[] = input.joints.map(joint => {
    if (!joint || !['fixed', 'revolute'].includes(joint.type)) throw new Error('Unsupported native assembly joint type');
    const endpoint = (value: AssemblyJoint['endpointA']) => {
      if (!value || !ids.has(value.instanceId) || (value.elementKey !== undefined && !/^(Face|Edge)[1-9][0-9]*$/.test(value.elementKey))) throw new Error('Joint endpoint must identify an assembly instance and an optional exact CAD face or edge');
      return { instanceId: value.instanceId, ...(value.elementKey === undefined ? {} : { elementKey: value.elementKey }) };
    };
    const endpointA = endpoint(joint.endpointA), endpointB = endpoint(joint.endpointB);
    if (endpointA.instanceId === endpointB.instanceId) throw new Error('A joint must connect two different instances');
    return { jointId: assemblyId(joint.jointId, 'jointId'), type: joint.type, endpointA, endpointB,
      offsetA: assemblyPlacement(joint.offsetA), offsetB: assemblyPlacement(joint.offsetB) };
  });
  if (new Set(joints.map(joint => joint.jointId)).size !== joints.length) throw new Error('Assembly jointId values must be unique');
  const connected = new Set([groundedInstanceId]);
  for (let pass = 0; pass < parts.length; pass++) for (const joint of joints) {
    if (connected.has(joint.endpointA.instanceId) || connected.has(joint.endpointB.instanceId)) {
      connected.add(joint.endpointA.instanceId); connected.add(joint.endpointB.instanceId);
    }
  }
  if (connected.size !== parts.length) throw new Error('Every instance must be connected to the grounded instance by native joints');
  return { parts, groundedInstanceId, joints };
}

export function assertGeometryReference(scene: PreviewScene, ref: GeometryReference): void {
  const mesh = scene.meshes.find(mesh => mesh.objectId === ref.objectId && mesh.instancePath === ref.instancePath);
  if (ref.modelId !== scene.modelId || ref.versionId !== scene.versionId || !mesh
    || (ref.elementType === 'face' && !mesh.faces.some(face => face.elementKey === ref.elementKey))
    || (ref.elementType === 'edge' && !mesh.edges.some(edge => edge.elementKey === ref.elementKey))
    || (ref.elementType === 'object' && ref.elementKey !== ref.objectId)
    || !['object', 'face', 'edge'].includes(ref.elementType)) throw new Error('Selection element does not exist in the exact source version and instance');
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-5;
export function samePlacement(a: AssemblyPlacement | undefined, b: AssemblyPlacement | undefined): boolean {
  const left = a ?? identityPlacement(), right = b ?? identityPlacement();
  return left.position.every((n, i) => near(n, right.position[i]))
    && (left.rotation.every((n, i) => near(n, right.rotation[i])) || left.rotation.every((n, i) => near(n, -right.rotation[i])));
}

export function assertAssembly(value: ModelInspection): asserts value is ModelInspection & { assembly: AssemblyInspection } {
  const assembly = value.assembly;
  if (value.kind !== 'assembly' || !assembly || assembly.objectId !== 'Assembly' || !assembly.selfContained
    || assembly.solver?.status !== 'solved' || assembly.solver.code !== 0 || !assembly.solver.engine
    || !Array.isArray(assembly.instances) || assembly.instances.length < 2 || !Array.isArray(assembly.joints) || !assembly.joints.length
    || value.objects?.length !== assembly.instances.length
    || new Set(assembly.instances.map(instance => instance.linkObjectId)).size !== assembly.instances.length) throw new Error('Assembly did not preserve a self-contained, solved native document');
  const ids = new Set<string>();
  for (const instance of assembly.instances) {
    assemblyId(instance.instanceId, 'Saved instanceId'); assemblyId(instance.objectId, 'Saved source objectId');
    assemblyId(instance.linkObjectId, 'Saved linkObjectId'); assemblyPlacement(instance.placement);
    if (ids.has(instance.instanceId) || instance.instancePath !== `Assembly/${instance.instanceId}`
      || !instance.sourceVersionId || !instance.sourceModelId || !/^[a-f0-9]{64}$/.test(instance.sourceSha256)
      || !value.objects?.some(object => object.objectId === instance.objectId && object.instancePath === instance.instancePath)) throw new Error('Assembly instance identity or provenance is invalid');
    ids.add(instance.instanceId);
  }
  assemblyDefinition({ sessionId: 'validation', parts: assembly.instances.map(instance => ({ versionId: instance.sourceVersionId,
    objectId: instance.objectId, instanceId: instance.instanceId, placement: instance.placement })),
  groundedInstanceId: assembly.groundedInstanceId, joints: assembly.joints });
  for (const joint of assembly.joints) {
    const error = joint.residual;
    if (!error?.passed || !Number.isFinite(error.position) || error.position < 0 || error.position > 1e-4
      || !Number.isFinite(error.axis) || error.axis < 0 || error.axis > 1e-4
      || (joint.type === 'fixed' && (!Number.isFinite(error.rotation) || error.rotation! < 0 || error.rotation! > 1e-4))) throw new Error('Native assembly joint residual validation failed');
  }
}

/** Verify saved constraints/provenance rather than trusting a solver success code alone. */
export function assertAssemblyResult(report: ModelInspection, expected: { groundedInstanceId: string; instances: Omit<AssemblyInstance, 'linkObjectId'>[]; joints: AssemblyJoint[] }): void {
  assertAssembly(report);
  const actual = report.assembly;
  if (actual.groundedInstanceId !== expected.groundedInstanceId || actual.instances.length !== expected.instances.length
    || actual.joints.length !== expected.joints.length) throw new Error('Saved assembly lost an instance or joint');
  for (const source of expected.instances) {
    const instance = actual.instances.find(item => item.instanceId === source.instanceId);
    if (!instance || instance.objectId !== source.objectId || instance.instancePath !== source.instancePath
      || instance.sourceVersionId !== source.sourceVersionId || instance.sourceModelId !== source.sourceModelId
      || instance.sourceSha256 !== source.sourceSha256
      || (instance.instanceId === actual.groundedInstanceId && !samePlacement(instance.placement, source.placement))) throw new Error('Saved assembly changed source provenance or its grounded instance');
  }
  for (const joint of expected.joints) {
    const saved = actual.joints.find(item => item.jointId === joint.jointId);
    if (!saved || saved.type !== joint.type || ['endpointA', 'endpointB'].some(key => {
      const endpoint = key as 'endpointA' | 'endpointB';
      return saved[endpoint].instanceId !== joint[endpoint].instanceId || saved[endpoint].elementKey !== joint[endpoint].elementKey;
    }) || !samePlacement(saved.offsetA, joint.offsetA) || !samePlacement(saved.offsetB, joint.offsetB)) throw new Error('Saved assembly joint differs from the requested constraints');
  }
}
