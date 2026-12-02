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
import type { GeometryReference, ModelVersion, PreviewScene, ModelCapabilities, ModelExport } from '../../contracts/src/index.js';
import { ModelViewer } from '../../viewer/src/ModelViewer.js';
import { CadIcon, useCadStyles } from '../../viewer/src/ui.js';
import { referenceLabel } from '../../viewer/src/selection.js';
import { modelAddress, parseModelAddress, parseReference, REFERENCE_SOURCE, referenceClipboard, selectionDiff, serializeReference } from './references.js';
import { modelTurnDefinition, type PublishedModel } from './turn-models.js';
import { validatePreview } from './preview.js';
import { WorkspaceState } from './workspace.js';
import { historyModelsForTurn } from './history.js';
import { DrawingClient } from './drawings.js';
import { DrawingCard } from './DrawingCard.js';
import { PartDetails } from './PartDetails.js';
import { drawingAddress, parseDrawingAddress, drawingTurnDefinition, historyDrawingsForTurn } from './turn-drawings.js';

const ID = 'dsh-freecad';
const DRAWING_ID = 'dsh-freecad-drawing';
export const inject = ['slots', 'connection', 'sessions', 'conversation', 'uiConversation', 'sidebarRightTabs', 'sidebarRight', 'inputTriggers'];

interface SessionApi {
  id: string;
  preview(versionId: string, signal: AbortSignal): Promise<PreviewScene>;
  open(versionId: string): void;
  edit(versionId: string): Promise<void>;
  select(version: ModelVersion, expectedCurrentVersionId: string | null): Promise<void>;
  formats(): Promise<ModelCapabilities>;
  export(versionId: string, format: string): Promise<void>;
  workspace: WorkspaceState;
  drawings: DrawingClient;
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

export function ModelCard({ cad, model, expanded = false, useInput, inputActions }: ModelCardProps) {
  useCadStyles();
  const [scene, setScene] = useState<PreviewScene | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportFormats, setExportFormats] = useState<string[] | null>(null);
  const [exportFormat, setExportFormat] = useState('fcstd');
  const [choice, setChoice] = useState<{ version: ModelVersion; expected: string | null } | null>(null);
  const history = useSyncExternalStore(cad.workspace.subscribe, cad.workspace.getSnapshot, cad.workspace.getSnapshot);
  const version = history.versions.find(item => item.versionId === model.versionId);
  const title = version?.title ?? model.title;
  const assembly = version?.inspection.kind === 'assembly' ? version.inspection.assembly : undefined;
  const partDesign = version?.inspection.partDesign;
  const unresolved = version && history.versions.some(item => item.modelId === version.modelId && item.publication === 'conflict' && !item.conflictResolved);
  const canResolve = version && unresolved && (version.isCurrent || (version.publication === 'conflict' && !version.conflictResolved));
  const editorError = history.editors.find(editor => editor.baseVersionId === model.versionId && editor.lastError)?.lastError;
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
      setNotice('请先在输入框删除对应的模型引用，再选择新对象。高亮会随引用同步更新。');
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

