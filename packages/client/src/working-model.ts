import type { ModelVersion } from '../../contracts/src/index.js';
import type { PublishedModel } from './turn-models.js';

/** A conversation keeps its original result identity; its normal view follows the working file. */
export function displayedVersion(
  model: { versionId: string; modelId?: string },
  versions: readonly ModelVersion[],
  snapshot = false,
): ModelVersion | undefined {
  const original = versions.find(version => version.versionId === model.versionId);
  if (snapshot) return original;
  const modelId = model.modelId ?? original?.modelId;
  return versions.find(version => version.modelId === modelId && version.isCurrent) ?? original;
}

/** Several tools may publish revisions during one response. Render one working model. */
export function workingModelsForTurn(models: readonly PublishedModel[]): PublishedModel[] {
  const result = new Map<string, PublishedModel>();
  for (const model of models) result.set(JSON.stringify([model.sessionId, model.modelId]), model);
  return [...result.values()];
}

export function workingModelAddress(sessionId: string, modelId: string): string {
  return `dsh-resource://freecad/session/${encodeURIComponent(sessionId)}/model/${encodeURIComponent(modelId)}`;
}

export function parseWorkingModelAddress(address: string): { sessionId: string; modelId: string } | null {
  const match = /^dsh-resource:\/\/freecad\/session\/([^/?#]+)\/model\/([^/?#]+)$/.exec(address);
  if (!match) return null;
  try { return { sessionId: decodeURIComponent(match[1]!), modelId: decodeURIComponent(match[2]!) }; }
  catch { return null; }
}
