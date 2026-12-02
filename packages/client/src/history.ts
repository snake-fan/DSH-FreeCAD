import type { ModelVersion } from '../../contracts/src/index.js';
import type { PublishedModel } from './turn-models.js';

/**
 * Extra version cards owned by one historical Turn. Tool-result cards remain
 * authoritative; this only restores manual/recovered publications beside them.
 * The persisted turn takes precedence over ancestry, which is a legacy fallback.
 */
export function historyModelsForTurn(
  currentTurn: number,
  toolModels: readonly PublishedModel[],
  versions: readonly ModelVersion[],
  representedVersions: ReadonlySet<string>,
): ModelVersion[] {
  if (!Number.isSafeInteger(currentTurn) || currentTurn < 0) return [];
  const existing = new Set([...representedVersions, ...toolModels.map(model => model.versionId)]);
  const byId = new Map<string, ModelVersion>();
  for (const version of versions) if (!byId.has(version.versionId)) byId.set(version.versionId, version);
  const localTools = new Map(toolModels.map(model => [model.versionId, model]));

  const belongsToTurn = (version: ModelVersion): boolean => {
    if (version.presentationTurn !== undefined) {
      return Number.isSafeInteger(version.presentationTurn) && version.presentationTurn === currentTurn;
    }
    // An Agent result without a durable turn cannot be assigned merely because
    // one of its ancestors is visible. Its actual tool result may be elsewhere.
    if (version.source !== 'manual') return false;
    const visited = new Set([version.versionId]);
    let parentId = version.parentVersionId;
    while (parentId) {
      if (visited.has(parentId)) return false;
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent || parent.modelId !== version.modelId || parent.sessionId !== version.sessionId) return false;
      if (parent.source === 'agent') {
        const card = localTools.get(parent.versionId);
        return Boolean(card && card.modelId === version.modelId && card.sessionId === version.sessionId);
      }
      parentId = parent.parentVersionId;
    }
    return false;
  };

  return [...byId.values()]
    .filter(version => !existing.has(version.versionId) && belongsToTurn(version))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.versionId.localeCompare(b.versionId));
}
