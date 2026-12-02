import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { GeometryReference, PreviewScene } from '../../contracts/src/index.js';
import { CadIcon, useCadStyles } from './ui.js';
import { geometryReference, nextSelection, referenceKey, type SelectionMode } from './selection.js';

export interface ModelViewerProps {
  scene: PreviewScene;
  selection: readonly GeometryReference[];
  onSelectionChange: (next: GeometryReference[]) => void;
  height?: number | string;
  /** Some host versions can insert native chips but cannot yet remove them by identity. */
  selectionRemovalAvailable?: boolean;
  /** A card retains only its small camera state while its offscreen scene is released. */
  viewState?: MutableRefObject<ModelViewState | null>;
}

export interface ModelViewState {
  versionId: string;
  position: [number, number, number];
  target: [number, number, number];
  mode: SelectionMode;
}

const diagnostics = { activeViewers: 0, createdViewers: 0, disposedViewers: 0, renderCalls: 0,
  activeGeometries: 0, activeMaterials: 0, activeGeometryBytes: 0 };
/** Read-only measurements for profiling; no model contents or mutable renderer handles. */
export const getViewerDiagnostics = () => ({ ...diagnostics });

function geometryBytes(geometry: THREE.BufferGeometry): number {
  return Object.values(geometry.attributes).reduce((total, attribute) => total + attribute.array.byteLength, geometry.index?.array.byteLength ?? 0);
}

/** A face needs only its own vertices, not an object-sized normal array per face. */
function faceGeometry(positions: readonly number[], indices: readonly number[], start: number, count: number): THREE.BufferGeometry {
  const localVertices: number[] = [], localIndices: number[] = [], vertices = new Map<number, number>();
  for (let index = start * 3; index < (start + count) * 3; index++) {
    const source = indices[index]!;
    let local = vertices.get(source);
    if (local === undefined) {
      local = vertices.size; vertices.set(source, local);
      localVertices.push(positions[source * 3]!, positions[source * 3 + 1]!, positions[source * 3 + 2]!);
    }
    localIndices.push(local);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(localVertices, 3));
  geometry.setIndex(localIndices); geometry.computeVertexNormals();
  return geometry;
}

interface PickItem {
  object: THREE.Mesh | THREE.Line;
  reference: GeometryReference;
  baseColor: THREE.Color;
}

