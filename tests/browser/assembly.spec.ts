import { expect, test, type Page } from '@playwright/test';
import * as THREE from 'three';
import type { GeometryReference, ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';

const selected = async (page: Page) => JSON.parse(await page.getByTestId('selection').innerText()) as GeometryReference[];

async function pickInstance(page: Page, scene: PreviewScene, instancePath: string) {
  const rect = (await page.locator('canvas').boundingBox())!;
  const bounds = new THREE.Box3(new THREE.Vector3(...scene.bounds.min), new THREE.Vector3(...scene.bounds.max));
  const center = bounds.getCenter(new THREE.Vector3()), diameter = bounds.getSize(new THREE.Vector3()).length();
  const camera = new THREE.PerspectiveCamera(38, rect.width / rect.height, diameter / 10000, diameter * 100);
  camera.up.set(0, 0, 1);
  camera.position.copy(center).add(new THREE.Vector3(1, 1.4, 1.1).normalize().multiplyScalar(diameter * 1.9));
  camera.lookAt(center); camera.updateMatrixWorld();
  const mesh = scene.meshes.find(item => item.instancePath === instancePath)!;
  for (let triangle = 0; triangle < mesh.indices.length / 3; triangle++) {
    const point = new THREE.Vector3();
    for (let corner = 0; corner < 3; corner++) {
      const index = mesh.indices[triangle * 3 + corner] * 3;
      point.add(new THREE.Vector3(...mesh.positions.slice(index, index + 3) as [number, number, number]));
    }
    point.divideScalar(3).project(camera);
    const click = { x: rect.x + (point.x + 1) * rect.width / 2, y: rect.y + (1 - point.y) * rect.height / 2 };
    await page.mouse.click(click.x, click.y);
    const references = await selected(page);
    if (references.length === 1 && references[0].instancePath === instancePath) return { click, reference: references[0] };
  }
  throw new Error(`Could not pick placed instance ${instancePath}`);
}

async function pixelAt(page: Page, point: { x: number; y: number }) {
  // Read what the compositor shows. An idle, on-demand WebGL canvas may have
  // discarded its drawing buffer while its last rendered image stays visible.
  const screenshot = await page.screenshot({ clip: { x: Math.floor(point.x), y: Math.floor(point.y), width: 1, height: 1 } });
  return page.evaluate(async encoded => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), value => value.charCodeAt(0))], { type: 'image/png' }));
    const copy = document.createElement('canvas'); copy.width = copy.height = 1;
    const ctx = copy.getContext('2d')!; ctx.drawImage(bitmap, 0, 0); bitmap.close();
    return [...ctx.getImageData(0, 0, 1, 1).data];
  }, screenshot.toString('base64'));
}

test('placed repeated parts pick and highlight the exact occurrence without a second transform', async ({ page, request }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const scene = await (await request.get('/assembly-preview.json')).json() as PreviewScene;
  expect(scene.meshes[0].objectId).toBe(scene.meshes[1].objectId);
  await page.goto('/?assembly'); await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '零件', exact: true }).click();
  const left = await pickInstance(page, scene, 'Assembly/Left');
  const right = await pickInstance(page, scene, 'Assembly/Right');
  expect(left.reference.objectId).toBe(right.reference.objectId);
  expect(left.reference.elementKey).toBe(right.reference.elementKey);
  await page.mouse.click(left.click.x, left.click.y);
  expect((await selected(page)).map(ref => ref.instancePath)).toEqual(['Assembly/Left']);
  const leftPixel = await pixelAt(page, left.click), rightPixel = await pixelAt(page, right.click);
  expect(leftPixel[0]).toBeGreaterThan(leftPixel[2]); // selected amber
  expect(rightPixel[2]).toBeGreaterThan(rightPixel[0]); // independent blue sibling
  await page.keyboard.down('Shift'); await page.mouse.click(right.click.x, right.click.y); await page.keyboard.up('Shift');
  expect((await selected(page)).map(ref => ref.instancePath)).toEqual(['Assembly/Left', 'Assembly/Right']);
  await page.keyboard.down('Control'); await page.mouse.click(left.click.x, left.click.y); await page.keyboard.up('Control');
  expect((await selected(page)).map(ref => ref.instancePath)).toEqual(['Assembly/Right']);
  await page.getByRole('button', { name: '面', exact: true }).click();
  const face = await pickInstance(page, scene, 'Assembly/Left');
  expect(face.reference.elementType).toBe('face'); expect(face.reference.elementKey).toMatch(/^Face/);
  expect(face.reference.versionId).toBe(scene.versionId);
  await page.screenshot({ path: '.test-output/browser-results/assembly-instances.png', fullPage: true });
  expect(errors).toEqual([]);
});

test('native solved assembly exposes each saved instance and compact card metadata', async ({ page, request }) => {
  const response = await request.get('/native-assembly-preview.json');
  test.skip(!response.ok(), 'Run scripts/stage6-integration.ts to provide the real native assembly fixture');
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const scene = await response.json() as PreviewScene;
  const version = await (await request.get('/native-assembly-version.json')).json() as ModelVersion;
  const assembly = version.inspection.assembly!;
  expect(assembly.solver.status).toBe('solved'); expect(assembly.solver.code).toBe(0);
  expect(scene.meshes).toHaveLength(assembly.instances.length);
  await page.goto('/?nativeAssembly'); await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '零件', exact: true }).click();
  for (const instance of assembly.instances) {
    const hit = await pickInstance(page, scene, instance.instancePath);
    expect(hit.reference).toEqual({ modelId: version.modelId, versionId: version.versionId,
      objectId: instance.objectId, instancePath: instance.instancePath, elementType: 'object', elementKey: instance.objectId });
  }
  await page.goto('/?card&nativeAssembly'); await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.getByText(`装配 · ${assembly.instances.length} 个零件 · 已求解`, { exact: true })).toBeVisible();
  await expect(page.locator('.fc-version')).toHaveText(version.versionId.slice(0, 8));
  await expect(page.locator('.fc-card')).toHaveCount(1);
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/native-assembly-card.png' });
  // A failed/nonzero solver result must never be advertised as solved.
  await page.route('**/native-assembly-version.json', route => route.fulfill({ json: {
    ...version, inspection: { ...version.inspection, assembly: { ...assembly, solver: { ...assembly.solver, code: 1 } } },
  } }));
  await page.reload();
  await expect(page.getByText(`装配 · ${assembly.instances.length} 个零件 · 求解需检查`, { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
