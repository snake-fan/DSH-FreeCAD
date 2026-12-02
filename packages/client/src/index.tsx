import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client';
import type { InputActions, ReferenceInsert, TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { GeometryReference, ModelVersion, PreviewScene, ModelCapabilities, ModelExport } from '../../contracts/src/index.js';
import { ModelViewer, type ModelViewState } from '../../viewer/src/ModelViewer.js';
import { CadIcon, useCadStyles } from '../../viewer/src/ui.js';
import { modelAddress, parseModelAddress, parseReference, REFERENCE_SOURCE, referenceClipboard } from './references.js';
import { modelTurnDefinition, type PublishedModel } from './turn-models.js';
import { PreviewCache } from './preview-cache.js';
import { usePreviewVisibility } from './preview-visibility.js';
import { WorkspaceState } from './workspace.js';
import { historyModelsForTurn } from './history.js';
import { displayedVersion, parseWorkingModelAddress, workingModelAddress, workingModelsForTurn } from './working-model.js';
import { installComposerSelection } from './composer-draft.js';
import type { SelectionUpdateResult } from './composer-selection.js';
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
  open(versionId: string, working?: boolean, modelId?: string): void;
  edit(versionId: string): Promise<void>;
  select(version: ModelVersion, expectedCurrentVersionId: string | null, expectedEditorRevision?: number): Promise<void>;
  formats(): Promise<ModelCapabilities>;
  export(versionId: string, format: string): Promise<void>;
  workspace: WorkspaceState;
  drawings: DrawingClient;
  insert(reference: ReferenceInsert, span: TokenSpan): boolean;
  updateSelection(next: readonly GeometryReference[], expectedDraftRev: number, actions: InputActions): Promise<SelectionUpdateResult>;
}
interface ClientInjected { cad: SessionApi }
type TailProps = PropsRuntime<'conversation.chat.turnTail'> & ClientInjected;
type SidebarProps = PropsRuntime<'sidebar.right.pane.tab'> & ClientInjected;

type ComposerFace = Pick<TailProps, 'useInput' | 'inputActions'>;
interface ModelCardProps extends ComposerFace {
  cad: SessionApi;
  model: Pick<PublishedModel, 'versionId' | 'title'> & Partial<Pick<PublishedModel, 'modelId'>>;
  expanded?: boolean;
  binding?: 'working' | 'snapshot';
}

