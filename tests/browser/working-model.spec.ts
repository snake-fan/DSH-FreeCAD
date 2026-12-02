import { test, expect } from '@playwright/test';
import type { ModelVersion } from '../../packages/contracts/src/index.js';

test('saving updates the existing working preview while explicit history and old references stay fixed', async ({ page, request }) => {
  const variants = await (await request.get('/working-model-fixture.json')).json() as { version: ModelVersion }[];
  const [original, manual] = variants.map(item => item.version) as [ModelVersion, ModelVersion];
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?workingModel');
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.locator('.fc-version')).toHaveText(original.versionId.slice(0, 8));
  await expect(page.locator('.fc-footer')).toContainText('已引用 1 个');
  await page.getByRole('button', { name: '模拟手动保存', exact: true }).click();
  await expect(page.locator('.fc-version')).toHaveText(manual.versionId.slice(0, 8));
  await expect(page.locator('.fc-card')).toHaveCount(1);
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.locator('.fc-footer')).not.toContainText('已引用');
  await expect(page.getByText('输入框中有 1 个引用属于其他版本', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '放大预览', exact: true }).click();
  await expect(page.getByTestId('opened-address')).toHaveText(`dsh-resource://freecad/session/${original.sessionId}/model/${original.modelId}`);
  await page.getByRole('button', { name: '此消息版本', exact: true }).click();
  await expect(page.locator('.fc-version')).toHaveText(original.versionId.slice(0, 8));
  await expect(page.locator('.fc-meta')).toContainText('历史快照');
  await expect(page.locator('.fc-footer')).toContainText('已引用 1 个');
  await expect(page.getByRole('button', { name: '在 FreeCAD 中编辑', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '放大预览', exact: true }).click();
  await expect(page.getByTestId('opened-address')).toHaveText(`dsh-resource://freecad/session/${original.sessionId}/${original.versionId}`);
  await page.getByRole('button', { name: '返回工作模型', exact: true }).click();
  await expect(page.locator('.fc-version')).toHaveText(manual.versionId.slice(0, 8));
  await page.getByRole('button', { name: '重新挂载模型卡', exact: true }).click();
  await expect(page.locator('.fc-version')).toHaveText(manual.versionId.slice(0, 8));
  await expect(page.locator('canvas')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('a conflict has one preview and applies one choice only after the editor acknowledgement', async ({ page, request }) => {
  const variants = await (await request.get('/working-model-fixture.json')).json() as { version: ModelVersion }[];
  const [, manual, agent] = variants.map(item => item.version) as [ModelVersion, ModelVersion, ModelVersion];
  await page.goto('/?workingModel');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '模拟并发修改', exact: true }).click();
  const conflict = page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true });
  await expect(conflict).toBeVisible();
  await expect(conflict.getByRole('radio')).toHaveCount(2);
  await expect(page.locator('canvas')).toHaveCount(1);
  const save = conflict.getByRole('button', { name: '保存所选结果', exact: true });
  await expect(save).toBeDisabled();
  await conflict.getByRole('radio', { name: /Agent 修改/ }).check();
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/working-model-conflict-light.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/working-model-conflict-dark.png' });
  await page.setViewportSize({ width: 390, height: 950 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/working-model-conflict-narrow.png' });
  await save.click();
  await expect(page.getByTestId('submitted-choice')).toHaveText(JSON.stringify({ versionId: agent.versionId, expected: manual.versionId, revision: 4 }));
  await expect(page.locator('.fc-version')).toHaveText(manual.versionId.slice(0, 8));
  await expect(conflict.getByRole('button', { name: '正在保存并同步…', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '确认同步回执', exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await expect(page.locator('.fc-version')).toHaveText(agent.versionId.slice(0, 8));
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '重新挂载模型卡', exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await expect(page.locator('.fc-card')).toHaveCount(1);
});

test('a changed editor revision rejects a stale choice and explains unsaved manual changes', async ({ page }) => {
  await page.goto('/?workingModel');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '模拟并发修改', exact: true }).click();
  const conflict = page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true });
  await conflict.getByRole('radio', { name: /Agent 修改/ }).check();
  await page.getByRole('button', { name: '模拟未保存修改', exact: true }).click();
  await expect(conflict).toContainText('FreeCAD 还有未保存的修改');
  await conflict.getByRole('button', { name: '放弃未保存修改，保存 Agent 结果', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'FreeCAD 中的修改已变化' })).toBeVisible();
  await expect(conflict.getByRole('button', { name: '保存所选结果', exact: true })).toBeDisabled();
  await expect(page.locator('canvas')).toHaveCount(1);
});

