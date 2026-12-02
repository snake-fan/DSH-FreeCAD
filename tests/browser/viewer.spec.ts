import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import * as THREE from 'three';
import type { GeometryReference, PreviewScene } from '../../packages/contracts/src/index.js';

const readSelection = async (page: Page) => JSON.parse(await page.getByTestId('selection').innerText()) as GeometryReference[];

async function findVisiblePick(page: Page, excludedKey?: string) {
  const canvas = page.locator('canvas');
  const rect = await canvas.boundingBox();
  if (!rect) throw new Error('Canvas has no layout box');
  // Exercise real DOM pointer picking, independently of renderer internals.
  for (let row = 3; row < 18; row++) {
    for (let column = 5; column < 25; column++) {
      const point = { x: rect.x + rect.width * column / 30, y: rect.y + rect.height * row / 20 };
      await page.mouse.click(point.x, point.y);
      const selection = await readSelection(page);
      if (selection.length === 1 && selection[0].elementKey !== excludedKey) return { point, reference: selection[0] };
    }
  }
  throw new Error('No visible CAD geometry could be picked');
}

async function pickHoleWall(page: Page, scene: PreviewScene, elementKey: string) {
  const rect = (await page.locator('canvas').boundingBox())!;
  const bounds = new THREE.Box3(new THREE.Vector3(...scene.bounds.min), new THREE.Vector3(...scene.bounds.max));
  const center = bounds.getCenter(new THREE.Vector3());
  const diameter = Math.max(bounds.getSize(new THREE.Vector3()).length(), 1);
  // The test knows the default view; candidate clicks are real projected CAD triangles,
  // and success still requires the browser's raycast to return the expected identity.
  const camera = new THREE.PerspectiveCamera(38, rect.width / rect.height, Math.max(diameter / 10000, 0.001), diameter * 100);
  camera.up.set(0, 0, 1);
  camera.position.copy(center).add(new THREE.Vector3(1, 1.4, 1.1).normalize().multiplyScalar(diameter * 1.9));
  camera.lookAt(center);
  camera.updateMatrixWorld();
  for (const mesh of scene.meshes) {
    const face = mesh.faces.find((item) => item.elementKey === elementKey);
    if (!face) continue;
    for (let triangle = face.start; triangle < face.start + face.count; triangle++) {
      const point = new THREE.Vector3();
      for (let vertex = 0; vertex < 3; vertex++) {
        const index = mesh.indices[triangle * 3 + vertex] * 3;
        point.add(new THREE.Vector3(mesh.positions[index], mesh.positions[index + 1], mesh.positions[index + 2]));
      }
      point.divideScalar(3).project(camera);
      await page.mouse.click(rect.x + (point.x + 1) * rect.width / 2, rect.y + (1 - point.y) * rect.height / 2);
      const selection = await readSelection(page);
      if (selection[0]?.elementKey === elementKey && selection[0]?.elementType === 'face') return selection[0];
    }
  }
  throw new Error(`Could not pick the real hole wall ${elementKey}`);
}

