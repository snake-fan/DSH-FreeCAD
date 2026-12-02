import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { access, mkdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createConnection, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export interface Bridge {
  call<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export interface LaunchOptions {
  executable: string;
  bridgeDir: string;
  jobDir: string;
  signal?: AbortSignal;
}

export class BridgeRpcError extends Error {
  constructor(message: string, public code: number, public data?: unknown) {
    super(message);
    this.name = 'BridgeRpcError';
  }
}

export async function findFreeCad(configured?: string): Promise<string | null> {
  const candidates = [configured, process.env.DSH_FREECAD_EXECUTABLE];
  if (process.platform === 'darwin') candidates.push('/Applications/FreeCAD.app/Contents/MacOS/FreeCAD');
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
      if (base) candidates.push(join(base, 'FreeCAD 1.1', 'bin', 'FreeCAD.exe'));
    }
  }
  const { delimiter } = await import('node:path');
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    if (folder) candidates.push(join(folder, process.platform === 'win32' ? 'FreeCAD.exe' : 'freecad'));
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      return resolve(candidate);
    } catch { /* next installation */ }
  }
  return null;
}

export async function launchBridge(options: LaunchOptions): Promise<Bridge> {
  options.signal?.throwIfAborted();
  await mkdir(options.jobDir, { recursive: true });
  const token = randomBytes(32).toString('hex');
  const portFile = join(options.jobDir, 'bridge-port.json');
  const log = createWriteStream(join(options.jobDir, 'freecad.log'), { flags: 'a' });
  const child = spawn(options.executable, [
    '--user-cfg', join(options.jobDir, 'user.cfg'),
    '--system-cfg', join(options.jobDir, 'system.cfg'),
    join(options.bridgeDir, 'startup.FCMacro'),
  ], {
    cwd: options.jobDir,
    env: { ...process.env, DSH_FREECAD_TOKEN: token, DSH_FREECAD_JOB_DIR: options.jobDir,
      DSH_FREECAD_PORT_FILE: portFile, DSH_FREECAD_PYTHON_PATH: options.bridgeDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  let loggingError: Error | undefined;
  log.on('error', error => {
    loggingError = error;
    // A log failure is a task failure; never let an unhandled stream error crash DSH.
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  const stop = () => { if (child.exitCode === null) child.kill(); };
  options.signal?.addEventListener('abort', stop, { once: true });
  try {
    const deadline = Date.now() + 90_000;
    let port = 0;
    while (!port) {
      options.signal?.throwIfAborted();
      if (spawnError) throw spawnError;
      if (loggingError) throw loggingError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`FreeCAD exited before handshake (${child.exitCode ?? child.signalCode}); see ${options.jobDir}/freecad.log`);
      try {
        const info = JSON.parse(await readFile(portFile, 'utf8')) as { port: number; protocolVersion: number };
        if (info.protocolVersion !== 1 || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535) {
          throw new Error('Unsupported FreeCAD bridge handshake');
        }
        port = info.port;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (Date.now() > deadline) throw new Error(`FreeCAD startup timed out; see ${options.jobDir}/freecad.log`);
      if (!port) await delay(100);
    }
    const rpc = await connectRpc(port, token, child, options.signal);
    await rpc.call('hello');
    return {
      call: async <T>(method: string, params?: Record<string, unknown>) => {
        if (loggingError) throw loggingError;
        try { return await rpc.call<T>(method, params); }
        catch (error) { throw loggingError ?? error; }
      },
      close: async () => {
        options.signal?.removeEventListener('abort', stop);
        await rpc.close();
        log.end();
      },
    };
  } catch (error) {
    options.signal?.removeEventListener('abort', stop);
    await terminateChild(child);
    log.end();
    throw error;
  }
}

export async function connectRpc(port: number, token: string, child?: ChildProcess, signal?: AbortSignal): Promise<Bridge> {
  const socket: Socket = createConnection({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  let nextId = 1;
  let buffer = '';
  let closed = false;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const failAll = (error: Error) => {
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(error); }
    pending.clear();
  };
  socket.setEncoding('utf8');
  socket.on('error', failAll);
  socket.on('close', () => { closed = true; failAll(new Error('FreeCAD bridge disconnected')); });
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 64 * 1024 * 1024) { socket.destroy(new Error('FreeCAD response exceeds 64 MiB')); return; }
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try {
        const response = JSON.parse(line) as { id?: number; result?: unknown; error?: { code: number; message: string; data?: unknown } };
        if (response.id === undefined) continue; // Notifications are separate from request completion.
        const call = pending.get(response.id);
        if (!call) continue;
        pending.delete(response.id); clearTimeout(call.timer);
        if (response.error) call.reject(new BridgeRpcError(response.error.message, response.error.code, response.error.data));
        else call.resolve(response.result);
      } catch { socket.destroy(new Error('Invalid JSON received from FreeCAD')); }
    }
  });
  const abort = () => socket.destroy(new Error('FreeCAD operation cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  const call = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    if (closed || signal?.aborted) return Promise.reject(new Error('FreeCAD bridge is closed or cancelled'));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`FreeCAD operation timed out: ${method}`)); }, 90_000);
      pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, token } }) + '\n');
    });
  };
  return {
    call,
    close: async () => {
      signal?.removeEventListener('abort', abort);
      if (!closed && !signal?.aborted) {
        await Promise.race([call('shutdown').catch(() => undefined), delay(500)]);
      }
      closed = true; socket.destroy(); failAll(new Error('FreeCAD bridge closed'));
      if (child) await terminateChild(child);
    },
  };
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  child.kill();
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(1500)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(1500)]);
  }
}