test('unsaved manual changes cannot be mistaken for the previous saved snapshot', async ({ page }) => {
  await page.goto('/?workingModel');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '模拟并发修改', exact: true }).click();
  const conflict = page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true });
  await conflict.getByRole('radio', { name: /手动修改/ }).check();
  await page.getByRole('button', { name: '模拟未保存修改', exact: true }).click();
  await expect(conflict.getByRole('radio', { name: /手动修改/ })).toBeDisabled();
  await expect(conflict.getByRole('radio', { name: /手动修改/ })).not.toBeChecked();
  await expect(conflict.getByRole('button', { name: '保存所选结果', exact: true })).toBeDisabled();
  await expect(conflict).toContainText('请先在 FreeCAD 保存，再选择保存后的手动结果');
  await conflict.getByRole('radio', { name: /Agent 修改/ }).check();
  await expect(conflict.getByRole('button', { name: '放弃未保存修改，保存 Agent 结果', exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 950 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('an automatic editor update keeps the old head until acknowledgement without a false conflict', async ({ page, request }) => {
  const variants = await (await request.get('/working-model-fixture.json')).json() as { version: ModelVersion }[];
  const [original, , agent] = variants.map(item => item.version) as [ModelVersion, ModelVersion, ModelVersion];
  await page.goto('/?workingModel');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '模拟自动同步', exact: true }).click();
  await expect(page.locator('.fc-version')).toHaveText(original.versionId.slice(0, 8));
  await expect(page.getByRole('status').filter({ hasText: '正在同步 FreeCAD 工作文件' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '确认同步回执', exact: true }).click();
  await expect(page.locator('.fc-version')).toHaveText(agent.versionId.slice(0, 8));
  await expect(page.locator('canvas')).toHaveCount(1);
});

test('an explicit historical adoption waits for editor acknowledgement and returns to the working model', async ({ page, request }) => {
  const variants = await (await request.get('/working-model-fixture.json')).json() as { version: ModelVersion }[];
  const [original, manual] = variants.map(item => item.version) as [ModelVersion, ModelVersion];
  await page.goto('/?workingModel');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '模拟手动保存', exact: true }).click();
  await page.getByRole('button', { name: '此消息版本', exact: true }).click();
  await expect(page.locator('.fc-meta')).toContainText('历史快照');
  await page.getByRole('button', { name: '将此版本设为工作模型', exact: true }).click();
  const confirmation = page.getByRole('group', { name: '使用历史版本作为工作模型', exact: true });
  await expect(confirmation).toContainText(original.versionId.slice(0, 8));
  await confirmation.getByRole('button', { name: '确认使用此版本', exact: true }).click();
  await expect(page.getByTestId('submitted-choice')).toHaveText(JSON.stringify({ versionId: original.versionId, expected: manual.versionId, revision: 4 }));
  await expect(confirmation.getByRole('button', { name: '正在保存并同步…', exact: true })).toBeDisabled();
  await expect(page.locator('.fc-meta')).toContainText('历史快照');
  await page.getByRole('button', { name: '确认同步回执', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(page.locator('.fc-meta')).toContainText('工作模型');
  await expect(page.locator('.fc-current')).toHaveText('当前版本');
  await expect(page.locator('.fc-version')).toHaveText(original.versionId.slice(0, 8));
  await expect(page.locator('canvas')).toHaveCount(1);
});

test('historical adoption clearly confirms discarding unsaved changes and can be cancelled', async ({ page }) => {
  await page.goto('/?workingModel');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '模拟手动保存', exact: true }).click();
  await page.getByRole('button', { name: '模拟未保存修改', exact: true }).click();
  await page.getByRole('button', { name: '此消息版本', exact: true }).click();
  await page.getByRole('button', { name: '将此版本设为工作模型', exact: true }).click();
  const confirmation = page.getByRole('group', { name: '使用历史版本作为工作模型', exact: true });
  await expect(confirmation).toContainText('此操作会放弃 FreeCAD 中尚未保存的修改');
  await expect(confirmation.getByRole('button', { name: '放弃未保存修改，使用此版本', exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 950 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByTestId('submitted-choice')).toBeEmpty();
});

test('an Agent-authored current snapshot also cannot stand in for unsaved manual edits', async ({ page }) => {
  await page.goto('/?workingModel&agentBaseline');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '模拟并发修改', exact: true }).click();
  const conflict = page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true });
  const current = conflict.getByRole('radio', { name: /当前预览/ });
  await current.check();
  await page.getByRole('button', { name: '模拟未保存修改', exact: true }).click();
  await expect(current).toBeDisabled();
  await expect(current).not.toBeChecked();
  await expect(conflict.getByRole('button', { name: '保存所选结果', exact: true })).toBeDisabled();
  await conflict.getByRole('radio').nth(1).check();
  await expect(conflict.getByRole('button', { name: '放弃未保存修改，保存 Agent 结果', exact: true })).toBeEnabled();
});
