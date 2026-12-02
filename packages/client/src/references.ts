import type { GeometryReference } from '../../contracts/src/index.js';
import { referenceKey, referenceLabel } from '../../viewer/src/selection.js';

export const REFERENCE_SOURCE = 'freecad';

export function parseReference(value: string): GeometryReference | null {
  if (value.length > 8192) return null;
  try {
    const data: unknown = JSON.parse(value);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const ref = data as Record<string, unknown>;
    if (!['modelId', 'versionId', 'objectId', 'elementKey'].every((key) => typeof ref[key] === 'string' && ref[key].length > 0)) return null;
    if (!['object', 'face', 'edge'].includes(String(ref.elementType))) return null;
    if (ref.instancePath !== undefined && (typeof ref.instancePath !== 'string' || !ref.instancePath.trim())) return null;
    return {
      modelId: ref.modelId as string,
      versionId: ref.versionId as string,
      objectId: ref.objectId as string,
      elementKey: ref.elementKey as string,
      elementType: ref.elementType as GeometryReference['elementType'],
      ...(ref.instancePath ? { instancePath: ref.instancePath as string } : {}),
    };
  } catch { return null; }
}

export function serializeReference(ref: GeometryReference): string {
  return JSON.stringify(ref);
}

export function referenceClipboard(value: string): string {
  const ref = parseReference(value);
  if (!ref) throw new Error('FreeCAD 几何引用格式无效');
  return `@FreeCAD[${referenceLabel(ref)}; version=${ref.versionId}]`;
}

/** Diff native chips before changing the canvas, so stale references never become invisible. */
export function selectionDiff(current: readonly GeometryReference[], next: readonly GeometryReference[]) {
  const before = new Set(current.map(referenceKey));
  const after = new Set(next.map(referenceKey));
  return {
    remove: current.filter((ref) => !after.has(referenceKey(ref))),
    add: next.filter((ref) => !before.has(referenceKey(ref))),
  };
}

export function modelAddress(sessionId: string, versionId: string): string {
  return `dsh-resource://freecad/session/${encodeURIComponent(sessionId)}/${encodeURIComponent(versionId)}`;
}

export function parseModelAddress(address: string): { sessionId: string; versionId: string } | null {
  try {
    const match = /^dsh-resource:\/\/freecad\/session\/([^/]+)\/([^/?#]+)$/.exec(address);
    if (!match) return null;
    return { sessionId: decodeURIComponent(match[1]), versionId: decodeURIComponent(match[2]) };
  } catch { return null; }
}
