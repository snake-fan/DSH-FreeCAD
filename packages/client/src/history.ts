import type { ModelVersion } from '../../contracts/src/index.js';
import type { PublishedModel } from './turn-models.js';

/**
 * Recover a missing model card in its original response. Later manual saves and
 * conflict candidates update that working model; they never create extra cards.
 * Durable tool results retain their original identities for explicit history.
 */
export function historyModelsForTurn(
  currentTurn: number,
  toolModels: readonly PublishedModel[],
  versions: readonly ModelVersion[],
  representedVersions: ReadonlySet<string>,
): ModelVersion[] {
  if (!Number.isSafeInteger(currentTurn) || currentTurn < 0) return [];
  const identity = (model: Pick<ModelVersion, 'sessionId' | 'modelId'>) => JSON.stringify([model.sessionId, model.modelId]);
  const represented = new Set(toolModels.map(identity));
  for (const version of versions) if (representedVersions.has(version.versionId)) represented.add(identity(version));
  const models = new Map<string, ModelVersion>();
  const ordered = [...versions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.versionId.localeCompare(b.versionId));
  for (const version of ordered) {
    const key = identity(version);
    if (represented.has(key) || models.has(key)) continue;
    // A manual save has no independent place in the transcript. A model whose
    // original tool event was lost can still be recovered from its durable turn.
    if (version.source === 'manual' || version.publication === 'conflict') continue;
    if (!Number.isSafeInteger(version.presentationTurn) || version.presentationTurn! < 0) continue;
    models.set(key, version);
  }
  return [...models.values()].filter(version => version.presentationTurn === currentTurn);
}