export function ModelCard({ cad, model, expanded = false, binding = 'working', useInput, inputActions }: ModelCardProps) {
  useCadStyles();
  const conflictGroupId = useId();
  const viewport = usePreviewVisibility();
  const viewState = useRef<ModelViewState | null>(null);
  const [scene, setScene] = useState<PreviewScene | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportFormats, setExportFormats] = useState<string[] | null>(null);
  const [exportFormat, setExportFormat] = useState('fcstd');
  const [choice, setChoice] = useState<{ version: ModelVersion; expected: string | null; editorRevision?: number } | null>(null);
  const [restoreChoice, setRestoreChoice] = useState<{ version: ModelVersion; expected: string | null; editorRevision?: number } | null>(null);
  const [messageSnapshot, setMessageSnapshot] = useState(false);
  const history = useSyncExternalStore(cad.workspace.subscribe, cad.workspace.getSnapshot, cad.workspace.getSnapshot);
  const snapshot = binding === 'snapshot' || messageSnapshot;
  const version = displayedVersion(model, history.versions, snapshot);
  const versionId = version?.versionId ?? model.versionId;
  const modelId = version?.modelId ?? model.modelId;
  const current = history.versions.find(item => item.modelId === modelId && item.isCurrent);
  const title = version?.title ?? model.title;
  const assembly = version?.inspection.kind === 'assembly' ? version.inspection.assembly : undefined;
  const partDesign = version?.inspection.partDesign;
  const editor = history.editors.find(item => item.modelId === modelId && (item.state === 'open' || item.state === 'opening'));
  const conflicts = history.versions.filter(item => item.modelId === modelId && item.publication === 'conflict' && !item.conflictResolved
    && !(editor?.pendingSync?.automatic && editor.pendingSync.versionId === item.versionId));
  const candidates = conflicts.length ? history.versions.filter(item => item.modelId === modelId && (item.isCurrent || conflicts.includes(item))) : [];
  const editorError = editor?.lastError ?? (!editor ? history.editors.find(item => item.modelId === modelId && item.state === 'error')?.lastError : undefined);
  const synchronizing = Boolean(editor?.pendingSync);
  const input = useInput((state) => state);
  const nativeReferences = input.occurrences.flatMap((occurrence) => {
    if (occurrence.source !== REFERENCE_SOURCE) return [];
    const reference = parseReference(occurrence.ref);
    return reference ? [reference] : [];
  });
  const selected = nativeReferences.filter((reference) => reference.modelId === modelId && reference.versionId === versionId);
  const previousReferences = nativeReferences.filter(reference => reference.modelId === modelId && reference.versionId !== versionId);

  useEffect(() => { setNotice(null); }, [input.draftRev]);
  useEffect(() => { if (!snapshot) setRestoreChoice(null); }, [snapshot]);
  useEffect(() => {
    if (editor?.dirty && choice && (choice.version.source === 'manual' || choice.version.isCurrent) && !choosing) setChoice(null);
  }, [editor?.dirty, choice, choosing]);

  useEffect(() => {
    const abort = new AbortController();
    setScene(null);
    setFailure(null);
    if (!viewport.visible) return () => abort.abort();
    cad.preview(versionId, abort.signal).then((result) => {
      if (!abort.signal.aborted) setScene(result);
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) setFailure(error instanceof Error ? error.message : '模型预览加载失败');
    });
    return () => abort.abort();
  }, [cad, versionId, attempt, viewport.visible]);

  const changeSelection = (next: GeometryReference[]) => {
    if (input.phase !== 'plain' && input.phase !== 'claimed') {
      setNotice('消息正在提交，请稍后再选择模型。');
      return;
    }
    void cad.updateSelection(next, input.draftRev, inputActions).then(result => setNotice(result.message ?? null))
      .catch((error: unknown) => setNotice(error instanceof Error ? error.message : '引用更新失败，请重新点选。'));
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
            <span>{snapshot ? '历史快照' : '工作模型'} <span className="fc-version">{versionId.slice(0, 8)}</span></span>
            {!snapshot && version?.isCurrent && <span className="fc-current">当前版本</span>}
          </div>
        </div>
      </div>
      <div className="fc-actions">
        {!snapshot && <button className="fc-button" type="button" disabled={openingEditor || synchronizing} onClick={() => {
          setOpeningEditor(true); setNotice(null);
          void cad.edit(versionId).then(() => setNotice('已打开工作模型。在 FreeCAD 保存后，此预览会自动更新。')).catch((error: unknown) => setNotice(error instanceof Error ? error.message : '编辑窗口打开失败')).finally(() => setOpeningEditor(false));
        }}><CadIcon name={openingEditor ? 'spinner' : 'edit'} />{openingEditor ? '正在打开…' : '在 FreeCAD 中编辑'}</button>}
        {!expanded && <button className="fc-button" type="button" onClick={() => cad.open(versionId, !snapshot, modelId)}><CadIcon name="expand" />放大预览</button>}
        {snapshot ? <button className="fc-button fc-button--quiet" type="button" disabled={binding === 'snapshot' && !modelId} onClick={() => binding === 'snapshot' ? cad.open(versionId, true, modelId) : setMessageSnapshot(false)}>返回工作模型</button> : versionId !== model.versionId && <button className="fc-button fc-button--quiet" type="button" onClick={() => setMessageSnapshot(true)}>此消息版本</button>}
        {snapshot && version && !version.isCurrent && <button className="fc-button fc-button--quiet" type="button" disabled={choosing || synchronizing} onClick={() => setRestoreChoice({ version, expected: current?.versionId ?? null, editorRevision: editor?.revision })}>将此版本设为工作模型</button>}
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
    {snapshot && <p className="fc-message"><CadIcon name="info" size={14} />正在查看此消息保存的历史快照。手动保存会更新工作模型。</p>}
    {snapshot && restoreChoice && <fieldset className="fc-conflict-choice" disabled={choosing || synchronizing}>
      <legend>使用历史版本作为工作模型</legend>
      <p>将当前工作模型切换为 {restoreChoice.version.versionId.slice(0, 8)}，FreeCAD 和预览会一起更新。历史记录仍会保留。</p>
      {editor?.dirty && <p>此操作会放弃 FreeCAD 中尚未保存的修改，内部备份仍会保留。若要保留这些修改，请先保存，再重新确认。</p>}
      <div className="fc-actions"><button className="fc-button fc-button--primary" type="button" disabled={choosing || synchronizing} onClick={() => {
        setChoosing(true); setNotice(null);
        void cad.select(restoreChoice.version, restoreChoice.expected, restoreChoice.editorRevision).then(() => {
          setRestoreChoice(null); setMessageSnapshot(false);
          if (binding === 'snapshot') cad.open(restoreChoice.version.versionId, true, restoreChoice.version.modelId);
          setNotice('已将此历史版本保存为工作模型，FreeCAD 和预览已同步。');
        }).catch((error: unknown) => {
          setRestoreChoice(null); setNotice(error instanceof Error ? error.message : '工作模型保存失败'); void cad.workspace.refresh();
        }).finally(() => setChoosing(false));
      }}><CadIcon name={choosing ? 'spinner' : 'check'} size={14} />{choosing ? '正在保存并同步…' : editor?.dirty ? '放弃未保存修改，使用此版本' : '确认使用此版本'}</button>
      <button className="fc-button fc-button--quiet" type="button" disabled={choosing || synchronizing} onClick={() => setRestoreChoice(null)}>取消</button></div>
    </fieldset>}
    {!snapshot && synchronizing && <p role="status" className="fc-message"><CadIcon name="spinner" size={14} />正在同步 FreeCAD 工作文件…</p>}
    {!snapshot && editor?.dirty && !synchronizing && <p role="status" className="fc-message"><CadIcon name="edit" size={14} />FreeCAD 中有未保存的修改，保存后会更新此预览。</p>}
    {exportFormats && <div role="group" aria-label="导出此模型版本" className="fc-export">
      <span className="fc-export-caption">下载当前显示的版本</span>
      <span className="fc-select-wrap">
        <select className="fc-select" aria-label="导出格式" value={exportFormat} disabled={exporting} onChange={event => setExportFormat(event.target.value)}>
          {exportFormats.map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}
        </select><CadIcon name="chevron" size={13} />
      </span>
      <button className="fc-button fc-button--primary" type="button" disabled={exporting || !exportFormat} onClick={() => {
        setExporting(true); setNotice(null);
        void cad.export(versionId, exportFormat).then(() => { setNotice('已生成此版本的导出文件并开始下载。'); setExportFormats(null); })
          .catch((error: unknown) => setNotice(error instanceof Error ? error.message : '导出失败')).finally(() => setExporting(false));
      }}><CadIcon name={exporting ? 'spinner' : 'download'} size={14} />{exporting ? '正在导出…' : '下载文件'}</button>
      <button className="fc-button fc-button--quiet" type="button" disabled={exporting} onClick={() => setExportFormats(null)}>取消</button>
    </div>}
    <div ref={viewport.ref} className="fc-preview-slot" data-preview-state={!viewport.visible ? 'paused' : failure ? 'error' : scene?.versionId === versionId ? 'ready' : 'loading'}>
      {!viewport.visible ? <div className="fc-state fc-preview-placeholder" style={{ height: viewport.height ?? (expanded ? 'calc(min(65vh, 650px) + 96px)' : 416) }}><CadIcon name="cube" size={25} /><p>滚动到这里即可查看模型</p></div> :
        failure ? <div role="alert" className="fc-state fc-state--error fc-preview-placeholder" style={{ height: viewport.height ?? (expanded ? 'calc(min(65vh, 650px) + 96px)' : 416) }}><CadIcon name="alert" size={26} /><p>{failure}</p><button className="fc-button fc-button--outline" type="button" onClick={() => setAttempt((value) => value + 1)}>重试加载</button></div> : scene?.versionId === versionId ?
          <ModelViewer key={versionId} scene={scene} selection={selected} onSelectionChange={changeSelection} selectionRemovalAvailable viewState={viewState} height={expanded ? 'min(65vh, 650px)' : 320} /> :
          <div role="status" className="fc-state fc-preview-placeholder" style={{ height: viewport.height ?? (expanded ? 'calc(min(65vh, 650px) + 96px)' : 416) }}><CadIcon name="spinner" size={24} /><p>正在加载模型…</p></div>}
    </div>
    {partDesign && <PartDetails key={versionId} design={partDesign} />}
    <p className="fc-footer" data-selected={selected.length > 0}><CadIcon name={selected.length ? 'check' : 'cursor'} size={14} />{selected.length ? `已引用 ${selected.length} 个几何对象。输入修改要求后发送。` : '点选零件、面或边，添加到当前对话引用。'}</p>
    {previousReferences.length > 0 && <p role="status" className="fc-message"><CadIcon name="info" size={14} /><span>输入框中有 {previousReferences.length} 个引用属于其他版本，不会自动替换为新几何。<button className="fc-button fc-button--quiet" type="button" onClick={() => cad.open(previousReferences[0]!.versionId)}>查看引用版本</button></span></p>}
    {!snapshot && candidates.length > 0 && <fieldset className="fc-conflict-choice" disabled={choosing || synchronizing}>
      <legend>Agent 与手动修改发生冲突</legend>
      <p>选择一个结果保存到同一份工作文件，FreeCAD 和此预览将一起更新。</p>
      <div className="fc-conflict-options">{candidates.map(candidate => <label key={candidate.versionId} className="fc-conflict-option">
        <input type="radio" name={conflictGroupId} value={candidate.versionId} disabled={editor?.dirty && (candidate.source === 'manual' || candidate.isCurrent)} checked={choice?.version.versionId === candidate.versionId} onChange={() => setChoice({ version: candidate, expected: current?.versionId ?? null, editorRevision: editor?.revision })} />
        <span><strong>{candidate.source === 'manual' ? '手动修改' : candidate.source === 'import' ? '导入模型' : 'Agent 修改'}</strong><span>{candidate.versionId.slice(0, 8)}{candidate.isCurrent ? ' · 当前预览' : ''}{editor?.dirty && (candidate.source === 'manual' || candidate.isCurrent) ? ' · 请先保存' : ''}</span></span>
      </label>)}</div>
      {editor?.dirty && <p>FreeCAD 还有未保存的修改。如需保留手动修改，请先在 FreeCAD 保存，再选择保存后的手动结果。保存 Agent 结果会放弃未保存的手动修改，内部备份仍会保留。</p>}
      <button className="fc-button fc-button--primary" type="button" disabled={!choice || choosing || synchronizing || (editor?.dirty && (choice.version.source === 'manual' || choice.version.isCurrent)) || !candidates.some(candidate => candidate.versionId === choice.version.versionId)} onClick={() => {
        if (!choice) return;
        setChoosing(true); setNotice(null);
        void cad.select(choice.version, choice.expected, choice.editorRevision).then(() => { setChoice(null); setNotice('已保存所选结果，FreeCAD 和预览使用同一份工作模型。'); })
          .catch((error: unknown) => { setChoice(null); setNotice(error instanceof Error ? error.message : '工作模型保存失败'); void cad.workspace.refresh(); })
          .finally(() => setChoosing(false));
      }}><CadIcon name={choosing ? 'spinner' : 'check'} size={14} />{choosing ? '正在保存并同步…' : editor?.dirty && choice?.version.source === 'agent' ? '放弃未保存修改，保存 Agent 结果' : '保存所选结果'}</button>
    </fieldset>}
    {!snapshot && editorError && <p role="alert" className="fc-message fc-message--error"><CadIcon name="alert" size={14} />工作模型尚未同步：{editorError}</p>}
    {history.error && <div role="alert" className="fc-message fc-message--error"><CadIcon name="alert" size={14} /><span>暂时无法确认最新保存状态，当前显示上次读取的版本。{history.error}</span><button className="fc-button fc-button--quiet" type="button" onClick={() => void cad.workspace.refresh()}>重新检查</button></div>}
    {notice && <p role="status" className="fc-message"><CadIcon name="info" size={14} />{notice}</p>}
  </section>;
}

