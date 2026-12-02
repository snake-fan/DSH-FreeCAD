import { useEffect } from 'react';

let users = 0;
let sheet: HTMLStyleElement | undefined;

/** One scoped stylesheet shared by inline cards and standalone viewer surfaces. */
export function useCadStyles() {
  useEffect(() => {
    users++;
    if (!sheet) {
      sheet = document.createElement('style');
      sheet.dataset.freecadStyles = 'true';
      sheet.textContent = styles;
      document.head.appendChild(sheet);
    }
    return () => { if (--users === 0) { sheet?.remove(); sheet = undefined; } };
  }, []);
}

type IconName = 'cube' | 'edit' | 'expand' | 'download' | 'chevron' | 'fit' | 'face' | 'edge' | 'cursor' | 'check' | 'alert' | 'close' | 'spinner' | 'info' | 'drawing' | 'plus' | 'minus';
const paths: Record<IconName, string> = {
  cube: 'm12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12 4 7.5M12 12v9M8 5.25l8 4.5',
  edit: 'm15 5 4 4M4 20l4-1 12-12a2.8 2.8 0 0 0-4-4L4 15l-1 5h1ZM13 20h8',
  expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8 3 3m13 5 5-5M8 16l-5 5m13-5 5 5',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  chevron: 'm7 10 5 5 5-5',
  fit: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8h8v8H8z',
  face: 'm12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12 4 7.5M12 12v9',
  edge: 'M5 5h14v14H5V5m0 0 14 14M3 5h4M5 3v4m12 12h4m-2-2v4',
  cursor: 'm5 3 14 10-7 1-3 7L5 3Z',
  check: 'm5 12 4 4L19 6',
  alert: 'm12 3 10 18H2L12 3Zm0 6v5m0 3v.1',
  close: 'm6 6 12 12M6 18 18 6',
  spinner: 'M20 12a8 8 0 1 1-8-8',
  info: 'M12 11v6m0-10v.1M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  drawing: 'M4 3h16v18H4zM7 7h10M7 11h6M7 16h4v2H7zM14 16h3m-3 2h3',
  plus: 'M5 12h14m-7-7v14',
  minus: 'M5 12h14',
};
export function CadIcon({ name, size = 16 }: { name: IconName; size?: number }) {
  return <svg className={name === 'spinner' ? 'fc-icon fc-spin' : 'fc-icon'} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

const styles = `
.fc-ui {
  --fc-fallback-bg:#fff; --fc-fallback-text:#202a39; --fc-fallback-muted:#798291; --fc-fallback-border:#e4e8ee;
  --fc-surface:var(--dsw-alias-bg-base,var(--fc-fallback-bg));
  --fc-text:var(--dsw-alias-label-primary,var(--fc-fallback-text));
  --fc-muted:var(--dsw-alias-label-tertiary,var(--fc-fallback-muted));
  --fc-border:var(--dsw-alias-border-l2,var(--fc-fallback-border));
  --fc-accent:var(--dsw-alias-state-business-primary,#4c73d9);
  --fc-soft:color-mix(in srgb,var(--fc-surface) 95%,var(--fc-text));
  --fc-tint:color-mix(in srgb,var(--fc-surface) 90%,var(--fc-accent));
  box-sizing:border-box;color:var(--fc-text);font-family:inherit;font-size:13px;line-height:1.5;
}
@media(prefers-color-scheme:dark){.fc-ui{--fc-fallback-bg:#202226;--fc-fallback-text:#e5e9ef;--fc-fallback-muted:#919ba9;--fc-fallback-border:#363b45}}
.fc-ui *, .fc-ui *::before, .fc-ui *::after {box-sizing:border-box}
.fc-ui button,.fc-ui select {font:inherit;letter-spacing:normal}
.fc-icon {flex:none;vertical-align:middle;pointer-events:none}
.fc-card {container-type:inline-size;margin:16px 0;border:1px solid var(--fc-border);border-radius:16px;background:var(--fc-surface);box-shadow:0 3px 14px #15243b05;overflow:hidden}
.fc-header {display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:16px 18px 14px}
.fc-heading {display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 170px}
.fc-model-icon {display:grid;place-items:center;width:36px;height:36px;flex:none;background:var(--fc-tint);color:var(--fc-accent);border-radius:11px}
.fc-title {display:block;font-size:14px;font-weight:600;line-height:1.45;overflow-wrap:anywhere}
.fc-meta {display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--fc-muted);font-size:11px;margin-top:3px}
.fc-version {font-variant-numeric:tabular-nums;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,monospace);font-size:10px}
.fc-current {display:inline-flex;align-items:center;gap:4px;color:var(--fc-accent)}
.fc-current::before {content:'';width:4px;height:4px;border-radius:50%;background:currentColor}
.fc-actions {display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.fc-ui .fc-button {appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:6px 9px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--fc-text);font-size:12px;line-height:18px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background 130ms,border-color 130ms,color 130ms}
.fc-ui .fc-button:hover:not(:disabled){background:var(--fc-soft)}
.fc-ui .fc-button:focus-visible,.fc-ui select:focus-visible{outline:2px solid var(--fc-accent);outline-offset:2px}
.fc-ui .fc-button:disabled {opacity:.5;cursor:default}
.fc-ui .fc-button[aria-expanded=true] {background:var(--fc-tint);color:var(--fc-accent)}
.fc-ui .fc-button--outline{border-color:var(--fc-border);background:var(--fc-surface)}
.fc-ui .fc-button--primary{background:var(--fc-accent);color:#fff;border-color:var(--fc-accent)}
.fc-ui .fc-button--primary:hover:not(:disabled){background:color-mix(in srgb,var(--fc-accent) 88%,#000)}
.fc-ui .fc-button--quiet{color:var(--fc-muted)}
.fc-export {display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;margin:0 14px 12px;background:var(--fc-soft);border:1px solid var(--fc-border);border-radius:11px}
.fc-export-caption{color:var(--fc-muted);font-size:11px;margin-right:auto}
.fc-ui .fc-select {appearance:none;min-height:32px;padding:5px 28px 5px 10px;max-width:150px;border:1px solid var(--fc-border);border-radius:8px;background:var(--fc-surface);color:var(--fc-text);font-size:12px;line-height:20px;cursor:pointer}
.fc-select-wrap{position:relative;display:inline-flex;align-items:center}.fc-select-wrap>.fc-icon{position:absolute;right:8px;color:var(--fc-muted)}
.fc-card .fc-viewer{border:0;border-top:1px solid var(--fc-border);border-radius:0}
.fc-viewer{width:100%;border:1px solid var(--fc-border);border-radius:14px;overflow:hidden;background:var(--fc-surface)}
.fc-toolbar {display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;background:var(--fc-surface)}
.fc-toolbar-label{color:var(--fc-muted);font-size:11px}
.fc-segments {display:inline-flex;align-items:center;gap:2px;padding:3px;background:var(--fc-soft);border-radius:9px}
.fc-ui .fc-segment {appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:4px 10px;min-height:27px;font-size:12px;line-height:18px;white-space:nowrap;border:0;border-radius:6px;background:transparent;color:var(--fc-muted);cursor:pointer;transition:background 120ms,color 120ms,box-shadow 120ms}
.fc-ui .fc-segment:hover{color:var(--fc-text)}
.fc-ui .fc-segment[aria-pressed=true]{background:var(--fc-surface);color:var(--fc-accent);box-shadow:0 1px 3px #15243b0f,0 0 0 1px color-mix(in srgb,var(--fc-border) 55%,transparent)}
.fc-ui .fc-segment:focus-visible{outline:2px solid var(--fc-accent);outline-offset:2px}
.fc-toolbar-end{margin-left:auto;display:flex;align-items:center;gap:9px}
.fc-unit {font-size:10px;letter-spacing:.04em;color:var(--fc-muted);font-variant-numeric:tabular-nums}
.fc-canvas {position:relative;isolation:isolate;overflow:hidden;width:100%;background:radial-gradient(ellipse at 48% 38%,var(--fc-surface),transparent 82%),radial-gradient(circle,color-mix(in srgb,var(--fc-text) 11%,transparent) .65px,transparent .75px),var(--fc-soft);background-size:auto,20px 20px,auto;border-top:1px solid color-mix(in srgb,var(--fc-border) 55%,transparent);border-bottom:1px solid color-mix(in srgb,var(--fc-border) 55%,transparent)}
.fc-canvas canvas{position:relative;z-index:1;outline:none}
.fc-hints {display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:9px 14px;color:var(--fc-muted);font-size:10px;line-height:16px}
.fc-gesture {display:flex;align-items:center;gap:11px;flex-wrap:wrap}
.fc-hints kbd{display:inline-block;font-family:inherit;font-size:9px;line-height:14px;padding:0 3px;border:1px solid var(--fc-border);border-radius:3px;background:var(--fc-surface)}
.fc-mesh-note {display:flex;gap:6px;align-items:flex-start;color:var(--fc-muted);font-size:11px;line-height:17px;padding:8px 14px 0}
.fc-footer {display:flex;align-items:center;gap:6px;margin:0;padding:11px 16px;border-top:1px solid var(--fc-border);color:var(--fc-muted);font-size:11px;line-height:18px}
.fc-footer[data-selected=true]{color:var(--fc-accent);background:color-mix(in srgb,var(--fc-tint) 40%,var(--fc-surface))}
.fc-state {display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;min-height:260px;padding:26px;color:var(--fc-muted);background:var(--fc-soft);text-align:center;font-size:12px}
.fc-state p {margin:0;max-width:420px;overflow-wrap:anywhere}
.fc-state--error>.fc-icon{color:#b2712b}
.fc-preview-slot{width:100%}.fc-preview-placeholder{min-height:0;border-top:1px solid var(--fc-border)}
.fc-message {display:flex;align-items:flex-start;gap:7px;margin:0;padding:10px 16px;background:var(--fc-soft);color:var(--fc-muted);font-size:11px;line-height:18px;overflow-wrap:anywhere;border-top:1px solid var(--fc-border)}
.fc-message>.fc-icon{margin-top:1px}.fc-message--error{color:var(--dsw-alias-state-error-primary,#ae5b40)}
.fc-part-details{border-top:1px solid var(--fc-border);font-size:11px}
.fc-part-details summary{display:flex;align-items:center;gap:8px;list-style:none;padding:11px 16px;cursor:pointer;color:var(--fc-muted);user-select:none}
.fc-part-details summary::-webkit-details-marker{display:none}
.fc-part-details summary:hover{background:var(--fc-soft)}
.fc-part-details summary:focus-visible{outline:2px solid var(--fc-accent);outline-offset:-3px}
.fc-part-details summary>.fc-icon{transition:transform 130ms}
.fc-part-details[open] summary>.fc-icon{transform:rotate(180deg)}
.fc-part-details-title{display:inline-flex;align-items:center;gap:7px;color:var(--fc-text);font-weight:500;white-space:nowrap}
.fc-part-details-count{margin-left:auto;font-size:10px;text-align:right}
.fc-part-details-content{padding:0 16px 13px}
.fc-parameter-grid{display:flex;flex-wrap:wrap;gap:1px;border:1px solid var(--fc-border);border-radius:10px;background:var(--fc-border);overflow:hidden;margin:0 0 14px}
.fc-parameter-grid>div{flex:1 1 120px;min-width:0;padding:9px 12px;background:var(--fc-surface)}
.fc-parameter-grid dt{color:var(--fc-muted);font-size:10px;overflow-wrap:anywhere}
.fc-parameter-grid dd{margin:3px 0 0;font-variant-numeric:tabular-nums;font-size:14px;font-weight:500;overflow-wrap:anywhere}
.fc-parameter-grid dd>span{font-size:10px;font-weight:400;color:var(--fc-muted)}
.fc-feature-bodies{display:grid;gap:11px}
.fc-feature-heading{display:flex;align-items:center;gap:7px;min-width:0;color:var(--fc-muted)}
.fc-feature-heading strong{font-size:11px;font-weight:500;overflow-wrap:anywhere;color:var(--fc-text)}
.fc-feature-heading>span{font-size:10px;white-space:nowrap;margin-left:auto}
.fc-feature-body ol{list-style:none;padding:0 0 0 20px;margin:7px 0 0;display:flex;flex-wrap:wrap;gap:5px}
.fc-feature-body li{display:flex;gap:5px;max-width:100%;padding:3px 7px;border-radius:5px;background:var(--fc-soft);color:var(--fc-text);font-size:10px;overflow-wrap:anywhere}
.fc-feature-kind{color:var(--fc-muted);white-space:nowrap;flex:none}
.fc-part-details-hint{margin:12px 0 0;color:var(--fc-muted);font-size:10px;line-height:17px}
.fc-conflict {display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 14px;border-top:1px solid var(--fc-border);font-size:11px;color:var(--fc-muted);background:var(--fc-soft)}
.fc-conflict-choice {min-width:0;margin:14px 16px;padding:14px;border:1px solid var(--fc-border);border-radius:12px;background:var(--fc-soft);color:var(--fc-text);font-size:12px}
.fc-conflict-choice legend {padding:0 5px;font-weight:600;font-size:12px}.fc-conflict-choice p {margin:0 0 12px;color:var(--fc-muted);font-size:11px;line-height:1.7}
.fc-conflict-options {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:8px;margin-bottom:12px}
.fc-conflict-option {display:flex;align-items:center;gap:9px;padding:11px 12px;border:1px solid var(--fc-border);border-radius:9px;background:var(--fc-surface);cursor:pointer;min-width:0}
.fc-conflict-option:has(input:checked){border-color:var(--fc-accent);box-shadow:0 0 0 1px var(--fc-accent)}.fc-conflict-option input {margin:0;accent-color:var(--fc-accent);flex-shrink:0}
.fc-conflict-option>span {display:grid;gap:3px;min-width:0}.fc-conflict-option strong {font-weight:600;font-size:12px}.fc-conflict-option>span>span {font-size:10px;color:var(--fc-muted);overflow-wrap:anywhere}
.fc-conflict-choice:disabled .fc-conflict-option {cursor:wait;opacity:.7}
.fc-sidebar {height:100%;overflow:auto;padding:12px 16px}.fc-sidebar .fc-card{margin:0;box-shadow:none}
.fc-drawing-zoom{display:flex;align-items:center;gap:2px;background:var(--fc-soft);border-radius:8px;padding:1px}
.fc-drawing-zoom output{min-width:43px;text-align:center;font-size:11px;font-variant-numeric:tabular-nums;color:var(--fc-muted)}
.fc-drawing-viewport{position:relative;overflow:hidden;isolation:isolate;background:color-mix(in srgb,var(--fc-soft) 88%,var(--fc-border));border-block:1px solid var(--fc-border);touch-action:none;cursor:grab;outline:none;min-height:150px}
.fc-drawing-viewport:active{cursor:grabbing}.fc-drawing-viewport:focus-visible{outline:2px solid var(--fc-accent);outline-offset:-3px}
.fc-drawing-paper{position:absolute;left:50%;top:50%;background:#fff;color:#111;transform-origin:center;box-shadow:0 3px 14px #15243b24;pointer-events:none;user-select:none}
.fc-drawing-paper img{display:block;width:100%;height:100%;object-fit:contain;background:#fff;max-width:none}
@container(max-width:560px){.fc-header{padding:13px 14px 10px;gap:9px}.fc-heading{flex-basis:100%}.fc-actions{width:100%;justify-content:flex-end}.fc-model-icon{width:32px;height:32px;border-radius:9px}.fc-toolbar{padding:9px 12px;gap:6px}.fc-toolbar-label{display:none}.fc-ui .fc-segment{padding:4px 8px}.fc-hints{padding:8px 12px}.fc-gesture{gap:8px}.fc-export{margin-inline:12px}.fc-export-caption{flex-basis:100%}}
@container(max-width:340px){.fc-ui .fc-button{padding:5px 7px;font-size:11px}.fc-toolbar-end{gap:4px}.fc-unit{display:none}.fc-ui .fc-segment{padding:4px 7px}.fc-segment>.fc-icon{display:none}.fc-hints-secondary{display:none}}
.fc-spin{animation:fc-spin 1s linear infinite}@keyframes fc-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.fc-spin{animation:none}.fc-ui button{transition:none!important}}
`;
