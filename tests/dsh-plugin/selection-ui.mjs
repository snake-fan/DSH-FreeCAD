/** Real native composer and canvas test in an isolated official DSH installation. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from '@playwright/test';
const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const packagePath = process.argv[2] && resolve(process.argv[2]);
if (!packagePath) throw new Error('Usage: node tests/dsh-plugin/selection-ui.mjs <package.tgz> [integration-report.json]');
const reportPath = resolve(process.argv[3] || join(cwd, '.test-output/integration-latest.json'));
const report = JSON.parse(await readFile(reportPath, 'utf8'));
const runDir = join(cwd, '.runtime', `selection-ui-${Date.now()}`);
const home = join(runDir, 'home'), dataDir = join(runDir, 'models');
await mkdir(dataDir, { recursive: true });
const original = new DatabaseSync(join(report.dataDir, 'models.sqlite'), { readOnly: true });
assert.equal(original.prepare('SELECT COUNT(*) AS count FROM active_owner').get().count, 0, 'stop the CAD service before copying its test store');
original.close();
await cp(join(report.dataDir, 'versions'), join(dataDir, 'versions'), { recursive: true });
await copyFile(join(report.dataDir, 'models.sqlite'), join(dataDir, 'models.sqlite'));
const sessionId = 'freecad-ui-fixture';
const db = new DatabaseSync(join(dataDir, 'models.sqlite'));
db.prepare('UPDATE models SET session_id=?').run(sessionId);
for (const row of db.prepare('SELECT id,payload FROM versions').all()) {
  const value = JSON.parse(row.payload);
  value.sessionId = sessionId;
  value.modelPath = value.modelPath.replace(report.dataDir, dataDir);
  value.previewPath = value.previewPath.replace(report.dataDir, dataDir);
  db.prepare('UPDATE versions SET payload=? WHERE id=?').run(JSON.stringify(value), row.id);
}
db.close();
const title = 'FreeCAD UI fixture';
const configPath = join(runDir, 'fixture.json');
const fixtureResult = join(runDir, 'fixture-result.json');
await writeFile(configPath, JSON.stringify({ cwd, reportPath, sessionId, title, fixtureResult }, null, 2));
const env = { ...process.env, DSH_HOME: home, DSH_FREECAD_DATA_DIR: dataDir, DSH_FREECAD_UI_FIXTURE: configPath };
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
const patch = [{ insert: [{ id: 'freecad-ui-fixture', name: join(cwd, 'tests/dsh-plugin/web-fixture.mjs') }] }];
await writeFile(join(home, 'profiles/web/cordis.patch.yml'), JSON.stringify(patch, null, 2));
let server, browser, page;
const errors = [], previews = [], resources = [];
const result = { runDir, fixture: 'real CAD versions replayed without LLM', sessionId, expectedVersions: [report.original.versionId, report.edited.versionId] };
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
  await page.getByRole('button', { name: '放大预览', exact: true }).last().waitFor({ timeout: 15000 });
  await page.locator('.fc-card[data-expanded="false"] .fc-preview-slot').last().scrollIntoViewIfNeeded();
  await page.locator('.fc-card[data-expanded="false"] canvas').last().waitFor();
  result.inlineCards = await page.getByRole('button', { name: '放大预览', exact: true }).count();
  assert.equal(result.inlineCards, 2);
  await page.screenshot({ path: join(runDir, 'inline.png'), fullPage: true });
  await page.getByRole('button', { name: '放大预览', exact: true }).last().click();
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.fc-card[data-expanded="true"] canvas');
    if (!canvas) return false;
    const box = canvas.getBoundingClientRect();
    return box.width > 250 && box.height > 250 && box.left > 0 && box.right <= window.innerWidth;
  });
  // DSH animates the sidebar and ResizeObserver refits the WebGL camera.
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(runDir, 'expanded.png'), fullPage: true });
  result.expandedCanvases = await page.locator('canvas').count();
  const expandedCanvas = page.locator('.fc-card[data-expanded="true"] canvas');
  const box = await expandedCanvas.boundingBox();
  assert.ok(box);
  // With the fitted isometric bracket this point lies inside the upright face.
  await expandedCanvas.click({ position: { x: box.width * 0.4, y: box.height * 0.4 } });
  await page.waitForFunction(() => window.__freecadSelectionTest?.state().occurrences.some(item => item.source === 'freecad'));
  const editor = page.locator('[contenteditable="true"]').first();
  result.selectedReference = await editor.innerText();
  assert.match(result.selectedReference, /MountingHole.*Face/);
  const refs = () => page.evaluate(() => window.__freecadSelectionTest.state().occurrences.filter(item => item.source === 'freecad'));
  const waitCount = async count => page.waitForFunction(count => window.__freecadSelectionTest.state().occurrences.filter(item => item.source === 'freecad').length === count, count);
  const originalReference = (await refs())[0];
  let secondPoint;
  for (const [x, y] of [[0.6, 0.7], [0.55, 0.62], [0.45, 0.7], [0.6, 0.5]]) {
    await expandedCanvas.click({ position: { x: box.width * x, y: box.height * y }, modifiers: ['Shift'] });
    await page.waitForTimeout(80);
    if ((await refs()).length === 2) { secondPoint = { x: box.width * x, y: box.height * y }; break; }
  }
  assert.ok(secondPoint, 'Shift must add a distinct native reference');
  await expandedCanvas.click({ position: { x: box.width * 0.4, y: box.height * 0.4 } });
  await waitCount(1);
  assert.equal((await refs())[0].ref, originalReference.ref, 'normal click replaces the prior set');
  await expandedCanvas.click({ position: secondPoint, modifiers: ['Shift'] });
  await waitCount(2);
  await expandedCanvas.click({ position: { x: box.width * 0.4, y: box.height * 0.4 }, modifiers: ['Control'] });
  await waitCount(1);
  assert.notEqual((await refs())[0].ref, originalReference.ref, 'Ctrl removes the clicked native reference');
  await expandedCanvas.click({ position: { x: 8, y: 8 } });
  await waitCount(0);
  result.canvasSelection = { normalReplaces: true, shiftAdds: true, ctrlRemoves: true, blankClears: true };

  // A real browser-owned attachment must survive selection edits too.
  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.setInputFiles({ name: 'selection-attachment.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64') });
  await page.waitForFunction(() => window.__freecadSelectionTest.state().attachmentIds.length === 1);

  // Insert through published APIs; the plugin under test never receives a Lexical editor.
  await page.evaluate(reference => {
    const probe = window.__freecadSelectionTest;
    probe.plain('保留正文 first line\nsecond line ');
    probe.quote('引文第一行\n引文第二行');
    probe.insert({ source: 'selection-test-file', ref: 'other', label: 'other-file', clipboardText: '@other-file' });
    const { occurrenceId, offset, length, ...chip } = reference;
    probe.insert(chip); probe.insert(chip);
    probe.claim();
  }, originalReference);
  await waitCount(2);
  const before = await page.evaluate(() => window.__freecadSelectionTest.state());
  const quoteCount = await editor.locator('[data-composer-quote]').count();
  assert.equal(before.phase, 'claimed');
  assert.equal(before.attachmentIds.length, 1);
  assert.equal(quoteCount, 1, 'the draft contains a real atomic quote');
  await expandedCanvas.click({ position: { x: 8, y: 8 } });
  await waitCount(0);
  const after = await page.evaluate(() => window.__freecadSelectionTest.state());
  assert.equal(after.draft, before.draft.replaceAll(originalReference.clipboardText, ''));
  assert.deepEqual(after.claim, before.claim);
  assert.deepEqual(after.attachmentIds, before.attachmentIds);
  assert.equal(after.occurrences.length, 1);
  assert.equal(after.occurrences[0].source, 'selection-test-file');
  assert.equal(after.occurrences[0].occurrenceId, before.occurrences.find(item => item.source === 'selection-test-file').occurrenceId);
  assert.equal(await editor.locator('[data-composer-quote]').count(), quoteCount);
  await editor.focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await waitCount(1);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await waitCount(2);
  assert.equal((await page.evaluate(() => window.__freecadSelectionTest.state())).draft, before.draft);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+Shift+z');
  await waitCount(1);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+Shift+z');
  await waitCount(0);
  result.nativeDraftSafety = { quote: true, command: true, body: true, attachment: true, otherSource: true, duplicateRemoval: true, undoRedo: true };
  await page.evaluate(reference => {
    const probe = window.__freecadSelectionTest;
    probe.plain('pending local fixture command ');
    const { occurrenceId, offset, length, ...chip } = reference;
    probe.insert(chip);
    probe.claim(true);
    probe.actions.submit();
  }, originalReference);
  await page.waitForFunction(() => window.__freecadSelectionTest.state().phase === 'submitting' && window.__freecadSelectionTest.releaseReady());
  const lockedDraft = await page.evaluate(() => window.__freecadSelectionTest.state());
  await expandedCanvas.click({ position: { x: 8, y: 8 } });
  await page.getByText('消息正在提交，请稍后再选择模型。', { exact: true }).last().waitFor();
  const stillLocked = await page.evaluate(() => window.__freecadSelectionTest.state());
  assert.equal(stillLocked.draftRev, lockedDraft.draftRev);
  assert.equal(stillLocked.draft, lockedDraft.draft);
  assert.deepEqual(stillLocked.occurrences, lockedDraft.occurrences);
  await page.evaluate(() => window.__freecadSelectionTest.release());
  await page.waitForFunction(() => window.__freecadSelectionTest.state().phase === 'claimed');
  await expandedCanvas.click({ position: { x: 8, y: 8 } });
  await waitCount(0);
  result.submissionLock = true;
  await page.screenshot({ path: join(runDir, 'reference.png'), fullPage: true });
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByRole('button', { name: '放大预览', exact: true }).last().waitFor({ timeout: 15000 });
  result.reloadedCards = await page.getByRole('button', { name: '放大预览', exact: true }).count();
  assert.equal(result.reloadedCards, 2);
  // Working cards now deliberately follow the current file, including after reload.
  assert.ok(previews.some(item => item.versionId === report.edited.versionId && item.ok));
  result.fixtureResult = JSON.parse(await readFile(fixtureResult, 'utf8'));
  assert.ok(result.fixtureResult.toolSchemas.length >= 18);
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
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit'); server.kill('SIGTERM');
    const escalation = setTimeout(() => server.kill('SIGKILL'), 5000);
    await exited; clearTimeout(escalation);
  }
  console.log(`Evidence: ${join(runDir, 'result.json')}`);
}
