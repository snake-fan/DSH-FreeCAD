import { useEffect, useState, useSyncExternalStore, type ComponentProps } from 'react';
import type { GeometryReference, ModelVersion } from '../../packages/contracts/src/index.js';
import { ModelCard } from '../../packages/client/src/index.js';
import { PreviewCache } from '../../packages/client/src/preview-cache.js';
import { validatePreview } from '../../packages/client/src/preview.js';
import { WorkspaceState } from '../../packages/client/src/workspace.js';
import { DrawingClient } from '../../packages/client/src/drawings.js';
import { serializeReference, REFERENCE_SOURCE } from '../../packages/client/src/references.js';
import { getViewerDiagnostics } from '../../packages/viewer/src/ModelViewer.js';

type CardProps = ComponentProps<typeof ModelCard>;
interface Variant { key: string; label: string; version: ModelVersion; metrics: Record<string, unknown> }
interface Benchmark {
  state(): { ready: boolean; requests: number; cache: ReturnType<PreviewCache['stats']>; viewer: ReturnType<typeof getViewerDiagnostics>;
    selection: GeometryReference[]; firstInteractiveMs: number | null; selectionSamplesMs: number[]; loadedVersions: string[]; peakViewers: number };
  compareRequests(count: number): Promise<unknown>;
  unmount(): void;
  remount(): void;
  clearCache(): void;
}
declare global { interface Window { __previewBenchmark?: Benchmark } }