test('real FreeCAD preview renders and preserves geometric identity through gestures', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const response = await request.get('/preview.json');
  expect(response.ok(), 'Run the real FreeCAD integration first').toBeTruthy();
  const scene = await response.json() as PreviewScene;
  await page.goto('/');
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.getByTestId('scene')).toHaveAttribute('data-version', scene.versionId);
  await expect(page.getByRole('alert')).toHaveCount(0);
  const first = await findVisiblePick(page);
  expect(first.reference.versionId).toBe(scene.versionId);
  expect(first.reference.elementType).toBe('face');
  expect(scene.meshes.some((mesh) => mesh.objectId === first.reference.objectId && mesh.faces.some((face) => face.elementKey === first.reference.elementKey))).toBeTruthy();
  const second = await findVisiblePick(page, first.reference.elementKey);
  await page.mouse.click(first.point.x, first.point.y);
  await page.keyboard.down('Shift');
  await page.mouse.click(second.point.x, second.point.y);
  await page.keyboard.up('Shift');
  await expect.poll(async () => (await readSelection(page)).length).toBe(2);
  await page.keyboard.down('Control');
  await page.mouse.click(first.point.x, first.point.y);
  await page.keyboard.up('Control');
  await expect.poll(async () => (await readSelection(page)).length).toBe(1);
  expect((await readSelection(page))[0].elementKey).toBe(second.reference.elementKey);
  const rect = (await page.locator('canvas').boundingBox())!;
  await page.mouse.click(rect.x + 3, rect.y + 3);
  await expect.poll(async () => (await readSelection(page)).length).toBe(0);

  await page.getByRole('button', { name: '边', exact: true }).click();
  const edge = await findVisiblePick(page);
  expect(edge.reference.elementType).toBe('edge');
  expect(scene.meshes.some((mesh) => mesh.objectId === edge.reference.objectId && mesh.edges.some((item) => item.elementKey === edge.reference.elementKey))).toBeTruthy();
  await page.getByRole('button', { name: '零件', exact: true }).click();
  const object = await findVisiblePick(page);
  expect(object.reference.elementType).toBe('object');
  expect(object.reference.elementKey).toBe(object.reference.objectId);

  await page.setViewportSize({ width: 760, height: 900 });
  await expect.poll(async () => (await page.locator('canvas').boundingBox())!.width).toBeLessThan(740);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.getByRole('button', { name: '面', exact: true }).click();
  const integration = JSON.parse(await readFile(new URL('../../.test-output/integration-latest.json', import.meta.url), 'utf8')) as {
    original: { inspection: { geometry: { cylinderFaces: { elementKey: string }[] } } };
  };
  const wall = await pickHoleWall(page, scene, integration.original.inspection.geometry.cylinderFaces[0].elementKey);
  expect(wall.versionId).toBe(scene.versionId);
  await page.screenshot({ path: '.test-output/browser-results/model-preview.png', fullPage: true });
  await page.getByRole('button', { name: '卸载预览' }).click();
  await expect(page.locator('canvas')).toHaveCount(0);
  await page.getByRole('button', { name: '重新挂载' }).click();
  await expect(page.locator('canvas')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('imported STL renders without CAD faces and selects only complete mesh objects', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const response = await request.get('/mesh-preview.json');
  expect(response.ok(), 'Run scripts/stage5-integration.ts with real FreeCAD first').toBeTruthy();
  const scene = await response.json() as PreviewScene;
  expect(scene.meshes.every(mesh => mesh.geometryKind === 'mesh' && mesh.faces.length === 0 && mesh.edges.length === 0)).toBeTruthy();
  await page.goto('/?mesh');
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('网格模型仅支持选择整个对象；不提供 CAD 面或边引用。')).toBeVisible();
  for (const mode of ['面', '边', '零件']) {
    await page.getByRole('button', { name: mode, exact: true }).click();
    const picked = await findVisiblePick(page);
    expect(picked.reference.elementType).toBe('object');
    expect(picked.reference.elementKey).toBe(picked.reference.objectId);
    expect(picked.reference.versionId).toBe(scene.versionId);
    expect(scene.meshes.some(mesh => mesh.objectId === picked.reference.objectId)).toBeTruthy();
    await page.keyboard.down('Shift');
    await page.mouse.click(picked.point.x, picked.point.y);
    await page.keyboard.up('Shift');
    expect((await readSelection(page)).length).toBe(1);
    await page.keyboard.down('Control');
    await page.mouse.click(picked.point.x, picked.point.y);
    await page.keyboard.up('Control');
    expect(await readSelection(page)).toEqual([]);
  }
  await page.screenshot({ path: '.test-output/browser-results/imported-mesh-preview.png', fullPage: true });
  expect(errors).toEqual([]);
});