function ModelTail(props: TailProps) {
  const source = props.turn.data.source('freecad');
  const data = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  const allModels = data?.models.filter((model) => model.sessionId === props.cad.id) ?? [];
  const models = workingModelsForTurn(allModels);
  const snapshot = useSyncExternalStore(props.cad.workspace.subscribe, props.cad.workspace.getSnapshot, props.cad.workspace.getSnapshot);
  const versionKeys = allModels.map((model) => model.versionId).join('\n');
  useEffect(() => { props.cad.workspace.markRepresented(versionKeys ? versionKeys.split('\n') : []); }, [props.cad, versionKeys]);
  const additional = historyModelsForTurn(props.turn.turn, models, snapshot.versions, snapshot.representedVersions);
  if (!models.length && !additional.length) return null;
  return <div>{[...models, ...additional].map((model) => <ModelCard key={model.modelId} model={model} cad={props.cad} useInput={props.useInput} inputActions={props.inputActions} />)}</div>;
}

function ModelSidebar(props: SidebarProps) {
  const { tab } = props.useTabInfo();
  const history = useSyncExternalStore(props.cad.workspace.subscribe, props.cad.workspace.getSnapshot, props.cad.workspace.getSnapshot);
  const working = parseWorkingModelAddress(tab.navigation.address);
  const address = parseModelAddress(tab.navigation.address);
  if (working) {
    if (working.sessionId !== props.cad.id) return <p role="alert">模型地址与当前会话不匹配。</p>;
    const version = history.versions.find(item => item.modelId === working.modelId && item.isCurrent);
    if (!version) return <p role={history.error ? 'alert' : 'status'}>{history.error ?? '正在加载工作模型…'}</p>;
    return <div className="fc-sidebar"><ModelCard key={tab.navigation.address} expanded cad={props.cad} model={version} useInput={props.useInput} inputActions={props.inputActions} /></div>;
  }
  if (!address || address.sessionId !== props.cad.id) return <p role="alert">模型地址与当前会话不匹配。</p>;
  return <div className="fc-sidebar"><ModelCard key={tab.navigation.address} expanded binding="snapshot" cad={props.cad} model={{ versionId: address.versionId, title: 'FreeCAD 模型' }} useInput={props.useInput} inputActions={props.inputActions} /></div>;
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
  const composerSelection = installComposerSelection(ctx);
  const previewCache = new PreviewCache();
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
      async select(version, expectedCurrentVersionId, expectedEditorRevision) { await request('freecad/select-current', { sessionId, versionId: version.versionId, expectedCurrentVersionId, expectedEditorRevision }); await workspace.refresh(); },
      async preview(versionId, signal) {
        return previewCache.get(sessionId, versionId, async sharedSignal => {
          const response = await connection.rpc.call('/api', 'freecad/preview', { sessionId, versionId }, sharedSignal);
          if (!response.ok) throw new Error(response.error.message);
          return response.value;
        }, signal);
      },
      open(versionId, working = false, modelId) {
        const version = workspace.getSnapshot().versions.find(item => item.versionId === versionId);
        const identity = modelId ?? version?.modelId;
        ctx.sidebarRight.openResource(working && identity ? workingModelAddress(sessionId, identity) : modelAddress(sessionId, versionId));
      },
      insert(reference, span) {
        const scope = ctx.sessions.scope(sessionId as SessionId);
        return scope ? ctx.conversation.input.for(scope).insertReference(reference, span) : false;
      },
      updateSelection(next, expectedDraftRev, actions) { return composerSelection.update(sessionId, next, expectedDraftRev, actions); },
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
    canOpen: (address) => parseModelAddress(address) !== null || parseWorkingModelAddress(address) !== null,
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
  ctx.effect(() => () => { previewCache.dispose(); for (const session of sessions.values()) { session.workspace.dispose(); session.drawings.dispose(); } sessions.clear(); });
}
