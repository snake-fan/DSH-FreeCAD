import { useLayoutEffect, useState } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ConversationStore, DraftInput, InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { GeometryReference } from '../../contracts/src/index.js';
import { updateComposerSelection, type SelectionUpdateResult } from './composer-selection.js';

interface Pending { ticket: number; resolve(draft: DraftInput): void; reject(error: Error): void }
interface Reader { request(ticket: number): void; pending: Pending[] }
const unavailable = '当前会话的引用编辑器尚未就绪，请稍后重新点选。';

/** A read-only observer of the host's public semantic ConversationStore seat. */
export class ComposerDraftBridge {
  private readers = new Map<string, Reader>();
  private ticket = 0;

  bind(sessionId: string, request: Reader['request']): () => void {
    const reader: Reader = { request, pending: [] };
    this.readers.set(sessionId, reader);
    return () => {
      if (this.readers.get(sessionId) === reader) this.readers.delete(sessionId);
      for (const pending of reader.pending.splice(0)) pending.reject(new Error(unavailable));
    };
  }
  publish(sessionId: string, draft: DraftInput, ticket: number): void {
    const reader = this.readers.get(sessionId);
    if (!reader) return;
    const ready = reader.pending.filter(item => item.ticket <= ticket);
    reader.pending = reader.pending.filter(item => item.ticket > ticket);
    for (const pending of ready) pending.resolve(draft);
  }
  read(sessionId: string, actions: InputActions): Promise<DraftInput> {
    const reader = this.readers.get(sessionId);
    if (!reader) return Promise.reject(new Error(unavailable));
    // persistDraft writes the complete semantic document to the shared store.
    // An explicit React render reads it even when store notifications use rAF.
    actions.persistDraft();
    const ticket = ++this.ticket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reader.pending = reader.pending.filter(item => item.ticket !== ticket);
        reject(new Error(unavailable));
      }, 2000);
      reader.pending.push({ ticket,
        resolve: draft => { clearTimeout(timer); resolve(draft); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      reader.request(ticket);
    });
  }
}

type ObserverProps = PropsRuntime<'conversation.input.dock'> & PropsStore<ConversationStore> & { bridge: ComposerDraftBridge; cadSessionId: string };
export function ComposerDraftObserver({ cadSessionId: sessionId, useStore, bridge }: ObserverProps) {
  const draft = useStore(value => value.draft);
  const [ticket, request] = useState(0);
  useLayoutEffect(() => bridge.bind(String(sessionId), request), [bridge, sessionId]);
  useLayoutEffect(() => bridge.publish(String(sessionId), draft, ticket), [bridge, sessionId, draft, ticket]);
  return null;
}

export interface ComposerSelection {
  update(sessionId: string, next: readonly GeometryReference[], expectedDraftRev: number, actions: InputActions): Promise<SelectionUpdateResult>;
}

/** Reuse the official session store through its documented shared handle contract. */
export function installComposerSelection(ctx: Context): ComposerSelection {
  const bridge = new ComposerDraftBridge();
  ctx.slots.inject('conversation.input.dock', () => {
    const store = ctx.slots.entriesOfSlot('conversation.session')[0]?.store;
    if (!store || typeof store === 'function') return () => {};
    return ctx.slots.register({
      name: 'conversation.input.dock', id: 'dsh-freecad-draft-observer', store: store as ConversationStore,
      inject: sessionId => ({ bridge, cadSessionId: String(sessionId) }),
    }, ComposerDraftObserver);
  });
  return {
    async update(sessionId, next, expectedDraftRev, actions) {
      const scope = ctx.sessions.scope(sessionId as SessionId);
      if (!scope) return { ok: false, message: unavailable };
      const input = ctx.conversation.input.for(scope);
      return updateComposerSelection({
        readInput: () => input.state.getSnapshot(),
        readDraft: inputActions => bridge.read(sessionId, inputActions),
        insert: (reference, span) => input.insertReference(reference, span),
      }, next, expectedDraftRev, actions);
    },
  };
}
