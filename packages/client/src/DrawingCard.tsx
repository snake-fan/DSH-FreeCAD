import { useEffect, useState } from 'react';
import type { DrawingRecord } from '../../contracts/src/index.js';
import { DrawingViewer } from '../../viewer/src/DrawingViewer.js';
import { CadIcon, useCadStyles } from '../../viewer/src/ui.js';
import type { DrawingClient } from './drawings.js';
import type { PublishedDrawing } from './turn-drawings.js';

export function DrawingCard({ drawings, drawing, expanded = false }: {
  drawings: DrawingClient;
  drawing: Pick<PublishedDrawing, 'drawingId' | 'title'> & Partial<Pick<PublishedDrawing, 'sourceModelId' | 'sourceVersionId'>>;
  expanded?: boolean;
}) {
  useCadStyles();
  const [loaded, setLoaded] = useState<{ record: DrawingRecord; svg: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [format, setFormat] = useState<'svg' | 'fcstd'>('svg');
  useEffect(() => {
    const controller = new AbortController(); setLoaded(null); setFailure(null);
    void drawings.load(drawing.drawingId, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if ((drawing.sourceVersionId && drawing.sourceVersionId !== value.record.sourceVersionId)
        || (drawing.sourceModelId && drawing.sourceModelId !== value.record.sourceModelId)) throw new Error('工程图源模型版本与对话记录不匹配');
      setLoaded(value);
    }).catch((error: unknown) => { if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : '工程图加载失败'); });
    return () => controller.abort();
  }, [drawings, drawing.drawingId, drawing.sourceModelId, drawing.sourceVersionId, attempt]);
  const record = loaded?.record;
  return <section className="fc-ui fc-card fc-drawing-card" aria-label={drawing.title} data-expanded={expanded}>
    <div className="fc-header">
      <div className="fc-heading"><span className="fc-model-icon"><CadIcon name="drawing" size={21} /></span><div>
        <strong className="fc-title">{record?.title ?? drawing.title}</strong>
        <div className="fc-meta"><span>工程图{record ? ` · ${record.inspection.page.width} × ${record.inspection.page.height} mm` : ''}</span><span aria-hidden="true">·</span>
          <span>源版本 <span className="fc-version">{(record?.sourceVersionId ?? drawing.sourceVersionId)?.slice(0, 8) ?? '读取中'}</span></span></div>
      </div></div>
      <div className="fc-actions">
        <button className="fc-button" type="button" disabled={!record} onClick={() => record && drawings.openSource(record.sourceVersionId)}><CadIcon name="cube" />查看源模型</button>
        {!expanded && <button className="fc-button" type="button" onClick={() => drawings.open(drawing.drawingId)}><CadIcon name="expand" />放大图纸</button>}
        <button className="fc-button" type="button" disabled={!record || exporting} aria-expanded={showExport} onClick={() => setShowExport(!showExport)}><CadIcon name="download" />导出<CadIcon name="chevron" size={12} /></button>
      </div>
    </div>
    {showExport && record && <div className="fc-export" role="group" aria-label="导出此工程图">
      <span className="fc-export-caption">下载此固定图纸</span><span className="fc-select-wrap"><select className="fc-select" aria-label="图纸导出格式" value={format} disabled={exporting} onChange={event => setFormat(event.target.value as 'svg' | 'fcstd')}><option value="svg">SVG 图纸</option><option value="fcstd">FCStd 工程文件</option></select><CadIcon name="chevron" size={13} /></span>
      <button className="fc-button fc-button--primary" type="button" disabled={exporting} onClick={() => { setExporting(true); setNotice(null); void drawings.download(record, format).then(() => { setShowExport(false); setNotice('图纸已开始下载。'); }).catch((error: unknown) => setNotice(error instanceof Error ? error.message : '图纸下载失败')).finally(() => setExporting(false)); }}><CadIcon name={exporting ? 'spinner' : 'download'} />{exporting ? '正在下载…' : '下载文件'}</button>
      <button className="fc-button fc-button--quiet" type="button" disabled={exporting} onClick={() => setShowExport(false)}>取消</button>
    </div>}
    {failure ? <div role="alert" className="fc-state fc-state--error"><CadIcon name="alert" size={26} /><p>{failure}</p><button className="fc-button fc-button--outline" type="button" onClick={() => setAttempt(attempt + 1)}>重试加载</button></div>
      : loaded ? <DrawingViewer svg={loaded.svg} title={loaded.record.title} paperSize={loaded.record.inspection.page} height={expanded ? 'min(70vh, 760px)' : 340} />
        : <div role="status" className="fc-state"><CadIcon name="spinner" size={24} /><p>正在加载工程图…</p></div>}
    {notice && <p className="fc-message" role="status"><CadIcon name="info" size={14} />{notice}</p>}
  </section>;
}
