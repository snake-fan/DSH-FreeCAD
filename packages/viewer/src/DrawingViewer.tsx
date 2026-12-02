import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CadIcon, useCadStyles } from './ui.js';

export interface DrawingViewerProps {
  svg: string;
  title: string;
  paperSize: { width: number; height: number };
  height?: number | string;
}

const clampZoom = (value: number) => Math.min(8, Math.max(0.25, value));

/** SVG stays inside an image resource: no markup, scripts or foreign DOM enter the host. */
export function DrawingViewer({ svg, title, paperSize, height = 340 }: DrawingViewerProps) {
  useCadStyles();
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; panX: number; panY: number } | null>(null);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const fit = useCallback(() => setView({ zoom: 1, x: 0, y: 0 }), []);
  const zoom = useCallback((factor: number, x = 0, y = 0) => {
    setView(current => {
      const next = clampZoom(current.zoom * factor), ratio = next / current.zoom;
      return { zoom: next, x: x - (x - current.x) * ratio, y: y - (y - current.y) * ratio };
    });
  }, []);

  useEffect(() => {
    const next = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    setUrl(next); setFailed(false); fit();
    return () => URL.revokeObjectURL(next);
  }, [svg, fit]);

  useLayoutEffect(() => {
    const target = viewport.current;
    if (!target) return;
    const measure = () => setSize({ width: target.clientWidth, height: target.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = target.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.height : 1);
      zoom(Math.exp(-Math.max(-300, Math.min(300, delta)) * 0.003), event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2);
    };
    target.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); target.removeEventListener('wheel', wheel); };
  }, [zoom]);

  const ratio = Math.max(0.01, Math.min((size.width - 48) / paperSize.width, (size.height - 48) / paperSize.height));
  return <div className="fc-ui fc-viewer fc-drawing-viewer">
    <div className="fc-toolbar">
      <span className="fc-toolbar-label">工程图</span>
      <div className="fc-drawing-zoom" role="group" aria-label="图纸缩放">
        <button className="fc-button fc-button--quiet" type="button" aria-label="缩小图纸比例" disabled={view.zoom <= 0.25} onClick={() => zoom(1 / 1.25)}><CadIcon name="minus" /></button>
        <output aria-label="图纸缩放比例">{Math.round(view.zoom * 100)}%</output>
        <button className="fc-button fc-button--quiet" type="button" aria-label="放大图纸比例" disabled={view.zoom >= 8} onClick={() => zoom(1.25)}><CadIcon name="plus" /></button>
      </div>
      <div className="fc-toolbar-end"><button className="fc-button fc-button--quiet" type="button" onClick={fit}><CadIcon name="fit" size={15} />适合纸面</button></div>
    </div>
    <div ref={viewport} className="fc-drawing-viewport" style={{ height }} tabIndex={0} aria-label="二维工程图。拖动平移，滚轮缩放，方向键平移，0 键适合纸面。"
      onKeyDown={event => {
        const move = { ArrowLeft: [30, 0], ArrowRight: [-30, 0], ArrowUp: [0, 30], ArrowDown: [0, -30] }[event.key];
        if (move) { event.preventDefault(); setView(current => ({ ...current, x: current.x + move[0], y: current.y + move[1] })); }
        else if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(1.25); }
        else if (event.key === '-') { event.preventDefault(); zoom(1 / 1.25); }
        else if (event.key === '0') { event.preventDefault(); fit(); }
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, panX: view.x, panY: view.y };
      }}
      onPointerMove={event => { const start = drag.current; if (start?.pointer === event.pointerId) setView(current => ({ ...current, x: start.panX + event.clientX - start.x, y: start.panY + event.clientY - start.y })); }}
      onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}>
      {url && !failed && <div className="fc-drawing-paper" style={{ width: paperSize.width * ratio, height: paperSize.height * ratio, transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
        <img src={url} alt={title} draggable={false} onError={() => setFailed(true)} />
      </div>}
      {failed && <div role="alert" className="fc-state fc-state--error"><CadIcon name="alert" size={26} /><p>工程图预览无法显示，请下载 SVG 查看。</p></div>}
    </div>
    <div className="fc-hints"><span className="fc-gesture"><span>拖动平移</span><span>滚轮缩放</span></span><span>二维图纸 · 固定源模型版本</span></div>
  </div>;
}
