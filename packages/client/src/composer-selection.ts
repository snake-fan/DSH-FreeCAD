import type { DraftInput, DraftSnapshot, InputActions, InputState, ReferenceInsert, TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { GeometryReference } from '../../contracts/src/index.js';
import { referenceKey, referenceLabel } from '../../viewer/src/selection.js';
import { parseReference, REFERENCE_SOURCE, referenceClipboard, serializeReference } from './references.js';

export interface ComposerSelectionPort {
  readInput(): InputState;
  readDraft(actions: InputActions): Promise<DraftInput>;
  insert(reference: ReferenceInsert, span: TokenSpan): boolean;
}
export interface SelectionUpdateResult { ok: boolean; message?: string }
interface Removal { occurrenceId: number; start: number; end: number }
export interface ReferenceEditPlan { removals: Removal[]; additions: GeometryReference[] }

const stale = '输入框内容已变化，未继续修改引用。请重新点选。';
const locked = '消息正在提交，请稍后再选择模型。';
function editable(input: InputState): boolean { return input.phase === 'plain' || input.phase === 'claimed'; }
function reject(): never { throw new Error(stale); }

/** Translate only a verified semantic snapshot, never clipboard offsets on their own. */
export function planReferenceEdit(input: InputState, draftInput: DraftInput, next: readonly GeometryReference[]): ReferenceEditPlan {
  const draft: DraftSnapshot = typeof draftInput === 'string' ? { text: draftInput, references: [] } : draftInput;
  if (!draft || draft.text !== input.draft || !Array.isArray(draft.references)
    || draft.references.length !== input.occurrences.length) reject();
  for (let index = 0; index < input.occurrences.length; index++) {
    const occurrence = input.occurrences[index], reference = draft.references[index];
    if (!reference || reference.source !== occurrence.source || reference.ref !== occurrence.ref
      || reference.offset !== occurrence.offset || reference.length !== occurrence.length
      || reference.clipboardText !== occurrence.clipboardText || reference.label !== occurrence.label
      || reference.appearance !== occurrence.appearance || Boolean(reference.invalid) !== Boolean(occurrence.invalid)) reject();
  }
  const command = draft.command?.token.trimEnd();
  if (command !== input.claim?.token.trimEnd()) reject();
  const atoms: Array<{ offset: number; length: number; occurrenceId?: number }> = [];
  if (command !== undefined) {
    if (!command || !draft.text.startsWith(command)) reject();
    atoms.push({ offset: 0, length: command.length });
  }
  for (const occurrence of input.occurrences) {
    if (occurrence.length !== occurrence.clipboardText.length
      || draft.text.slice(occurrence.offset, occurrence.offset + occurrence.length) !== occurrence.clipboardText) reject();
    atoms.push({ offset: occurrence.offset, length: occurrence.length, occurrenceId: occurrence.occurrenceId });
  }
  if (draft.quotes !== undefined && !Array.isArray(draft.quotes)) reject();
  for (const quote of draft.quotes ?? []) atoms.push({ offset: quote.offset, length: quote.length });
  atoms.sort((a, b) => a.offset - b.offset);
  let previousEnd = 0, compression = 0;
  const spans = new Map<number, Removal>();
  for (const atom of atoms) {
    if (!Number.isSafeInteger(atom.offset) || !Number.isSafeInteger(atom.length) || atom.length < 1
      || atom.offset < previousEnd || atom.offset + atom.length > draft.text.length) reject();
    if (atom.occurrenceId !== undefined) spans.set(atom.occurrenceId, {
      occurrenceId: atom.occurrenceId, start: atom.offset - compression, end: atom.offset - compression + 1,
    });
    previousEnd = atom.offset + atom.length;
    compression += atom.length - 1;
  }
  const wanted = new Map(next.map(reference => [referenceKey(reference), reference]));
  const retained = new Set<string>();
  const removals: Removal[] = [];
  for (const occurrence of input.occurrences) {
    if (occurrence.source !== REFERENCE_SOURCE) continue;
    const reference = parseReference(occurrence.ref);
    // Unrecognized owner data is never treated as a geometry selection.
    if (!reference) continue;
    const key = referenceKey(reference);
    if (wanted.has(key)) retained.add(key);
    else removals.push(spans.get(occurrence.occurrenceId) ?? reject());
  }
  return {
    removals: removals.sort((a, b) => b.start - a.start),
    additions: [...wanted].filter(([key]) => !retained.has(key)).map(([, reference]) => reference),
  };
}

/** Every mutation uses the host's public, revision-guarded editor actions. */
export async function updateComposerSelection(
  port: ComposerSelectionPort, next: readonly GeometryReference[], expectedDraftRev: number, actions: InputActions,
): Promise<SelectionUpdateResult> {
  try {
    const initial = port.readInput();
    if (!editable(initial)) return { ok: false, message: locked };
    if (initial.draftRev !== expectedDraftRev) return { ok: false, message: stale };
    const draft = await port.readDraft(actions);
    const current = port.readInput();
    if (!editable(current)) return { ok: false, message: locked };
    if (current.draftRev !== expectedDraftRev) return { ok: false, message: stale };
    const plan = planReferenceEdit(current, draft, next);
    let revision = expectedDraftRev;
    for (const removal of plan.removals) {
      const before = port.readInput();
      if (!editable(before) || before.draftRev !== revision) return { ok: false, message: stale };
      if (!actions.insertText('', { start: removal.start, end: removal.end, draftRev: revision })) return { ok: false, message: stale };
      const after = port.readInput();
      if (after.draftRev !== revision + 1 || after.occurrences.some(item => item.occurrenceId === removal.occurrenceId)) return { ok: false, message: stale };
      revision = after.draftRev;
    }
    for (const reference of plan.additions) {
      const before = port.readInput();
      if (!editable(before) || before.draftRev !== revision) return { ok: false, message: stale };
      const span = actions.captureInsertion();
      if (span.draftRev !== revision) return { ok: false, message: stale };
      const ref = serializeReference(reference);
      if (!port.insert({ source: REFERENCE_SOURCE, ref, label: referenceLabel(reference), clipboardText: referenceClipboard(ref) }, {
        start: span.end, end: span.end, draftRev: revision,
      })) return { ok: false, message: stale };
      const after = port.readInput();
      if (after.draftRev !== revision + 1) return { ok: false, message: stale };
      revision = after.draftRev;
    }
    actions.persistDraft();
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '引用更新失败，请重新点选。' };
  }
}
