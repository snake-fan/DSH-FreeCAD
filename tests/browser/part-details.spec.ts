import { test, expect, type Page } from '@playwright/test';
import * as THREE from 'three';
import type { GeometryReference, ModelVersion, PartDesignInspection, PreviewScene } from '../../packages/contracts/src/index.js';

// Presentation-only fixture; real geometry evidence uses the native tests below.
const details: PartDesignInspection = {
  parameters: [
    { objectId: 'Parameters', name: 'Width', value: 120, unit: 'mm' },
    { objectId: 'Parameters', name: 'Depth', value: 80, unit: 'mm' },
    { objectId: 'Parameters', name: 'WallThickness', value: 2.5, unit: 'mm' },
    { objectId: 'Parameters', name: 'LidClearance', value: 0.15, unit: 'mm' },
  ],
  bodies: [
    { objectId: 'Housing', label: '外壳', tipObjectId: 'RoundedEdges', features: [
      { objectId: 'BasePad', label: '外形', typeId: 'PartDesign::Pad' },
      { objectId: 'CavityPocket', label: '内腔', typeId: 'PartDesign::Pocket' },
      { objectId: 'RoundedEdges', label: '边缘', typeId: 'PartDesign::Fillet' },
    ] },
    { objectId: 'Lid', label: '上盖', tipObjectId: 'LidChamfer', features: [
      { objectId: 'LidPad', label: '盖板', typeId: 'PartDesign::Pad' },
      { objectId: 'LidChamfer', label: '边缘', typeId: 'PartDesign::Chamfer' },
    ] },
  ],
};

test('parametric details stay compact, read-only and bound to the card version across themes', async ({ page, request }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const original = await (await request.get('/model-version.json')).json() as ModelVersion;
  await page.route('**/model-version.json', route => route.fulfill({ json: {
    ...original, title: '参数信息展示样例', isCurrent: false,
    inspection: { ...original.inspection, kind: 'document', partDesign: details },
  } }));
  await page.goto('/?card');
  await expect(page.locator('canvas')).toHaveCount(1);
  const disclosure = page.locator('.fc-part-details');
  const summary = disclosure.locator('summary');
  await expect(summary).toHaveText('尺寸与特征4 个参数 · 2 个实体');
  await expect(disclosure).not.toHaveAttribute('open');
  await expect(page.locator('.fc-version')).toHaveText(original.versionId.slice(0, 8));
  await expect(page.locator('.fc-current')).toHaveCount(0);
  await expect(page.getByLabel('此版本的尺寸参数')).toBeHidden();
  await summary.focus(); await page.keyboard.press('Enter');
  await expect(disclosure).toHaveAttribute('open', '');
  await expect(summary).toHaveCSS('outline-style', 'solid');
  const parameters = page.getByLabel('此版本的尺寸参数');
  await expect(parameters.locator('div').filter({ has: page.locator('dt', { hasText: /^Width$/ }) })).toHaveText('Width120 mm');
  await expect(parameters).toContainText('LidClearance0.15 mm');
  await expect(disclosure.locator('input, select, textarea, button')).toHaveCount(0);
  await expect(page.getByLabel('此版本的建模特征')).toContainText('外壳3 个特征');
  await expect(page.getByLabel('此版本的建模特征')).toContainText('上盖2 个特征');
  for (const name of ['拉伸', '切除', '圆角', '倒角']) await expect(disclosure.getByText(name, { exact: true }).first()).toBeVisible();
  await page.locator('.fc-title').click();
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/part-parameters-fixture-light.png' });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await expect(disclosure).toHaveCSS('color', 'rgb(229, 233, 239)');
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/part-parameters-fixture-dark.png' });
  await page.setViewportSize({ width: 390, height: 1100 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/part-parameters-fixture-narrow.png' });
  await summary.click(); await expect(parameters).toBeHidden();
  expect(errors).toEqual([]);
});

test('saved parameters remain available after a preview failure and retry only reloads the preview', async ({ page, request }) => {
  const original = await (await request.get('/model-version.json')).json() as ModelVersion;
  await page.route('**/model-version.json', route => route.fulfill({ json: {
    ...original, inspection: { ...original.inspection, kind: 'document', partDesign: details },
  } }));
  await page.goto('/?card&previewFailure');
  await expect(page.getByRole('alert')).toContainText('测试：预览暂时不可用');
  await expect(page.locator('canvas')).toHaveCount(0);
  await page.locator('.fc-part-details summary').click();
  await expect(page.getByLabel('此版本的尺寸参数')).toContainText('Width120 mm');
  await page.getByRole('button', { name: '重试加载', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.getByLabel('此版本的尺寸参数')).toContainText('Width120 mm');
  await expect(page.locator('.fc-version')).toHaveText(original.versionId.slice(0, 8));
});

test('older model cards do not acquire an empty parameter section', async ({ page }) => {
  await page.goto('/?card'); await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.locator('.fc-part-details')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '放大预览', exact: true })).toBeVisible();
});

