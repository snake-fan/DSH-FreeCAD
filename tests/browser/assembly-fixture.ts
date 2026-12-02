import type { PreviewMesh, PreviewScene, Vector3Tuple } from '../../packages/contracts/src/index.js';

/** UI-only fixture: repeat real CAD geometry at two world-space placements.
 * Native Assembly solver correctness is covered by separate FreeCAD tests. */
export function repeatedPartPreview(source: PreviewScene): PreviewScene {
  const original = source.meshes[0];
  const placements: { path: string; point: (point: Vector3Tuple) => Vector3Tuple }[] = [
    { path: 'Assembly/Left', point: ([x, y, z]) => [x - 55, y - 15, z] },
    { path: 'Assembly/Right', point: ([x, y, z]) => [60 - y, x - 20, z] },
  ];
  const meshes: PreviewMesh[] = placements.map(({ path, point }) => {
    const positions: number[] = [];
    for (let i = 0; i < original.positions.length; i += 3) positions.push(...point(original.positions.slice(i, i + 3) as Vector3Tuple));
    return { ...original, instancePath: path, label: path.endsWith('Left') ? '左侧支架' : '右侧支架', positions,
      edges: original.edges.map(edge => ({ ...edge, points: edge.points.map(point) })) };
  });
  const min: Vector3Tuple = [Infinity, Infinity, Infinity], max: Vector3Tuple = [-Infinity, -Infinity, -Infinity];
  for (const mesh of meshes) for (let i = 0; i < mesh.positions.length; i++) {
    min[i % 3] = Math.min(min[i % 3], mesh.positions[i]); max[i % 3] = Math.max(max[i % 3], mesh.positions[i]);
  }
  return { ...source, modelId: 'assembly-ui-fixture', versionId: 'assembly-ui-version', bounds: { min, max }, meshes };
}