  return <section aria-label={title} className="fc-ui fc-card" data-expanded={expanded}>
    <div className="fc-header">
      <div className="fc-heading">
        <span className="fc-model-icon"><CadIcon name="cube" size={21} /></span>
        <div>
          <strong className="fc-title">{title}</strong>
          <div className="fc-meta">
            <span>{assembly ? `装配 · ${assembly.instances.length} 个零件 · ${assembly.solver.status === 'solved' && assembly.solver.code === 0 ? '已求解' : '求解需检查'}` : version?.source === 'manual' ? '人工保存' : version?.source === 'import' ? '导入模型' : partDesign ? '参数化模型' : 'FreeCAD'}</span>
            <span aria-hidden="true">·</span>
            <span>固定版本 <span className="fc-version">{model.versionId.slice(0, 8)}</span></span>
            {version?.isCurrent && <span className="fc-current">当前版本</span>}
          </div>
        </div>
      </div>
      <div className="fc-actions">
        <button className="fc-button" type="button" disabled={openingEditor} onClick={() => {
          setOpeningEditor(true); setNotice(null);
          void cad.edit(model.versionId).then(() => setNotice('已打开独立的 FreeCAD 编辑窗口。保存后将自动同步为新版本。')).catch((error: unknown) => setNotice(error instanceof Error ? error.message : '编辑窗口打开失败')).finally(() => setOpeningEditor(false));
        }}><CadIcon name={openingEditor ? 'spinner' : 'edit'} />{openingEditor ? '正在打开…' : '在 FreeCAD 中编辑'}</button>
        {!expanded && <button className="fc-button" type="button" onClick={() => cad.open(model.versionId)}><CadIcon name="expand" />放大预览</button>}
        <button className="fc-button" type="button" aria-expanded={Boolean(exportFormats)} disabled={exporting} onClick={() => {
          if (exportFormats) { setExportFormats(null); return; }
          setExporting(true); setNotice(null);
          const known = version?.inspection.capabilities?.exportFormats;
          void (known ? Promise.resolve(known) : cad.formats().then(value => value.exportFormats)).then(formats => {
            setExportFormats(formats); setExportFormat(formats.includes('fcstd') ? 'fcstd' : formats[0] ?? '');
          }).catch((error: unknown) => setNotice(error instanceof Error ? error.message : '无法读取导出格式')).finally(() => setExporting(false));
        }}><CadIcon name={exporting ? 'spinner' : 'download'} />{exporting ? '正在处理…' : '导出'}<CadIcon name="chevron" size={12} /></button>
      </div>
    </div>
    {exportFormats && <div role="group" aria-label="导出此模型版本" className="fc-export">
      <span className="fc-export-caption">下载此固定版本</span>
      <span className="fc-select-wrap">
        <select className="fc-select" aria-label="导出格式" value={exportFormat} disabled={exporting} onChange={event => setExportFormat(event.target.value)}>
          {exportFormats.map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}
        </select><CadIcon name="chevron" size={13} />
      </span>
      <button className="fc-button fc-button--primary" type="button" disabled={exporting || !exportFormat} onClick={() => {
        setExporting(true); setNotice(null);
        void cad.export(model.versionId, exportFormat).then(() => { setNotice('已生成此版本的导出文件并开始下载。'); setExportFormats(null); })
          .catch((error: unknown) => setNotice(error instanceof Error ? error.message : '导出失败')).finally(() => setExporting(false));
      }}><CadIcon name={exporting ? 'spinner' : 'download'} size={14} />{exporting ? '正在导出…' : '下载文件'}</button>
      <button className="fc-button fc-button--quiet" type="button" disabled={exporting} onClick={() => setExportFormats(null)}>取消</button>
    </div>}
    {failure ? <div role="alert" className="fc-state fc-state--error"><CadIcon name="alert" size={26} /><p>{failure}</p><button className="fc-button fc-button--outline" type="button" onClick={() => setAttempt((value) => value + 1)}>重试加载</button></div> : scene ?
      <ModelViewer scene={scene} selection={selected} onSelectionChange={changeSelection} selectionRemovalAvailable={false} height={expanded ? 'min(65vh, 650px)' : 320} /> :
      <div role="status" className="fc-state"><CadIcon name="spinner" size={24} /><p>正在加载模型…</p></div>}
    {partDesign && <PartDetails key={model.versionId} design={partDesign} />}
    <p className="fc-footer" data-selected={selected.length > 0}><CadIcon name={selected.length ? 'check' : 'cursor'} size={14} />{selected.length ? `已引用 ${selected.length} 个几何对象。输入修改要求后发送。` : '点选零件、面或边，添加到当前对话引用。'}</p>
    {canResolve && <div className="fc-conflict">
      <span>有并发修改，选择接下来使用的版本。</span>
      <button className="fc-button fc-button--outline" type="button" disabled={choosing}
        onClick={() => setChoice({ version, expected: history.versions.find(item => item.modelId === version.modelId && item.isCurrent)?.versionId ?? null })}>
        {version.isCurrent ? '保留此版本' : '使用这个版本'}
      </button>
    </div>}
    {choice && <div role="group" aria-label="选择后续工作版本" className="fc-conflict">
      <span>继续使用这个版本？其他版本仍保留。</span>
      <div className="fc-actions"><button className="fc-button fc-button--primary" type="button" disabled={choosing} onClick={() => {
        setChoosing(true); setNotice(null);
        void cad.select(choice.version, choice.expected).then(() => setChoice(null))
          .catch((error: unknown) => setNotice(error instanceof Error ? error.message : '版本选择失败'))
          .finally(() => setChoosing(false));
      }}>确认使用此版本</button>
      <button className="fc-button fc-button--quiet" type="button" disabled={choosing} onClick={() => setChoice(null)}>取消</button></div>
    </div>}
    {editorError && <p role="alert" className="fc-message fc-message--error"><CadIcon name="alert" size={14} />人工保存未同步：{editorError}</p>}
    {notice && <p role="status" className="fc-message"><CadIcon name="info" size={14} />{notice}</p>}
  </section>;
}

function ModelTail(props: TailProps) {
  const source = props.turn.data.source('freecad');
  const data = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const models = data?.models.filter((model) => model.sessionId === props.cad.id) ?? [];
  const snapshot = useSyncExternalStore(props.cad.workspace.subscribe, props.cad.workspace.getSnapshot, props.cad.workspace.getSnapshot);
  const versionKeys = models.map((model) => model.versionId).join('\n');
  useEffect(() => { props.cad.workspace.markRepresented(versionKeys ? versionKeys.split('\n') : []); }, [props.cad, versionKeys]);
  const additional = historyModelsForTurn(props.turn.turn, models, snapshot.versions, snapshot.representedVersions);
  if (!models.length && !additional.length) return null;
  return <div>{[...models, ...additional].map((model) => <ModelCard key={model.versionId} model={model} cad={props.cad} useInput={props.useInput} inputActions={props.inputActions} />)}</div>;
}

