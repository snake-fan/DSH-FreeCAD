import type { GeometryReference, PreviewMesh, PreviewScene } from '../../contracts/src/index.js';

export type SelectionMode = GeometryReference['elementType'];

export function referenceKey(reference: GeometryReference): string {
  return JSON.stringify([reference.modelId, reference.versionId, reference.objectId,
    reference.instancePath ?? null, reference.elementType, reference.elementKey]);
}

/** A selection never silently crosses model versions. Ctrl takes precedence over Shift. */
export function nextSelection(
  current: readonly GeometryReference[],
  hit: GeometryReference | null,
  modifiers: { shiftKey: boolean; ctrlKey: boolean },
): GeometryReference[] {
  if (!hit) return [];
  const sameVersion = current.filter((item) => item.modelId === hit.modelId && item.versionId === hit.versionId);
  const key = referenceKey(hit);
  if (modifiers.ctrlKey) return sameVersion.filter((item) => referenceKey(item) !== key);
  if (!modifiers.shiftKey) return [hit];
  return sameVersion.some((item) => referenceKey(item) === key) ? [...sameVersion] : [...sameVersion, hit];
}

export function geometryReference(scene: PreviewScene, mesh: PreviewMesh, mode: SelectionMode, elementKey: string): GeometryReference {
  const objectOnly = mesh.geometryKind === 'mesh';
  return {
    modelId: scene.modelId,
    versionId: scene.versionId,
    objectId: mesh.objectId,
    ...(mesh.instancePath ? { instancePath: mesh.instancePath } : {}),
    elementType: objectOnly ? 'object' : mode,
    elementKey: objectOnly || mode === 'object' ? mesh.objectId : elementKey,
  };
}

export function faceAtTriangle(mesh: PreviewMesh, triangleIndex: number): string | undefined {
  if (mesh.geometryKind === 'mesh') return undefined;
  return mesh.faces.find((face) => triangleIndex >= face.start && triangleIndex < face.start + face.count)?.elementKey;
}

export function referenceLabel(reference: GeometryReference): string {
  const instance = reference.instancePath ? `${reference.instancePath}/` : '';
  return `${instance}${reference.objectId}${reference.elementType === 'object' ? '' : ` · ${reference.elementKey}`}`;
}
