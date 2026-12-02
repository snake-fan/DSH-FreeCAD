import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client';
import type { ReferenceInsert, TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { GeometryReference, PreviewScene } from '../../contracts/src/index.js';
import { ModelViewer } from '../../viewer/src/ModelViewer.js';
import { referenceLabel } from '../../viewer/src/selection.js';
import { modelAddress, parseModelAddress, parseReference, REFERENCE_SOURCE, referenceClipboard, selectionDiff, serializeReference } from './references.js';
import { modelTurnDefinition, type PublishedModel } from './turn-models.js';
import { validatePreview } from './preview.js';

const ID = 'dsh-freecad';
export const inject = ['slots', 'connection', 'sessions', 'conversation', 'uiConversation', 'sidebarRightTabs', 'sidebarRight', 'inputTriggers'];

interface SessionApi {
  id: string;
  preview(versionId: string, signal: AbortSignal): Promise<PreviewScene>;
  open(versionId: string): void;
  insert(reference: ReferenceInsert, span: TokenSpan): boolean;
}
interface ClientInjected { cad: SessionApi }
type TailProps = PropsRuntime<'conversation.chat.turnTail'> & ClientInjected;
type SidebarProps = PropsRuntime<'sidebar.right.pane.tab'> & ClientInjected;

type ComposerFace = Pick<TailProps, 'useInput' | 'inputActions'>;
interface ModelCardProps extends ComposerFace {
  cad: SessionApi;
  model: Pick<PublishedModel, 'versionId' | 'title'>;
  expanded?: boolean;
}

function ModelCard({ cad, model, expanded = false, useInput, inputActions }: ModelCardProps) {
  const [scene, setScene] = useState<PreviewScene | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const input = useInput((state) => state);
  const nativeReferences = input.occurrences.flatMap((occurrence) => {
    if (occurrence.source !== REFERENCE_SOURCE) return [];
    const reference = parseReference(occurrence.ref);
    return reference ? [reference] : [];
  });
  const selected = nativeReferences.filter((reference) => reference.versionId === model.versionId);

  useEffect(() => { setNotice(null); }, [input.draftRev]);

  useEffect(() => {
    const abort = new AbortController();
    setScene(null);
    setFailure(null);
    cad.preview(model.versionId, abort.signal).then((result) => {
      if (!abort.signal.aborted) setScene(result);
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) setFailure(error instanceof Error ? error.message : '模型预览加载失败');
    });
    return () => abort.abort();
  }, [cad, model.versionId, attempt]);

  const changeSelection = (next: GeometryReference[]) => {
    if (input.phase !== 'plain' && input.phase !== 'claimed') {
      setNotice('消息正在提交，请稍后再选择模型。');
      return;
    }
    const diff = selectionDiff(nativeReferences, next);
    if (diff.remove.length > 0) {
      // The published host API cannot remove a chip by occurrence identity. Do not
      // make the canvas look deselected while sending the old geometry reference.
      setNotice('当前 DSH 接口尚不支持插件自动移除引用。请先在输入框删除对应 FreeCAD 引用卡片，高亮会同步取消；正文和附件会保留。');
      return;
    }
    for (const reference of diff.add) {
      const ref = serializeReference(reference);
      const insertion = inputActions.captureInsertion();
      const applied = cad.insert({ source: REFERENCE_SOURCE, ref, label: referenceLabel(reference), clipboardText: referenceClipboard(ref) }, {
        ...insertion, start: insertion.end,
      });
      if (!applied) {
        setNotice('输入框状态已变化，未添加引用。请重新点选。');
        return;
      }
    }
    setNotice(null);
    inputActions.persistDraft();
  };

  return <section aria-label={model.title} style={{ margin: '10px 0', padding: 12, border: '1px solid #8996a344', borderRadius: 12 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 8 }}>
      <div><strong style={{ fontSize: 14 }}>{model.title}</strong><div style={{ fontSize: 11, opacity: 0.65, marginTop: 3 }}>FreeCAD · 固定版本 {model.versionId.slice(0, 8)}</div></div>
      {!expanded && <button type="button" onClick={() => cad.open(model.versionId)} style={{ cursor: 'pointer' }}>放大预览</button>}
    </div>
    {failure ? <div role="alert"><p>{failure}</p><button type="button" onClick={() => setAttempt((value) => value + 1)}>重试加载</button></div> : scene ?
      <ModelViewer scene={scene} selection={selected} onSelectionChange={changeSelection} selectionRemovalAvailable={false} height={expanded ? 'min(65vh, 650px)' : 300} /> :
      <p role="status" style={{ padding: 24 }}>正在加载模型…</p>}
    <p style={{ fontSize: 12, margin: '8px 0 0', opacity: 0.8 }}>{selected.length ? `已引用 ${selected.length} 个几何对象。输入修改要求后发送。` : '点选零件、面或边，添加到当前对话引用。'}</p>
    {notice && <p role="status" style={{ fontSize: 12, color: '#a96500', margin: '8px 0 0' }}>{notice}</p>}
  </section>;
}

