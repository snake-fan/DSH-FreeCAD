import { useEffect, useRef, useState } from 'react';

/** Keep the preview's layout while releasing its expensive scene outside the viewport. */
export function usePreviewVisibility() {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let intersecting = false;
    const update = () => setVisible(intersecting && document.visibilityState !== 'hidden');
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = Boolean(entry?.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0);
      update();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', update);
    const resize = new ResizeObserver(() => {
      const next = element.getBoundingClientRect().height;
      if (next > 0) setHeight(previous => previous === next ? previous : next);
    });
    resize.observe(element);
    return () => { observer.disconnect(); resize.disconnect(); document.removeEventListener('visibilitychange', update); };
  }, []);
  return { ref, visible, height };
}