function ModelSidebar(props: SidebarProps) {
  const { tab } = props.useTabInfo();
  const address = parseModelAddress(tab.navigation.address);
  if (!address || address.sessionId !== props.cad.id) return <p role="alert">模型地址与当前会话不匹配。</p>;
  return <div className="fc-sidebar"><ModelCard expanded cad={props.cad} model={{ versionId: address.versionId, title: 'FreeCAD 模型' }} useInput={props.useInput} inputActions={props.inputActions} /></div>;
}

function DrawingTail(props: TailProps) {
  const source = props.turn.data.source('freecadDrawing');
  const data = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const drawings = data?.drawings.filter(drawing => drawing.sessionId === props.cad.id) ?? [];
  const snapshot = useSyncExternalStore(props.cad.drawings.subscribe, props.cad.drawings.getSnapshot, props.cad.drawings.getSnapshot);
  const keys = drawings.map(drawing => drawing.drawingId).join('\n');
  useEffect(() => { props.cad.drawings.markRepresented(keys ? keys.split('\n') : []); }, [props.cad, keys]);
  const additional = historyDrawingsForTurn(props.turn.turn, drawings, snapshot.records, snapshot.represented);
  if (!drawings.length && !additional.length) return null;
  return <div>{[...drawings, ...additional].map(drawing => <DrawingCard key={drawing.drawingId} drawing={drawing} drawings={props.cad.drawings} />)}</div>;
}

function DrawingSidebar(props: SidebarProps) {
  const { tab } = props.useTabInfo();
  const address = parseDrawingAddress(tab.navigation.address);
  if (!address || address.sessionId !== props.cad.id) return <p role="alert">工程图地址与当前会话不匹配。</p>;
  return <div className="fc-sidebar"><DrawingCard expanded drawings={props.cad.drawings} drawing={{ drawingId: address.drawingId, title: 'FreeCAD 工程图' }} /></div>;
}

/** Browser entry, loaded by DSH's module loader with the host's React instance. */
export function apply(ctx: Context): void {
  // Host and browser have different Connection faces under the same Cordis key.
  const connection = ctx.connection as unknown as ConnectionHandle;
  const sessions = new Map<string, SessionApi>();
  const sessionApi = (sessionId: string): SessionApi => {
    const previous = sessions.get(sessionId);
    if (previous) return previous;
    const request = async (endpoint: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
      const response = await connection.rpc.call('/api', endpoint, payload, signal);
      if (!response.ok) throw new Error(response.error.message);
      return response.value;
    };
    const workspace = new WorkspaceState(sessionId, request);
    const api: SessionApi = {
      id: sessionId,
      workspace,
      drawings: new DrawingClient(sessionId, request, drawingId => ctx.sidebarRight.openResource(drawingAddress(sessionId, drawingId)),
        versionId => ctx.sidebarRight.openResource(modelAddress(sessionId, versionId))),
      async formats() { return await request('freecad/formats', {}) as ModelCapabilities; },
      async export(versionId, format) {
        const result = await request('freecad/export', { sessionId, versionId, format }) as ModelExport;
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        let offset = 0;
        let mimeType = 'application/octet-stream';
        while (offset < result.byteLength) {
          const chunk = await request('freecad/export-chunk', { sessionId, exportId: result.exportId, offset }) as {
            data: string; offset: number; total: number; eof: boolean; fileName: string; mimeType: string;
          };
          if (chunk.offset !== offset || chunk.total !== result.byteLength || chunk.fileName !== result.fileName) throw new Error('导出文件身份发生变化，请重新导出');
          const bytes = Uint8Array.from(atob(chunk.data), character => character.charCodeAt(0));
          if (!bytes.length || bytes.length > 65536 || offset + bytes.length > result.byteLength) throw new Error('导出文件数据不完整');
          chunks.push(bytes); offset += bytes.length; mimeType = chunk.mimeType;
          if (chunk.eof !== (offset === result.byteLength)) throw new Error('导出文件长度不一致');
        }
        const blob = new Blob(chunks, { type: mimeType });
        if (crypto.subtle) {
          const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())), n => n.toString(16).padStart(2, '0')).join('');
          if (hash !== result.sha256) throw new Error('导出文件校验失败');
        }
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a'); link.href = url; link.download = result.fileName;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      },
      async edit(versionId) { await request('freecad/open-editor', { sessionId, versionId }); await workspace.refresh(); },
      async select(version, expectedCurrentVersionId) { await request('freecad/select-current', { sessionId, versionId: version.versionId, expectedCurrentVersionId }); await workspace.refresh(); },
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
  ctx.uiConversation.events.register(drawingTurnDefinition);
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
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: DRAWING_ID,
    inject: (sessionId) => ({ cad: sessionApi(String(sessionId)) }),
  }, DrawingTail));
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
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: DRAWING_ID, kind: 'freecad-drawing', patterns: ['dsh-resource://freecad/drawing/**'],
    canOpen: address => parseDrawingAddress(address) !== null, title: () => 'FreeCAD 工程图', priority: 'extension',
  }));
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: DRAWING_ID,
    inject: (sessionId) => ({ cad: sessionApi(String(sessionId)) }),
  }, DrawingSidebar)));
  ctx.effect(() => () => { for (const session of sessions.values()) { session.workspace.dispose(); session.drawings.dispose(); } sessions.clear(); });
}
