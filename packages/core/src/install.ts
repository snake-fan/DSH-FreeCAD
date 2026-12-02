import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, readFile, readdir, rename, rm, chmod } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { durableWrite, syncDirectory } from './files.js';

const run = promisify(execFile);
const version = '1.1.4';
const releases: Record<string, { file: string; sha256: string }> = {
  'darwin-arm64': { file: 'FreeCAD_1.1.4-macOS-arm64-py311.dmg', sha256: '071343b4abb70492b75c973f41eaf1d2528f9b9c7ea018d22a4f46ae14d27ac0' },
  'darwin-x64': { file: 'FreeCAD_1.1.4-macOS-x86_64-py311.dmg', sha256: 'e173d0dcf47a5166b59cbb33adccf54cd751eb9ceaa2c86486230d0d079648c1' },
  'linux-arm64': { file: 'FreeCAD_1.1.4-Linux-aarch64-py311.AppImage', sha256: '675d1a4295b2183e0e1d816a4b5557dcb63aeced4e60aaa28d6c3686f4c71dc9' },
  'linux-x64': { file: 'FreeCAD_1.1.4-Linux-x86_64-py311.AppImage', sha256: 'f6dc6ba676e5ac96a565ebc8d657232f94c6158e85b4352141bd1a46f6b43434' },
  'win32-x64': { file: 'FreeCAD_1.1.4-Windows-x86_64-py311.7z', sha256: '4828741fc91ee37fafcdb97a1abacb18b04ba451ac4372d9ff7a7349b36f4d6d' },
};

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Managed user-directory installation; never replaces a system installation. */
export async function installFreeCad(dataDir: string, options: { cacheDir?: string; report?: (message: string) => void; signal?: AbortSignal } = {}): Promise<string> {
  options.signal?.throwIfAborted();
  const platform = `${process.platform}-${process.arch}`;
  const asset = releases[platform];
  if (!asset) throw new Error(`No pinned official FreeCAD package for ${platform}`);
  const runtime = resolve(dataDir, 'runtime');
  const destination = join(runtime, `${version}-${platform}`);
  const installationFile = join(runtime, 'installation.json');
  const publishInstallation = async (executable: string) => {
    const temporary = `${installationFile}.${randomUUID()}.tmp`;
    await durableWrite(temporary, JSON.stringify({ version, platform, executable, sha256: asset.sha256 }, null, 2));
    await rename(temporary, installationFile);
    await syncDirectory(runtime);
  };
  try {
    const installed = JSON.parse(await readFile(installationFile, 'utf8')) as { version: string; executable: string; sha256: string };
    if (installed.version === version && installed.sha256 === asset.sha256) {
      await access(installed.executable); return installed.executable;
    }
  } catch { /* No complete compatible managed installation. */ }
  // Recover an interrupted metadata commit without replacing a complete app.
  try {
    const complete = JSON.parse(await readFile(join(destination, 'complete.json'), 'utf8')) as {
      version: string; platform: string; sha256: string; relativeExecutable: string;
    };
    if (complete.version === version && complete.platform === platform && complete.sha256 === asset.sha256) {
      const executable = resolve(destination, complete.relativeExecutable);
      if (!executable.startsWith(destination + sep)) throw new Error('Invalid managed executable path');
      await access(executable);
      await publishInstallation(executable);
      options.report?.('Recovered the completed FreeCAD installation');
      return executable;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const cache = resolve(options.cacheDir ?? join(runtime, 'downloads'));
  await mkdir(cache, { recursive: true });
  await mkdir(runtime, { recursive: true });
  const download = join(cache, asset.file);
  let valid = false;
  try { valid = (await sha256(download)) === asset.sha256; } catch { /* download required */ }
  if (!valid) {
    options.report?.(`Downloading official FreeCAD ${version} (${platform})`);
    const response = await fetch(`https://github.com/FreeCAD/FreeCAD/releases/download/${version}/${asset.file}`, { signal: options.signal });
    if (!response.ok || !response.body) throw new Error(`FreeCAD download failed: HTTP ${response.status}`);
    const temporary = `${download}.partial`;
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(temporary), { signal: options.signal });
    if ((await sha256(temporary)) !== asset.sha256) {
      await rm(temporary, { force: true }); throw new Error('FreeCAD download SHA-256 does not match the pinned release');
    }
    await rename(temporary, download);
  }
  options.report?.('Verified SHA-256; preparing the managed installation');
  options.signal?.throwIfAborted();
  const stage = `${destination}.staging`;
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  let relativeExecutable: string;
  if (process.platform === 'darwin') {
    const mount = join(runtime, 'mount-freecad');
    await mkdir(mount, { recursive: true });
    await run('hdiutil', ['attach', download, '-readonly', '-nobrowse', '-mountpoint', mount], { timeout: 180_000, signal: options.signal });
    try {
      const app = (await readdir(mount)).find(name => name.endsWith('.app'));
      if (!app) throw new Error('The FreeCAD disk image contains no application bundle');
      await run('ditto', [join(mount, app), join(stage, 'FreeCAD.app')], { timeout: 300_000, signal: options.signal });
    } finally { await run('hdiutil', ['detach', mount], { timeout: 30_000 }); }
    relativeExecutable = 'FreeCAD.app/Contents/MacOS/FreeCAD';
  } else if (process.platform === 'linux') {
    const { copyFile } = await import('node:fs/promises');
    await copyFile(download, join(stage, 'FreeCAD.AppImage'));
    await chmod(join(stage, 'FreeCAD.AppImage'), 0o755);
    relativeExecutable = 'FreeCAD.AppImage';
  } else {
    // Windows bsdtar can read 7z; otherwise use an existing 7-Zip installation.
    try { await run('tar', ['-xf', download, '-C', stage], { timeout: 180_000, signal: options.signal }); }
    catch {
      options.signal?.throwIfAborted();
      await run('7z', ['x', '-y', `-o${stage}`, download], { timeout: 180_000, signal: options.signal });
    }
    const entries = await readdir(stage, { recursive: true });
    const executable = entries.find(name => /(^|[\\/])bin[\\/]FreeCAD\.exe$/i.test(name));
    if (!executable) throw new Error('FreeCAD executable not found after extraction');
    relativeExecutable = executable;
  }
  await access(join(stage, relativeExecutable));
  options.signal?.throwIfAborted();
  await durableWrite(join(stage, 'complete.json'), JSON.stringify({ version, platform, sha256: asset.sha256, relativeExecutable }));
  await syncDirectory(stage);
  // Never overwrite a complete installation. A failed staging directory can be retried.
  try { await access(destination); throw new Error(`Managed destination already exists without matching installation metadata: ${destination}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await rename(stage, destination);
  await syncDirectory(runtime);
  const executable = join(destination, relativeExecutable);
  await publishInstallation(executable);
  options.report?.(`FreeCAD ready: ${executable}`);
  return executable;
}
