import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { durableWrite, syncDirectory } from './files.js';
import type { EditorRecord } from './store.js';

export interface EditorState {
  state: 'open' | 'closed' | 'error'; error?: string; pid?: number;
  revision?: number; dirty?: boolean; modelSha256?: string; baseVersionId?: string; lastCommandId?: string;
  lastCommandResult?: EditorReceipt;
}
export interface EditorReceipt {
  commandId: string; status: 'applied' | 'conflict' | 'error'; revision?: number;
  modelSha256?: string; versionId?: string; baseVersionId?: string; error?: string;
}
export async function readEditorState(editor: EditorRecord): Promise<EditorState | null> {
  let state: EditorState;
  try { state = JSON.parse(await readFile(join(editor.workspace, 'editor-state.json'), 'utf8')) as EditorState; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!['open', 'closed', 'error'].includes(state.state)
    || (state.revision !== undefined && (!Number.isSafeInteger(state.revision) || state.revision < 0))
    || (state.dirty !== undefined && typeof state.dirty !== 'boolean')
    || (state.modelSha256 !== undefined && !/^[a-f0-9]{64}$/.test(state.modelSha256))) throw new Error('Invalid FreeCAD editor state');
  if (typeof state.pid === 'number' && Number.isSafeInteger(state.pid) && state.pid > 0 && state.state !== 'closed') {
    try { process.kill(state.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') state.state = 'closed'; }
  }
  return state;
}
export function synchronizationIntent(versionId: string, expectedCurrentVersionId: string | null, expectedRevision: number,
  automatic: boolean, timeoutMs: number): NonNullable<EditorRecord['pendingSync']> {
  return { commandId: randomUUID(), versionId, expectedCurrentVersionId, expectedRevision, automatic,
    expiresAt: new Date(Date.now() + timeoutMs).toISOString() };
}
export async function sendEditorReplacement(editor: EditorRecord, bytes: Buffer, modelSha256: string): Promise<void> {
  const pending = editor.pendingSync!;
  const commands = join(editor.workspace, 'commands'), sourceDirectory = join(commands, pending.commandId);
  await mkdir(sourceDirectory, { recursive: true });
  const sourcePath = join(sourceDirectory, 'model.FCStd');
  await durableWrite(sourcePath, bytes);
  await syncDirectory(sourceDirectory);
  const stage = join(commands, `.${pending.commandId}.tmp`);
  await durableWrite(stage, JSON.stringify({ schemaVersion: 1, commandId: pending.commandId, action: 'replace',
    sourcePath, modelSha256, versionId: pending.versionId, expectedRevision: pending.expectedRevision,
    expectedModelSha256: editor.modelSha256, allowDiscardDirty: !pending.automatic, expiresAt: pending.expiresAt }));
  await rename(stage, join(commands, `${pending.commandId}.json`));
  await syncDirectory(commands);
}
export async function readEditorReceipt(editor: EditorRecord): Promise<EditorReceipt | null> {
  const pending = editor.pendingSync;
  if (!pending) return null;
  try {
    const receipt = JSON.parse(await readFile(join(editor.workspace, 'results', `${pending.commandId}.json`), 'utf8')) as EditorReceipt;
    if (receipt.commandId !== pending.commandId || !['applied', 'conflict', 'error'].includes(receipt.status)) throw new Error('Invalid FreeCAD editor synchronization receipt');
    return receipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // The GUI persists state before its acknowledgement. Recover an interrupted receipt write.
  const state = await readEditorState(editor);
  if (state?.lastCommandResult?.commandId === pending.commandId && state.lastCommandResult.status === 'applied'
    && (state.lastCommandResult.versionId ?? state.lastCommandResult.baseVersionId) === pending.versionId) {
    return state.lastCommandResult;
  }
  if (state?.lastCommandId === pending.commandId && state.baseVersionId === pending.versionId) {
    return { commandId: pending.commandId, status: 'applied', versionId: pending.versionId,
      revision: state.revision, modelSha256: state.modelSha256 };
  }
  return null;
}
export async function waitEditorReceipt(editor: EditorRecord): Promise<EditorReceipt | null> {
  do {
    const receipt = await readEditorReceipt(editor);
    if (receipt) return receipt;
    await delay(25);
  } while (Date.now() <= Date.parse(editor.pendingSync!.expiresAt));
  return readEditorReceipt(editor);
}