/** CAD identity is supplied by the version's pick map, never inferred from screen pixels. */
export function ModelViewer({ scene, selection, onSelectionChange, height = 300, selectionRemovalAvailable = true, viewState }: ModelViewerProps) {
  useCadStyles();
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef({ selection, onSelectionChange });
  const modeRef = useRef<SelectionMode>('face');
  const repaint = useRef<() => void>(() => {});
  const resetView = useRef<() => void>(() => {});
  const [mode, setMode] = useState<SelectionMode>(() => viewState?.current?.versionId === scene.versionId ? viewState.current.mode : 'face');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  latest.current = { selection, onSelectionChange };
  modeRef.current = mode;
  const selectionIdentity = JSON.stringify([...new Set(selection.map(referenceKey))].sort());

  // Workspace polling and draft keystrokes can allocate equivalent arrays.
  // Repaint only when the geometric set changes, not on those host updates.
  useEffect(() => { repaint.current(); }, [selectionIdentity]);

  useEffect(() => {
    const container = host.current;
    if (!container) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setError('无法建立三维预览。请检查客户端是否启用了 WebGL。');
      return;
    }
    diagnostics.activeViewers++; diagnostics.createdViewers++;
    setError(null);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);
    const canvas = renderer.domElement;
    canvas.setAttribute('aria-label', '三维模型预览。拖动旋转，滚轮缩放，右键拖动平移，点击选择几何。');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.touchAction = 'none';
    container.appendChild(canvas);

    const world = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.01, 10000);
    camera.up.set(0, 0, 1);
    const bounds = new THREE.Box3(new THREE.Vector3(...scene.bounds.min), new THREE.Vector3(...scene.bounds.max));
    const center = bounds.getCenter(new THREE.Vector3());
    const diameter = Math.max(bounds.getSize(new THREE.Vector3()).length(), 1);
    camera.near = Math.max(diameter / 10000, 0.001);
    camera.far = diameter * 100;
    world.add(new THREE.HemisphereLight(0xffffff, 0x7a8492, 2.4));
    const keyLight = new THREE.DirectionalLight(0xffffff, 3);
    keyLight.position.copy(center).add(new THREE.Vector3(diameter, -diameter, diameter * 2));
    world.add(keyLight);
    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.minDistance = diameter * 0.02;
    controls.maxDistance = diameter * 30;
    let live = true, visible = true, frame = 0, needsRender = true;
    const requestRender = () => {
      if (!live) return;
      needsRender = true;
      if (visible && !frame) frame = requestAnimationFrame(draw);
    };
    const draw = () => {
      frame = 0;
      if (!live || !visible) return;
      try {
        // OrbitControls emits change only while its camera is moving. Damping
        // requests a few more frames and then leaves a stationary model idle.
        const moving = controls.update();
        if (needsRender || moving) { needsRender = false; renderer.render(world, camera); diagnostics.renderCalls++; }
        if (moving) requestRender();
      } catch {
        fail('三维预览暂时中断，可以重新加载。模型文件和引用仍然保留。');
      }
    };
    controls.addEventListener('change', requestRender);
    const reset = () => {
      controls.target.copy(center);
      camera.position.copy(center).add(new THREE.Vector3(1, 1.4, 1.1).normalize().multiplyScalar(diameter * 1.9));
      camera.updateProjectionMatrix();
      controls.update();
      camera.updateMatrixWorld();
      requestRender();
    };
    resetView.current = reset;
    if (viewState?.current?.versionId === scene.versionId) {
      camera.position.fromArray(viewState.current.position); controls.target.fromArray(viewState.current.target);
      camera.updateProjectionMatrix(); controls.update(); camera.updateMatrixWorld();
    } else reset();

    const picks: PickItem[] = [];
    for (const mesh of scene.meshes) {
      // Mesh files carry triangles but no CAD topology. Render the complete
      // object without inventing Face IDs that cannot be resolved by FreeCAD.
      const surfaces = mesh.geometryKind === 'mesh'
        ? [{ elementKey: mesh.objectId, start: 0, count: mesh.indices.length / 3 }]
        : mesh.faces;
      for (const face of surfaces) {
        const geometry = faceGeometry(mesh.positions, mesh.indices, face.start, face.count);
        const baseColor = new THREE.Color(mesh.color ?? '#a2b9ce');
        const material = new THREE.MeshStandardMaterial({ color: baseColor, roughness: 0.65, metalness: 0.12,
          side: THREE.DoubleSide, flatShading: mesh.geometryKind === 'mesh' });
        const object = new THREE.Mesh(geometry, material);
        object.userData.reference = geometryReference(scene, mesh, 'face', face.elementKey);
        world.add(object);
        picks.push({ object, reference: object.userData.reference as GeometryReference, baseColor });
      }
      for (const edge of mesh.geometryKind === 'mesh' ? [] : mesh.edges) {
        const geometry = new THREE.BufferGeometry().setFromPoints(edge.points.map((point) => new THREE.Vector3(...point)));
        const baseColor = new THREE.Color('#465569');
        const material = new THREE.LineBasicMaterial({ color: baseColor });
        const object = new THREE.Line(geometry, material);
        object.userData.reference = geometryReference(scene, mesh, 'edge', edge.elementKey);
        world.add(object);
        picks.push({ object, reference: object.userData.reference as GeometryReference, baseColor });
      }
    }
    const bytes = picks.reduce((total, pick) => total + geometryBytes(pick.object.geometry), 0);
    diagnostics.activeGeometries += picks.length; diagnostics.activeMaterials += picks.length; diagnostics.activeGeometryBytes += bytes;
    const paint = () => {
      const chosen = new Set(latest.current.selection.map(referenceKey));
      for (const pick of picks) {
        const objectReference = { ...pick.reference, elementType: 'object' as const, elementKey: pick.reference.objectId };
        const active = chosen.has(referenceKey(pick.reference)) || chosen.has(referenceKey(objectReference));
        const material = pick.object.material as THREE.MeshStandardMaterial | THREE.LineBasicMaterial;
        material.color.copy(active ? new THREE.Color('#f7a928') : pick.baseColor);
        if (material instanceof THREE.MeshStandardMaterial) {
          material.emissive.set(active ? '#523000' : '#000000');
        }
      }
      requestRender();
    };
    repaint.current = paint;
    paint();
    const raycaster = new THREE.Raycaster();
    let pointer: { x: number; y: number; button: number } | undefined;
    const pointerDown = (event: PointerEvent) => {
      pointer = { x: event.clientX, y: event.clientY, button: event.button };
      if (event.shiftKey || event.ctrlKey) controls.enabled = false;
    };
    const pointerUp = (event: PointerEvent) => {
      const start = pointer;
      pointer = undefined;
      controls.enabled = true;
      if (!start || (start.button !== 0 && !(start.button === 2 && event.ctrlKey))) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      raycaster.setFromCamera(new THREE.Vector2((event.clientX - rect.left) / rect.width * 2 - 1, -(event.clientY - rect.top) / rect.height * 2 + 1), camera);
      const activeMode = modeRef.current;
      // Keep the edge picking target about six pixels across at the current camera distance.
      raycaster.params.Line = { threshold: camera.position.distanceTo(controls.target) * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * 12 / rect.height };
      const candidates = picks.filter((pick) => pick.reference.elementType === 'object'
        || (activeMode === 'edge' ? pick.reference.elementType === 'edge' : pick.reference.elementType === 'face'));
      let intersection: THREE.Intersection | undefined = raycaster.intersectObjects(candidates.map((pick) => pick.object), false)[0];
      if (intersection && activeMode === 'edge') {
        const surface = raycaster.intersectObjects(picks.filter((pick) => pick.object instanceof THREE.Mesh).map((pick) => pick.object), false)[0];
        if (surface && intersection.distance > surface.distance + raycaster.params.Line.threshold) intersection = undefined;
      }
      let hit = intersection ? { ...intersection.object.userData.reference as GeometryReference } : null;
      if (hit && activeMode === 'object') hit = { ...hit, elementType: 'object', elementKey: hit.objectId };
      latest.current.onSelectionChange(nextSelection(latest.current.selection, hit, event));
    };
    const pointerCancel = () => { pointer = undefined; controls.enabled = true; };
    const contextMenu = (event: MouseEvent) => event.preventDefault();
    canvas.addEventListener('pointerdown', pointerDown, true);
    canvas.addEventListener('pointerup', pointerUp, true);
    canvas.addEventListener('pointercancel', pointerCancel, true);
    canvas.addEventListener('contextmenu', contextMenu);
    const resize = () => {
      const width = Math.max(container.clientWidth, 1);
      const viewHeight = Math.max(container.clientHeight, 1);
      renderer.setSize(width, viewHeight, false);
      camera.aspect = width / viewHeight;
      camera.updateProjectionMatrix();
      requestRender();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    const visibility = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      if (visible) requestRender();
      else { cancelAnimationFrame(frame); frame = 0; }
    });
    visibility.observe(container);
    const contextLost = (event: Event) => {
      event.preventDefault();
      fail('三维显示连接已中断。重新加载预览即可继续，模型文件和引用不会改变。');
    };
    canvas.addEventListener('webglcontextlost', contextLost);
    requestRender();

    const dispose = () => {
      if (!live) return;
      if (viewState) viewState.current = { versionId: scene.versionId, position: camera.position.toArray() as [number, number, number],
        target: controls.target.toArray() as [number, number, number], mode: modeRef.current };
      live = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      visibility.disconnect();
      controls.dispose();
      controls.removeEventListener('change', requestRender);
      canvas.removeEventListener('pointerdown', pointerDown, true);
      canvas.removeEventListener('pointerup', pointerUp, true);
      canvas.removeEventListener('pointercancel', pointerCancel, true);
      canvas.removeEventListener('contextmenu', contextMenu);
      canvas.removeEventListener('webglcontextlost', contextLost);
      for (const pick of picks) {
        pick.object.geometry.dispose();
        (pick.object.material as THREE.Material).dispose();
      }
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      repaint.current = () => {};
      resetView.current = () => {};
      diagnostics.activeViewers--; diagnostics.disposedViewers++;
      diagnostics.activeGeometries -= picks.length; diagnostics.activeMaterials -= picks.length; diagnostics.activeGeometryBytes -= bytes;
    };
    const fail = (message: string) => { dispose(); setError(message); };
    return dispose;
  }, [scene, attempt, viewState]);

  return <div className="fc-ui fc-viewer">
    <div className="fc-toolbar">
      <span className="fc-toolbar-label">选择</span>
      <div className="fc-segments" role="group" aria-label="几何选择模式">
        {([['object', '零件', 'cube'], ['face', '面', 'face'], ['edge', '边', 'edge']] as const).map(([value, label, icon]) =>
          <button className="fc-segment" type="button" key={value} aria-pressed={mode === value} onClick={() => setMode(value)}><CadIcon name={icon} size={14} />{label}</button>)}
      </div>
      <div className="fc-toolbar-end">
        <button className="fc-button fc-button--quiet" type="button" onClick={() => resetView.current()}><CadIcon name="fit" size={15} />适合视图</button>
        <span className="fc-unit" title="单位：毫米">mm</span>
      </div>
    </div>
    {error && <div role="alert" className="fc-state fc-state--error" style={{ height }}><CadIcon name="alert" size={26} /><p>{error}</p><button className="fc-button fc-button--outline" type="button" onClick={() => setAttempt(value => value + 1)}>重新加载预览</button></div>}
    <div className="fc-canvas" ref={host} style={{ height: error ? 0 : height }} />
    {scene.meshes.some(mesh => mesh.geometryKind === 'mesh') && <div className="fc-mesh-note"><CadIcon name="info" size={13} /><span>网格模型仅支持选择整个对象；不提供 CAD 面或边引用。</span></div>}
    <div className="fc-hints">
      <span className="fc-gesture"><span>拖动旋转</span><span>滚轮缩放</span><span>右键平移</span></span>
      <span className="fc-hints-secondary"><kbd>Shift</kbd> 加选 · {selectionRemovalAvailable ? <><kbd>Ctrl</kbd> 减选</> : '在输入框删除引用可取消选择'}</span>
    </div>
  </div>;
}
