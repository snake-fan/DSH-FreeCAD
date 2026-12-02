import type { PreviewScene } from '../../contracts/src/index.js';

const finiteArray = (value: unknown): value is number[] => Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item));
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function validatePreview(value: unknown, versionId: string): PreviewScene {
  if (!record(value) || value.schemaVersion !== 1 || value.versionId !== versionId || typeof value.modelId !== 'string' || value.units !== 'mm' || !Array.isArray(value.meshes)) throw new Error('模型预览版本或格式不匹配');
  if (!record(value.bounds) || !finiteArray(value.bounds.min) || !finiteArray(value.bounds.max) || value.bounds.min.length !== 3 || value.bounds.max.length !== 3) throw new Error('模型边界数据无效');
  if (value.bounds.min.some((coordinate, axis) => coordinate > (value.bounds as { max: number[] }).max[axis])) throw new Error('模型边界范围无效');
  const identities = new Set<string>();
  for (const mesh of value.meshes) {
    if (!record(mesh) || typeof mesh.objectId !== 'string' || typeof mesh.label !== 'string' || !finiteArray(mesh.positions) || mesh.positions.length % 3 !== 0 || !finiteArray(mesh.indices) || mesh.indices.length % 3 !== 0 || !Array.isArray(mesh.faces) || !Array.isArray(mesh.edges)) throw new Error('模型网格数据不完整');
    if (!mesh.objectId.trim() || (mesh.instancePath !== undefined && (typeof mesh.instancePath !== 'string' || !mesh.instancePath.trim()))) throw new Error('模型实例身份无效');
    // Repeated parts may share their source object's name, but each occurrence
    // must have a distinct path. Otherwise picking/highlighting is ambiguous.
    const identity = JSON.stringify([mesh.objectId, mesh.instancePath ?? null]);
    if (identities.has(identity)) throw new Error('模型包含重复的实例身份');
    identities.add(identity);
    if (!mesh.indices.every((index) => Number.isInteger(index) && index >= 0 && index < (mesh.positions as number[]).length / 3)) throw new Error('模型网格索引越界');
    for (const face of mesh.faces) {
      if (!record(face) || typeof face.elementKey !== 'string' || !Number.isInteger(face.start) || !Number.isInteger(face.count) || Number(face.start) < 0 || Number(face.count) < 0 || Number(face.start) + Number(face.count) > mesh.indices.length / 3) throw new Error('模型面映射无效');
    }
    for (const edge of mesh.edges) {
      if (!record(edge) || typeof edge.elementKey !== 'string' || !Array.isArray(edge.points) || !edge.points.every((point) => finiteArray(point) && point.length === 3)) throw new Error('模型边映射无效');
    }
  }
  return value as unknown as PreviewScene;
}