function ModelTail(props: TailProps) {
  const source = props.turn.data.source('freecad');
  const data = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const models = data?.models.filter((model) => model.sessionId === props.cad.id) ?? [];
  if (!models.length) return null;
  return <div>{models.map((model) => <ModelCard key={model.versionId} model={model} cad={props.cad} useInput={props.useInput} inputActions={props.inputActions} />)}</div>;
}

function ModelSidebar(props: SidebarProps) {
  const { tab } = props.useTabInfo();
  const address = parseModelAddress(tab.navigation.address);
  if (!address || address.sessionId !== props.cad.id) return <p role="alert">模型地址与当前会话不匹配。</p>;
  return <div style={{ overflow: 'auto', height: '100%', padding: 12 }}><ModelCard expanded cad={props.cad} model={{ versionId: address.versionId, title: 'FreeCAD 模型' }} useInput={props.useInput} inputActions={props.inputActions} /></div>;
}

/** Browser entry, loaded by DSH's module loader with the host's React instance. */
export function apply(ctx: Context): void {
  // Host and browser have different Connection faces under the same Cordis key.
  const connection = ctx.connection as unknown as ConnectionHandle;
  const sessions = new Map<string, SessionApi>();
  const sessionApi = (sessionId: string): SessionApi => {
    const previous = sessions.get(sessionId);
    if (previous) return previous;
    const api: SessionApi = {
      id: sessionId,
      async preview(versionId, signal) {
        const response = await connection.rpc.call('/api', 'freecad/preview', { sessionId, versionId }, signal);
        if (!response.ok) throw new Error(response.error.message);
        return validatePreview(response.value, versionId);
      },
      open(versionId) { ctx.sidebarRight.openResource(modelAddress(sessionId, versionId)); },
      insert(reference, span) {
        const scope = ctx.sessions.scope(sessionId as SessionId);
        return scope ? ctx.conversation.input.for(scope).insertReference(reference, span) : false;
      },
    };
    sessions.set(sessionId, api);
    return api;
  };
  ctx.uiConversation.events.register(modelTurnDefinition);
  ctx.effect(() => ctx.inputTriggers.registerSource({
    trigger: '@',
    name: REFERENCE_SOURCE,
    showGroupTitle: false,
    candidates: async () => [],
    onPick: () => undefined,
    codec: {
      clipboardText: referenceClipboard,
      async serialize(value) {
        const reference = parseReference(value);
        if (!reference) throw new Error('FreeCAD 引用已失效，请重新点选模型');
        return `FreeCAD geometry reference (fixed model version): ${JSON.stringify(reference)}`;
      },
    },
    openReference(session, reference) {
      const parsed = parseReference(reference.ref);
      if (!parsed) return false;
      sessionApi(String(session.sessionId)).open(parsed.versionId);
      return true;
    },
  }));
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: ID,
    inject: (sessionId) => ({ cad: sessionApi(String(sessionId)) }),
  }, ModelTail));
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: ID,
    kind: 'freecad',
    patterns: ['dsh-resource://freecad/session/**'],
    canOpen: (address) => parseModelAddress(address) !== null,
    title: () => 'FreeCAD 模型',
    priority: 'extension',
  }));
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ID,
    inject: (sessionId) => ({ cad: sessionApi(String(sessionId)) }),
  }, ModelSidebar)));
  ctx.effect(() => () => { sessions.clear(); });
}
