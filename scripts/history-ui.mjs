/** On-demand real DSH browser test. Requires built package and real CAD report. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { VersionStore } from '../packages/core/src/store.ts';
const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagePath = process.argv[2] && resolve(process.argv[2]);
if (!packagePath) throw new Error('Usage: node --import tsx scripts/history-ui.mjs <package.tgz> [integration-report.json]');
const reportPath = resolve(process.argv[3] || join(cwd, '.test-output/integration-latest.json'));
const report = JSON.parse(await readFile(reportPath, 'utf8'));
const runDir = join(cwd, '.runtime', `history-ui-${Date.now()}`);
const home = join(runDir, 'home'), dataDir = join(runDir, 'models');
await mkdir(dataDir, { recursive: true });
const original = new DatabaseSync(join(report.dataDir, 'models.sqlite'), { readOnly: true });
assert.equal(original.prepare('SELECT COUNT(*) AS count FROM active_owner').get().count, 0, 'stop the CAD service before copying its test store');
original.close();
await cp(join(report.dataDir, 'versions'), join(dataDir, 'versions'), { recursive: true });
await copyFile(join(report.dataDir, 'models.sqlite'), join(dataDir, 'models.sqlite'));
const sessionId = 'freecad-history-ui-fixture';
const db = new DatabaseSync(join(dataDir, 'models.sqlite'));
db.prepare('UPDATE models SET session_id=?').run(sessionId);
db.prepare('UPDATE jobs SET session_id=?').run(sessionId);
if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_events'").get()) db.prepare('UPDATE model_events SET session_id=?').run(sessionId);
for (const row of db.prepare('SELECT id,payload FROM versions').all()) {
  const value = JSON.parse(row.payload);
  value.sessionId = sessionId;
  if (value.versionId === report.historical.versionId) { value.source = 'manual'; value.publication = 'conflict'; }
  value.modelPath = value.modelPath.replace(report.dataDir, dataDir);
  value.previewPath = value.previewPath.replace(report.dataDir, dataDir);
  db.prepare('UPDATE versions SET payload=? WHERE id=?').run(JSON.stringify(value), row.id);
}
db.close();
const workspaceStore = new VersionStore(dataDir);
try {
  workspaceStore.db.prepare('DELETE FROM model_events').run();
  for (const item of workspaceStore.list(sessionId)) {
    workspaceStore.db.prepare('INSERT OR IGNORE INTO model_events (event_id, kind, session_id, model_id, version_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(`version:${item.versionId}`, 'version', sessionId, item.modelId, item.versionId, item.createdAt);
  }
  workspaceStore.startJob('fixture-interrupted-save', sessionId, { modelId: report.original.modelId, baseVersionId: report.original.versionId, operation: 'manual-save' });
  workspaceStore.finishJob('fixture-interrupted-save', 'failed', 'Fixture: saved file needs review; prior versions preserved.');
  const workspace = join(dataDir, 'editors', 'fixture-closed-editor');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'editor-state.json'), JSON.stringify({ state: 'closed' }));
  workspaceStore.putEditor({ editId: 'fixture-closed-editor', sessionId, modelId: report.original.modelId, baseVersionId: report.historical.versionId,
    expectedCurrentVersionId: report.edited.versionId, advance: false, workspace, createdAt: new Date().toISOString(), state: 'closed' });
} finally { workspaceStore.close(); }
const title = 'FreeCAD History UI fixture';
const configPath = join(runDir, 'fixture.json');
const fixtureResult = join(runDir, 'fixture-result.json');
await writeFile(configPath, JSON.stringify({ cwd, reportPath, sessionId, title, fixtureResult }, null, 2));
const env = { ...process.env, DSH_HOME: home, DSH_FREECAD_DATA_DIR: dataDir, DSH_FREECAD_UI_FIXTURE: configPath,
  ...(report.executable ? { DSH_FREECAD_EXECUTABLE: report.executable } : {}) };
const desktop = process.env.DSH_TEST_DESKTOP === '1';
const executable = desktop ? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' : 'dsh';
const prefix = desktop ? ['/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'] : [];
if (desktop) env.ELECTRON_RUN_AS_NODE = '1';
async function command(args, filename) {
  const log = createWriteStream(join(runDir, filename));
  const child = spawn(executable, [...prefix, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  const [code] = await once(child, 'exit'); log.end();
  assert.equal(code, 0, `dsh ${args.join(' ')} failed; inspect ${filename}`);
}
console.log(`Isolated run: ${runDir}`);
await command(['--profile', 'web', '--help'], 'help.log');
await command(['plugin', '--profile', 'web', 'add', packagePath], 'install.log');
await command(['plugin', '--profile', 'web', 'add', join(cwd, 'tests/dsh-plugin/selection-fixture')], 'fixture-install.log');
const patch = [...(!desktop ? [{ id: 'ui-settings-models', config: { credentialOnboarding: false } }] : []), { insert: [{ id: 'freecad-ui-fixture', name: join(cwd, 'tests/dsh-plugin/web-fixture.mjs') }] }];
await writeFile(join(home, 'profiles/web/cordis.patch.yml'), JSON.stringify(patch, null, 2));
let server, browser, page;
const errors = [], previews = [], resources = [], exports = [];
const result = { runDir, packagePath, host: desktop ? 'installed Desktop runtime (isolated web profile)' : 'global CLI (isolated web profile)', fixture: 'real CAD versions replayed without LLM; manual/conflict status seeded for UI acceptance only', sessionId, expectedVersions: [report.original.versionId, report.historical.versionId, report.edited.versionId] };
try {
  const log = createWriteStream(join(runDir, 'server.log'));
  server = spawn(executable, [...prefix, '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [server.stdout, server.stderr]) { stream.pipe(log, { end: false }); stream.on('data', data => { output += data.toString(); }); }
  server.once('exit', () => log.end());
  let launchUrl;
  for (let count = 0; count < 300; count++) {
    launchUrl = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0];
    if (launchUrl) break;
    if (server.exitCode !== null) throw new Error('DSH exited during startup; inspect server.log');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(launchUrl, 'DSH did not print its launch URL');
  result.origin = new URL(launchUrl).origin;
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : process.platform === 'darwin' ? { executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' } : {}) });
  const context = await browser.newContext({ viewport: { width: 1560, height: 1200 } });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', async response => {
    if (response.url().includes('dsh-freecad')) resources.push({ path: new URL(response.url()).pathname, status: response.status() });
    if (new URL(response.url()).pathname === '/api/freecad/preview') {
      const body = await response.json().catch(() => null);
      previews.push({ status: response.status(), versionId: body?.result?.value?.versionId, ok: body?.result?.ok });
    }
    if (new URL(response.url()).pathname === '/api/freecad/export') {
      const body = await response.json().catch(() => null);
      exports.push({ request: response.request().postDataJSON()?.payload, response: body?.result });
    }
  });
  await page.goto(launchUrl, { waitUntil: 'networkidle' });
  if (await page.getByRole('button', { name: '继续', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '继续', exact: true }).waitFor({ state: 'hidden', timeout: 10000 });
  }
  if (desktop) await page.getByText('开始使用', { exact: true }).waitFor({ timeout: 3000 }).catch(() => {});
  await page.keyboard.press('Escape');
  if (!await page.getByText(title, { exact: true }).isVisible()) await page.getByText('未分组', { exact: true }).click();
  await page.getByText(title, { exact: true }).first().click();
  const inline = page.locator('.fc-card[data-expanded="false"]');
  const first = inline.nth(0), second = inline.nth(1);
  const noDock = async () => {
    await expect(page.getByRole('region', { name: 'FreeCAD 工作记录', exact: true })).toHaveCount(0);
    await expect(page.getByText(/FreeCAD · \d+ 个版本/)).toHaveCount(0);
    await expect(page.getByText('FreeCAD 任务 · 已完成', { exact: true })).toHaveCount(0);
  };
  const workingHeads = async versionId => {
    await expect(inline).toHaveCount(2, { timeout: 20000 });
    await expect(inline.locator('.fc-version')).toHaveText([versionId.slice(0, 8), versionId.slice(0, 8)]);
  };
  await workingHeads(report.edited.versionId);
  await noDock();
  result.workingCardsWithoutManualAppend = 2;
  result.workspacePanelRemoved = true;
  // Legacy events without presentationTurn still recover their two original turns.
  // Both normal cards follow the one current file; no manual/candidate card is added.
  result.initialWorkingHeads = await inline.locator('.fc-version').allTextContents();
  for (const card of [first, second]) {
    await card.locator('.fc-preview-slot').scrollIntoViewIfNeeded();
    await expect(card.locator('canvas')).toHaveCount(1);
  }
  await expect(first.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true })).toBeVisible();
  await first.getByRole('button', { name: '此消息版本', exact: true }).click();
  await expect(first.locator('.fc-version')).toHaveText(report.original.versionId.slice(0, 8));
  await expect(first.locator('.fc-meta')).toContainText('历史快照');
  await first.locator('.fc-preview-slot').scrollIntoViewIfNeeded();
  await expect(first.locator('canvas')).toHaveCount(1);
  await expect(first.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true })).toHaveCount(0);
  await expect(second.locator('.fc-version')).toHaveText(report.edited.versionId.slice(0, 8));
  // Export the explicit history snapshot through authenticated RPC and a native download.
  const sourcePath = join(dataDir, 'versions', report.original.versionId, 'model.FCStd');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const sourceHash = hash(await readFile(sourcePath));
  await first.getByRole('button', { name: '导出', exact: true }).click();
  await first.getByLabel('导出格式', { exact: true }).waitFor({ timeout: 60000 });
  await first.getByLabel('导出格式', { exact: true }).selectOption('fcstd');
  const downloadEvent = page.waitForEvent('download', { timeout: 60000 });
  await first.getByRole('button', { name: '下载文件', exact: true }).click();
  const download = await downloadEvent;
  const downloadPath = join(runDir, download.suggestedFilename());
  await download.saveAs(downloadPath);
  const downloadBytes = await readFile(downloadPath);
  assert.equal(downloadBytes.subarray(0, 2).toString(), 'PK');
  assert.ok(download.suggestedFilename().includes(report.original.versionId.slice(0, 8)));
  await expect.poll(() => exports.length).toBe(1);
  assert.equal(exports[0].request.versionId, report.original.versionId);
  assert.equal(exports[0].request.sessionId, sessionId);
  assert.equal(exports[0].response.ok, true);
  assert.equal(exports[0].response.value.versionId, report.original.versionId);
  assert.equal(exports[0].response.value.sha256, hash(downloadBytes));
  assert.equal(exports[0].response.value.byteLength, downloadBytes.length);
  assert.equal(hash(await readFile(sourcePath)), sourceHash, 'export leaves the immutable source unchanged');
  result.exportDownload = { fileName: download.suggestedFilename(), bytes: downloadBytes.length,
    sha256: createHash('sha256').update(downloadBytes).digest('hex'), versionId: report.original.versionId };
  await first.getByRole('button', { name: '返回工作模型', exact: true }).click();
  await workingHeads(report.edited.versionId);
  // An opened work pane must follow the same choice instead of pinning the old head.
  await second.getByRole('button', { name: '放大预览', exact: true }).click();
  const expanded = page.locator('.fc-card[data-expanded="true"]');
  await expect(expanded.locator('canvas')).toHaveCount(1);
  await expect(expanded.locator('.fc-version')).toHaveText(report.edited.versionId.slice(0, 8));
  await page.waitForTimeout(700);
  await expanded.locator('canvas').click({ position: { x: 8, y: 8 } });
  const canvasBox = await expanded.locator('canvas').boundingBox(); assert.ok(canvasBox);
  await expanded.locator('canvas').click({ position: { x: canvasBox.width * 0.4, y: canvasBox.height * 0.4 } });
  await expect(expanded.locator('.fc-footer')).toContainText('已引用 1 个');
  const nativeReferences = () => page.evaluate(() => window.__freecadSelectionTest.state().occurrences.filter(item => item.source === 'freecad').map(item => JSON.parse(item.ref)));
  assert.equal((await nativeReferences())[0].versionId, report.edited.versionId);
  const invalid = await page.evaluate(async ({ sessionId, versionId }) => {
    const response = await fetch('/api/freecad/select-current', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'ui-stale-baseline', method: 'freecad/select-current', payload: { sessionId, versionId, expectedCurrentVersionId: 'stale-fixture-version' } }) });
    return response.json();
  }, { sessionId, versionId: report.historical.versionId });
  assert.equal(invalid.result.ok, false); result.staleBaselineRejected = true;
  const choice = expanded.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true });
  await choice.getByRole('radio', { name: /手动修改/ }).check();
  await page.screenshot({ path: join(runDir, 'history-conflict.png'), fullPage: true });
  await choice.getByRole('button', { name: '保存所选结果', exact: true }).click();
  await workingHeads(report.historical.versionId);
  await expect(expanded.locator('.fc-version')).toHaveText(report.historical.versionId.slice(0, 8));
  await expect(page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true })).toHaveCount(0);
  await expect(expanded.locator('.fc-footer')).not.toContainText('已引用');
  await expect(expanded.getByText('输入框中有 1 个引用属于其他版本', { exact: false })).toBeVisible();
  assert.equal((await nativeReferences())[0].versionId, report.edited.versionId, 'saving the choice must never rewrite an existing reference');
  result.explicitManualChoiceUpdatesAllWorkingPreviews = true;
  result.oldReferenceKeptImmutable = true;
  await page.screenshot({ path: join(runDir, 'history-expanded.png'), fullPage: true });
  await expanded.getByRole('button', { name: '查看引用版本', exact: true }).click();
  await expect(expanded.locator('.fc-version')).toHaveText(report.edited.versionId.slice(0, 8));
  await expect(expanded.locator('.fc-meta')).toContainText('历史快照');
  await expect(expanded.locator('.fc-footer')).toContainText('已引用 1 个');
  result.referenceOpensHistoricalSnapshot = true;
  await expanded.getByRole('button', { name: '返回工作模型', exact: true }).click();
  await expect(expanded.locator('.fc-version')).toHaveText(report.historical.versionId.slice(0, 8));
  await page.waitForTimeout(300);
  const updatedBox = await expanded.locator('canvas').boundingBox(); assert.ok(updatedBox);
  await expanded.locator('canvas').click({ position: { x: updatedBox.width * 0.4, y: updatedBox.height * 0.4 } });
  await expect(expanded.locator('.fc-footer')).toContainText('已引用 1 个');
  assert.equal((await nativeReferences())[0].versionId, report.historical.versionId);
  result.selectedReference = (await nativeReferences())[0];
  await page.screenshot({ path: join(runDir, 'history-reference.png'), fullPage: true });
  for (const version of [report.original, report.edited, report.historical]) assert.ok(previews.some(item => item.versionId === version.versionId && item.ok));
  result.previewRequestsBeforeReload = Object.fromEntries([report.original, report.edited, report.historical].map(version =>
    [version.versionId, previews.filter(item => item.versionId === version.versionId && item.ok).length]));
  assert.ok(Object.values(result.previewRequestsBeforeReload).every(count => count === 1), 'working and historical views share each cached version request');
  await page.reload({ waitUntil: 'networkidle' });
  await workingHeads(report.historical.versionId); await noDock();
  await expect(page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true })).toHaveCount(0);
  await first.getByRole('button', { name: '此消息版本', exact: true }).click();
  await expect(first.locator('.fc-version')).toHaveText(report.original.versionId.slice(0, 8));
  await first.getByRole('button', { name: '返回工作模型', exact: true }).click();
  await workingHeads(report.historical.versionId);
  await page.screenshot({ path: join(runDir, 'history-reloaded.png'), fullPage: true });
  await page.getByRole('button', { name: /新(建)?会话/ }).first().click();
  if (desktop) {
    await page.getByText('开始使用', { exact: true }).waitFor({ timeout: 2000 }).catch(() => {});
    await page.keyboard.press('Escape');
  }
  await page.getByText(title, { exact: true }).first().click();
  await workingHeads(report.historical.versionId); await noDock();
  await expect(page.getByRole('group', { name: 'Agent 与手动修改发生冲突', exact: true })).toHaveCount(0);
  result.persistedChoiceAndHistoricalEntriesWithoutDuplicateCards = true;
  result.fixtureResult = JSON.parse(await readFile(fixtureResult, 'utf8'));
  assert.equal(result.fixtureResult.toolSchemas.length, 18);
  assert.deepEqual(errors, []);
  result.passed = true;

} catch (error) {
  result.passed = false; result.failure = error.stack || String(error);
  if (page) {
    await page.screenshot({ path: join(runDir, 'failure.png'), fullPage: true }).catch(() => {});
    result.pageText = await page.locator('body').innerText().catch(() => '');
  }
  throw error;
} finally {
  result.errors = errors; result.previews = previews; result.resources = resources; result.exports = exports;
  await writeFile(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
  if (result.passed) { await mkdir(join(cwd, '.test-output'), { recursive: true }); await writeFile(join(cwd, '.test-output/history-ui-latest.json'), JSON.stringify(result, null, 2)); }
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit'); server.kill('SIGTERM');
    const escalation = setTimeout(() => server.kill('SIGKILL'), 5000);
    await exited; clearTimeout(escalation);
  }
  console.log(`Evidence: ${join(runDir, 'result.json')}`);
}
