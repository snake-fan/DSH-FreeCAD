import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, readFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBridge, connectRpc } from '../../packages/core/src/bridge.js';
import { createServer, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

test('an unwritable bridge log rejects the task without an unhandled stream error or hanging child', { timeout: 5_000 }, async (t) => {
  const jobDir = await mkdtemp(join(tmpdir(), 'dsh-freecad-log-failure-'));
  t.after(() => rm(jobDir, { recursive: true, force: true }));
  // A directory at the log filename reliably fails open without depending on
  // permissions, user privileges or filling the test machine's filesystem.
  await mkdir(join(jobDir, 'freecad.log'));
  await assert.rejects(launchBridge({
    // No FreeCAD is launched. Node is an inert process substitute; the log's
    // asynchronous open error must be surfaced and its child cleaned up.
    executable: process.execPath,
    bridgeDir: jobDir,
    jobDir,
  }), (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EISDIR' || code === 'EPERM' || code === 'EACCES';
  });
});

test('detaching an editor never sends shutdown, aborts it, or kills it on later close', { timeout: 5_000 }, async (t) => {
  // A real child and socket exercise ownership transfer rather than mirroring
  // an implementation with a mock Bridge. Cleanup owns only this test child.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });
  const methods: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        methods.push(message.method);
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } }) + '\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, 'close');
  });
  const controller = new AbortController();
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const bridge = await connectRpc(address.port, 'test-token', child, controller.signal);
  await bridge.call('hello');
  await bridge.detach!();
  controller.abort();
  await bridge.close();
  await bridge.detach!();
  assert.deepEqual(methods, ['hello']);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  assert.ok(child.pid);
  assert.doesNotThrow(() => process.kill(child.pid!, 0));
  await assert.rejects(bridge.call('inspect'), /closed or cancelled/);
});

test('manual log creation fails before a persistent editor is spawned', async (t) => {
  const jobDir = await mkdtemp(join(tmpdir(), 'dsh-freecad-manual-log-'));
  t.after(() => rm(jobDir, { recursive: true, force: true }));
  await mkdir(join(jobDir, 'freecad.log'));
  await assert.rejects(launchBridge({ executable: process.execPath, bridgeDir: jobDir, jobDir, mode: 'manual' }),
    (error: unknown) => ['EISDIR', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? ''));
});

test('task children receive offscreen Qt before startup; explicit manual editors use the native platform', { skip: process.platform === 'win32', timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-freecad-background-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = join(root, 'probe.mjs');
  await writeFile(probe, `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.DSH_FREECAD_JOB_DIR + '/environment.json', JSON.stringify({mode: process.env.DSH_FREECAD_MODE, platform: process.env.QT_QPA_PLATFORM}));
`);
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const executable = join(root, 'fake-freecad');
  await writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(probe)}\n`); await chmod(executable, 0o700);
  const previous = process.env.QT_QPA_PLATFORM;
  process.env.QT_QPA_PLATFORM = 'offscreen';
  try {
    for (const mode of ['task', 'manual'] as const) {
      const jobDir = join(root, mode);
      await assert.rejects(launchBridge({ executable, jobDir, bridgeDir: root, mode }), /exited before handshake/);
      const environment = JSON.parse(await readFile(join(jobDir, 'environment.json'), 'utf8'));
      assert.equal(environment.mode, mode);
      assert.equal(environment.platform, mode === 'task' ? 'offscreen' : undefined);
    }
  } finally {
    if (previous === undefined) delete process.env.QT_QPA_PLATFORM; else process.env.QT_QPA_PLATFORM = previous;
  }
});