/** Instrumentation belongs to this isolated test fixture, never the product UI. */
export function PreviewBenchmark() {
  const [props, setProps] = useState<CardProps | null>(null), [visible, setVisible] = useState(true);
  const [opened, setOpened] = useState(false);
  const query = new URLSearchParams(window.location.search);
  const key = query.get('previewBenchmark') || 'small', cards = Math.min(Number(query.get('cards') || 1), 40);
  useEffect(() => {
    const startedAt = performance.now();
    let disposed = false, workspace: WorkspaceState | undefined, drawings: DrawingClient | undefined;
    let requests = 0, firstInteractiveMs: number | null = null, pointerUpAt = 0, frame = 0, peakViewers = 0;
    let selection: GeometryReference[] = [];
    const selectionSamplesMs: number[] = [], loadedVersions: string[] = [], listeners = new Set<() => void>();
    let input = { phase: 'plain', draftRev: 0, occurrences: [] as { source: string; ref: string }[] };
    const cache = new PreviewCache();
    const observePointer = (event: PointerEvent) => { if (event.target instanceof HTMLCanvasElement) pointerUpAt = performance.now(); };
    window.addEventListener('pointerup', observePointer, true);
    void fetch('/preview-benchmark.json').then(response => response.json()).then((report: { variants: Variant[] }) => {
      if (disposed) return;
      const variant = report.variants.find(item => item.key === key)!;
      if (!variant) throw new Error('Unknown benchmark tier');
      const version = variant.version;
      workspace = new WorkspaceState(version.sessionId, async endpoint => endpoint === 'freecad/list' ? [version] : []);
      drawings = new DrawingClient(version.sessionId, async () => [], () => {}, () => {});
      const load = async (signal: AbortSignal) => {
        requests++;
        const response = await fetch(`/preview-benchmark/${key}.json`, { signal });
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      };
      const read = (versionId: string, signal: AbortSignal) => cache.get(version.sessionId, versionId, load, signal).then(scene => {
        loadedVersions.push(scene.versionId); return scene;
      });
      const startFrames = getViewerDiagnostics().renderCalls;
      const monitor = () => {
        if (disposed) return;
        const diagnostics = getViewerDiagnostics();
        peakViewers = Math.max(peakViewers, diagnostics.activeViewers);
        if (firstInteractiveMs === null && diagnostics.renderCalls > startFrames) firstInteractiveMs = performance.now() - startedAt;
        frame = requestAnimationFrame(monitor);
      };
      frame = requestAnimationFrame(monitor);
      const benchmark: Benchmark = {
        state: () => ({ ready: true, requests, cache: cache.stats(), viewer: getViewerDiagnostics(), selection,
          firstInteractiveMs, selectionSamplesMs, loadedVersions, peakViewers }),
        async compareRequests(count) {
          const attempts = Math.max(1, Math.min(6, count));
          // Isolated request-only comparison: identical data/loader, without
          // rendering or claiming an old-versus-new full application speedup.
          cache.clearSession(version.sessionId);
          const unsharedStart = performance.now(), beforeUnshared = requests;
          let unshared = await Promise.all(Array.from({ length: attempts }, async () => validatePreview(await load(new AbortController().signal), version.versionId)));
          const unsharedResult = { requests: requests - beforeUnshared, elapsedMs: performance.now() - unsharedStart,
            versions: unshared.map(scene => scene.versionId) };
          unshared = [];
          const sharedStart = performance.now(), beforeShared = requests;
          const shared = await Promise.all(Array.from({ length: attempts }, () => read(version.versionId, new AbortController().signal)));
          const sharedResult = { requests: requests - beforeShared, elapsedMs: performance.now() - sharedStart,
            sharedIdentity: shared.every(scene => scene === shared[0]), versions: shared.map(scene => scene.versionId) };
          return { consumers: attempts, unshared: unsharedResult, shared: sharedResult, scope: 'Same loader with/without request sharing, not a complete app before/after benchmark' };
        },
        unmount: () => setVisible(false), remount: () => setVisible(true), clearCache: () => cache.clearSession(version.sessionId),
      };
      window.__previewBenchmark = benchmark;
      setProps({ model: version, cad: { id: version.sessionId, workspace, drawings, preview: read,
        open: () => setOpened(true), edit: async () => {}, select: async () => {},
        formats: async () => ({ importFormats: [], exportFormats: ['fcstd'], operations: [] }), export: async () => {}, insert: () => false,
        updateSelection: async next => {
          selection = [...next]; input = { ...input, draftRev: input.draftRev + 1,
            occurrences: next.map(reference => ({ source: REFERENCE_SOURCE, ref: serializeReference(reference) })) };
          for (const listener of listeners) listener();
          const selectedAt = pointerUpAt;
          if (selectedAt && next.length > 0) requestAnimationFrame(() => requestAnimationFrame(() => {
            selectionSamplesMs.push(performance.now() - selectedAt);
          }));
          return { ok: true };
        },
      },
      useInput: ((selector: (value: unknown) => unknown) => selector(useSyncExternalStore(
        listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => input))) as CardProps['useInput'],
      inputActions: { captureInsertion: () => ({ start: 0, end: 0 }), persistDraft: () => {} } as unknown as CardProps['inputActions'] });
    }).catch(error => { if (!disposed) throw error; });
    return () => {
      disposed = true; cancelAnimationFrame(frame); window.removeEventListener('pointerup', observePointer, true);
      workspace?.dispose(); drawings?.dispose(); cache.dispose(); delete window.__previewBenchmark;
    };
  }, [key]);
  return <main style={{ width: 'min(1100px, calc(100% - 32px))', margin: '16px auto', fontFamily: 'system-ui' }}>
    <h1>真实模型预览性能基准 · {key}</h1>
    <p>隔离测试页，真实 CAD 数据，受控长会话；不代表宿主或硬件图形性能。</p>
    <button onClick={() => setVisible(value => !value)}>切换全部模型卡</button>
    {opened && props && <aside style={{ position: 'fixed', right: 0, top: 0, bottom: 0, width: '42vw', background: '#fff', zIndex: 10, overflow: 'auto' }}>
      <button onClick={() => setOpened(false)}>关闭放大预览</button><ModelCard {...props} expanded />
    </aside>}
    {visible && props && Array.from({ length: cards }, (_, index) => <div key={index} data-testid={`benchmark-card-${index}`} style={{ marginBottom: 32 }}><ModelCard {...props} /></div>)}
  </main>;
}