async function pickObject(page: Page, scene: PreviewScene, objectId: string) {
  const rect = (await page.locator('canvas').boundingBox())!;
  const bounds = new THREE.Box3(new THREE.Vector3(...scene.bounds.min), new THREE.Vector3(...scene.bounds.max));
  const center = bounds.getCenter(new THREE.Vector3()), diameter = bounds.getSize(new THREE.Vector3()).length();
  const camera = new THREE.PerspectiveCamera(38, rect.width / rect.height, diameter / 10000, diameter * 100);
  camera.up.set(0, 0, 1);
  camera.position.copy(center).add(new THREE.Vector3(1, 1.4, 1.1).normalize().multiplyScalar(diameter * 1.9));
  camera.lookAt(center); camera.updateMatrixWorld();
  const mesh = scene.meshes.find(item => item.objectId === objectId)!;
  for (let triangle = 0; triangle < mesh.indices.length / 3; triangle++) {
    const point = new THREE.Vector3();
    for (let corner = 0; corner < 3; corner++) {
      const offset = mesh.indices[triangle * 3 + corner] * 3;
      point.add(new THREE.Vector3(...mesh.positions.slice(offset, offset + 3) as [number, number, number]));
    }
    point.divideScalar(3).project(camera);
    await page.mouse.click(rect.x + (point.x + 1) * rect.width / 2, rect.y + (1 - point.y) * rect.height / 2);
    const refs = JSON.parse(await page.getByTestId('selection').innerText()) as GeometryReference[];
    if (refs.length === 1 && refs[0].objectId === objectId) return refs[0];
  }
  throw new Error(`Could not pick native body tip ${objectId}`);
}

for (const variant of ['plate', 'edited', 'enclosure', 'enclosureEdited']) {
  test(`native ${variant} part displays its saved parameters, feature tree and exact body references`, async ({ page, request }) => {
    const response = await request.get(`/native-part/${variant}.json`);
    test.skip(!response.ok() && (await response.text()).includes('ENOENT') && (await response.text()).includes('parts-integration-latest.json'), 'Run parts integration to provide native part artifacts');
    expect(response.ok(), await response.text()).toBe(true);
    const version = await response.json() as ModelVersion;
    const design = version.inspection.partDesign!;
    const scene = await (await request.get(`/native-part/${variant}-preview.json`)).json() as PreviewScene;
    expect(scene.versionId).toBe(version.versionId);
    expect(scene.meshes.map(mesh => mesh.objectId).sort()).toEqual(design.bodies.map(body => body.tipObjectId).sort());
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`/?nativePart=${variant}`);
    await expect(page.locator('canvas')).toHaveCount(1);
    await page.getByRole('button', { name: '零件', exact: true }).click();
    for (const body of design.bodies) {
      expect(await pickObject(page, scene, body.tipObjectId)).toEqual({ modelId: version.modelId, versionId: version.versionId,
        objectId: body.tipObjectId, elementType: 'object', elementKey: body.tipObjectId });
    }
    await page.getByRole('button', { name: '面', exact: true }).click();
    for (const body of design.bodies) {
      const reference = await pickObject(page, scene, body.tipObjectId);
      expect(reference.elementType).toBe('face'); expect(reference.elementKey).toMatch(/^Face[1-9]\d*$/);
      expect(reference.versionId).toBe(version.versionId);
    }
    await page.goto(`/?card&nativePart=${variant}`); await expect(page.locator('canvas')).toHaveCount(1);
    await expect(page.getByText('参数化模型', { exact: true })).toBeVisible();
    await expect(page.locator('.fc-version')).toHaveText(version.versionId.slice(0, 8));
    await expect(page.locator('.fc-part-details')).not.toHaveAttribute('open');
    await page.locator('.fc-card').screenshot({ path: `.test-output/browser-results/native-part-${variant}-card.png` });
    await page.locator('.fc-part-details summary').click();
    const parameters = page.getByLabel('此版本的尺寸参数');
    for (const parameter of design.parameters) {
      const value = await parameters.getByText(parameter.name, { exact: true }).locator('..').locator('dd').innerText();
      expect(Number(value.replace(/\s*mm$/, ''))).toBeCloseTo(parameter.value, 7);
    }
    for (const body of design.bodies) {
      const tree = page.locator('.fc-feature-body').filter({ has: page.getByText(body.label || body.objectId, { exact: true }) });
      await expect(tree.locator('li')).toHaveCount(body.features.length);
      for (const feature of body.features) await expect(tree.getByText(feature.label || feature.objectId, { exact: true })).toBeVisible();
    }
    await page.locator('.fc-card').screenshot({ path: `.test-output/browser-results/native-part-${variant}-details.png` });
    if (variant === 'enclosure') {
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/native-part-enclosure-dark.png' });
      await page.setViewportSize({ width: 390, height: 1100 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/native-part-enclosure-narrow.png' });
    }
    expect(errors).toEqual([]);
  });
}
