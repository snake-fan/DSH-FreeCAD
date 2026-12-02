/** On-demand real DSH browser test. Requires built package and real CAD report. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from '@playwright/test';
import { VersionStore } from '../packages/core/src/store.ts';
const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagePath = process.argv[2] && resolve(process.argv[2]);
if (!packagePath) throw new Error('Usage: node --import tsx scripts/stage4-ui.mjs <package.tgz> [integration-report.json]');
const reportPath = resolve(process.argv[3] || join(cwd, '.test-output/integration-latest.json'));
const report = JSON.parse(await readFile(reportPath, 'utf8'));
const runDir = join(cwd, '.runtime', `stage4-ui-${Date.now()}`);
const home = join(runDir, 'home'), dataDir = join(runDir, 'models');
await mkdir(dataDir, { recursive: true });
const original = new DatabaseSync(join(report.dataDir, 'models.sqlite'), { readOnly: true });
assert.equal(original.prepare('SELECT COUNT(*) AS count FROM active_owner').get().count, 0, 'stop the CAD service before copying its test store');
original.close();
await cp(join(report.dataDir, 'versions'), join(dataDir, 'versions'), { recursive: true });
await copyFile(join(report.dataDir, 'models.sqlite'), join(dataDir, 'models.sqlite'));
const sessionId = 'freecad-stage4-ui-fixture';
const db = new DatabaseSync(join(dataDir, 'models.sqlite'));
db.prepare('UPDATE models SET session_id=?').run(sessionId);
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
const title = 'FreeCAD Stage 4 UI fixture';
const configPath = join(runDir, 'fixture.json');
const fixtureResult = join(runDir, 'fixture-result.json');
await writeFile(configPath, JSON.stringify({ cwd, reportPath, sessionId, title, fixtureResult }, null, 2));
const env = { ...process.env, DSH_HOME: home, DSH_FREECAD_DATA_DIR: dataDir, DSH_FREECAD_UI_FIXTURE: configPath };
async function command(args, filename) {
  const log = createWriteStream(join(runDir, filename));
  const child = spawn('dsh', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  const [code] = await once(child, 'exit'); log.end();
  assert.equal(code, 0, `dsh ${args.join(' ')} failed; inspect ${filename}`);
}
console.log(`Isolated run: ${runDir}`);
await command(['--profile', 'web', '--help'], 'help.log');
await command(['plugin', '--profile', 'web', 'add', packagePath], 'install.log');
const patch = [{ id: 'ui-settings-models', config: { credentialOnboarding: false } }, { insert: [{ id: 'freecad-ui-fixture', name: join(cwd, 'tests/dsh-plugin/web-fixture.mjs') }] }];
await writeFile(join(home, 'profiles/web/cordis.patch.yml'), JSON.stringify(patch, null, 2));
let server, browser, page;
const errors = [], previews = [], resources = [];
const result = { runDir, fixture: 'real CAD versions replayed without LLM; manual/conflict status seeded for UI acceptance only', sessionId, expectedVersions: [report.original.versionId, report.edited.versionId] };
try {
  const log = createWriteStream(join(runDir, 'server.log'));
  server = spawn('dsh', ['--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', async response => {
    if (response.url().includes('dsh-freecad')) resources.push({ path: new URL(response.url()).pathname, status: response.status() });
    if (new URL(response.url()).pathname === '/api/freecad/preview') {
      const body = await response.json().catch(() => null);
      previews.push({ status: response.status(), versionId: body?.result?.value?.versionId, ok: body?.result?.ok });
    }
  });
  await page.goto(launchUrl, { waitUntil: 'networkidle' });
  if (await page.getByRole('button', { name: '继续', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '继续', exact: true }).waitFor({ state: 'hidden', timeout: 10000 });
  }
  await page.keyboard.press('Escape');
  if (!await page.getByText(title, { exact: true }).isVisible()) await page.getByText('未分组', { exact: true }).click();
  await page.getByText(title, { exact: true }).first().click();
  const workspace = page.getByRole('region', { name: 'FreeCAD 工作记录', exact: true });
  await workspace.waitFor({ timeout: 20000 });
  await workspace.getByText('存在并发修改 · 等待选择', { exact: false }).waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('canvas').length === 3);
  result.cardsIncludingManual = await page.getByRole('button', { name: '放大预览', exact: true }).count();
  assert.equal(result.cardsIncludingManual, 3, 'two fixed transcript versions plus one manual/recovered preview');
  assert.equal(await workspace.getByRole('button', { name: '在 FreeCAD 中编辑', exact: true }).count(), 1);
  assert.ok(await workspace.getByText('人工保存', { exact: false }).count());
  assert.ok(await workspace.getByText('Fixture: saved file needs review; prior versions preserved.', { exact: true }).isVisible());
  result.manualVersionVisible = await workspace.innerText();
  await page.screenshot({ path: join(runDir, 'workspace-conflict.png'), fullPage: true });
  await workspace.locator('canvas').scrollIntoViewIfNeeded();
  await workspace.locator('canvas').screenshot({ path: join(runDir, 'manual-preview.png') });
  // A stale or omitted current baseline is never silently accepted by the owner route.
  const invalid = await page.evaluate(async ({ sessionId, versionId }) => {
    const response = await fetch('/api/freecad/select-current', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'ui-stale-baseline', method: 'freecad/select-current', payload: { sessionId, versionId, expectedCurrentVersionId: 'stale-fixture-version' } }) });
    return response.json();
  }, { sessionId, versionId: report.historical.versionId });
  assert.equal(invalid.result.ok, false);
  result.staleBaselineRejected = true;
  await workspace.getByRole('button', { name: '保留此当前版本', exact: true }).click();
  await workspace.getByRole('button', { name: '确认使用此版本', exact: true }).click();
  await workspace.getByText('已处理的并发版本', { exact: false }).waitFor({ timeout: 10000 });
  assert.equal(await workspace.getByRole('button', { name: '保留此当前版本', exact: true }).count(), 0);
  result.keepCurrentResolvedConflict = true;
  // Then explicitly choose the preserved manual version as the continuation base.
  const manualRow = workspace.getByRole('listitem').filter({ hasText: report.historical.versionId.slice(0, 8) });
  await manualRow.getByRole('button', { name: '继续使用此版本', exact: true }).click();
  await workspace.getByRole('button', { name: '确认使用此版本', exact: true }).click();
  await manualRow.getByText('当前版本', { exact: false }).waitFor({ timeout: 10000 });
  result.explicitManualVersionSelected = true;
  await workspace.getByRole('button', { name: '放大预览', exact: true }).click();
  await page.waitForFunction(() => {
    const canvases = [...document.querySelectorAll('canvas')];
    const box = canvases.at(-1)?.getBoundingClientRect();
    return canvases.length === 4 && box && box.width > 250 && box.right <= window.innerWidth && box.left > 0;
  });
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(runDir, 'workspace-selected.png'), fullPage: true });
  assert.ok(previews.some(item => item.versionId === report.original.versionId && item.ok));
  assert.ok(previews.some(item => item.versionId === report.edited.versionId && item.ok));
  assert.ok(previews.some(item => item.versionId === report.historical.versionId && item.ok));
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByRole('region', { name: 'FreeCAD 工作记录', exact: true }).waitFor({ timeout: 15000 });
  await page.getByRole('region', { name: 'FreeCAD 工作记录', exact: true }).getByRole('listitem').filter({ hasText: report.historical.versionId.slice(0, 8) }).getByText('当前版本', { exact: false }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('canvas').length >= 3);
  result.reloadedCards = await page.getByRole('button', { name: '放大预览', exact: true }).count();
  assert.equal(result.reloadedCards, 3, 'reload must not duplicate transcript cards or restored manual results');
  await page.screenshot({ path: join(runDir, 'workspace-reloaded.png'), fullPage: true });
  result.fixtureResult = JSON.parse(await readFile(fixtureResult, 'utf8'));
  assert.equal(result.fixtureResult.toolSchemas.length, 8);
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
  result.errors = errors; result.previews = previews; result.resources = resources;
  await writeFile(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
  if (result.passed) { await mkdir(join(cwd, '.test-output'), { recursive: true }); await writeFile(join(cwd, '.test-output/stage4-ui-latest.json'), JSON.stringify(result, null, 2)); }
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit'); server.kill('SIGTERM');
    const escalation = setTimeout(() => server.kill('SIGKILL'), 5000);
    await exited; clearTimeout(escalation);
  }
  console.log(`Evidence: ${join(runDir, 'result.json')}`);
}
