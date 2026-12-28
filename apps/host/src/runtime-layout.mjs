import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cp, stat } from 'node:fs/promises';

const builtinGhostsResource = 'builtin-ghosts';

export async function stageHostBuiltinGhostSeeds(desktopDir, releaseResources) {
  const source = path.join(desktopDir, 'resources', builtinGhostsResource);
  const entry = await stat(source).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!entry) return;
  if (!entry.isDirectory()) throw new Error('Host built-in plugin seeds must be a directory');
  await cp(source, path.join(releaseResources, builtinGhostsResource), { recursive: true, dereference: true });
}

const release = typeof __CINDY_HOST_RELEASE__ === 'undefined' ? null : __CINDY_HOST_RELEASE__;
const root = release
  ? fileURLToPath(new URL('..', import.meta.url))
  : fileURLToPath(new URL('../../..', import.meta.url));
let cachedSourceDesktopVersion;

function readSourceDesktopVersion(desktop) {
  if (cachedSourceDesktopVersion === undefined) {
    cachedSourceDesktopVersion = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8')).version;
  }
  return cachedSourceDesktopVersion;
}

export function hostReleaseRegion() {
  return release?.region ?? null;
}

export function hostPackagedReleaseIdentity() {
  if (!release || typeof release.version !== 'string' || typeof release.commit !== 'string') return null;
  return {
    version: release.version,
    commit: release.commit,
    ...(typeof release.region === 'string' ? { region: release.region } : {}),
  };
}

export function resolveSourceElectronBinary() {
  try {
    const manifest = createRequire(new URL('../../desktop/package.json', import.meta.url)).resolve('electron/package.json');
    const directory = path.dirname(manifest);
    const dist = path.join(directory, 'dist');
    const binary = path.resolve(dist, fs.readFileSync(path.join(directory, 'path.txt'), 'utf8').trim());
    return binary.startsWith(dist + path.sep) && fs.statSync(binary).isFile() ? binary : null;
  } catch {
    return null;
  }
}

export function hostSavedTeamsToolsEnabled(layout, teamMode) {
  return !layout.packaged && teamMode === '1';
}

export function hostRuntimeLayout() {
  if (release && (release.platform !== process.platform || release.arch !== process.arch
      || release.modules !== process.versions.modules)) {
    throw new Error('HOST_RELEASE_PLATFORM_MISMATCH: use the bundled Node runtime for this platform');
  }
  const desktop = path.join(root, 'apps', 'desktop');
  const resource = (...parts) => path.join(root, 'resources', ...parts);
  const vec = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'darwin' ? 'vec0.dylib' : 'vec0.so';
  return {
    packaged: Boolean(release),
    commit: typeof release?.commit === 'string' ? release.commit : undefined,
    region: typeof release?.region === 'string' ? release.region : undefined,
    sshManagerBundles: {
      cc: release ? resource('ssh-managers', 'cc-mgr.mjs') : path.join(root, 'packages/maker-cc-manager/dist/cc-mgr.mjs'),
      pi: release ? resource('ssh-managers', 'pi-manager.mjs') : path.join(root, 'packages/maker-pi-manager/dist/pi-manager.mjs'),
    },
    version: release?.version ?? readSourceDesktopVersion(desktop),
    configDir: release ? resource('config') : path.join(root, 'config'),
    drizzleDir: release ? resource('drizzle') : path.join(desktop, 'drizzle'),
    systemSkillsDir: release ? resource('system-skills') : path.join(desktop, 'resources', 'system-skills'),
    botPackagesDir: release ? resource('bot-packages') : path.join(desktop, 'resources', 'bot-packages'),
    builtinGhostsDir: release ? resource(builtinGhostsResource) : path.join(desktop, 'resources', builtinGhostsResource),
    sqliteVecPath: release ? resource('native', vec) : path.join(desktop, 'native', 'sqlite-vec', `${process.platform}-${process.arch}`, vec),
    webDir: release ? resource('web') : path.join(desktop, '.vite', 'renderer', 'main_window'),
    shimPath: release ? resource('web', 'shim.js') : path.join(root, 'apps', 'web', 'shim.js'),
    sessionImportProbe: release ? path.join(root, 'bin', 'session-import-probe.cjs') : path.join(desktop, 'src/main/session-import/importDirectoryProcess.ts'),
    svgPreview: release ? path.join(root, 'bin', 'svg-preview.cjs') : path.join(desktop, 'src/main/cindy-media/svgPreviewProcess.ts'),
    snapshotWorker: release ? path.join(root, 'bin', 'snapshot-worker.cjs') : path.join(desktop, 'src', 'main', 'cindy-brain', 'ghostSnapshotWorkerProcess.ts'),
    wechatSilkWorker: release ? path.join(root, 'bin', 'silk-worker.mjs') : path.join(desktop, 'src', 'main', 'im', 'wechat', 'silkWorker.ts'),
    openclawCronWorker: release ? path.join(root, 'bin', 'openclaw-cron-worker.mjs')
      : path.join(desktop, 'src', 'main', 'bot-import', 'openclawCronWorker.ts'),
    libraryWorker: release ? path.join(root, 'bin', 'library-worker.mjs') : null,
    windowsProcessJobAddon: process.platform !== 'win32' ? null : release
      ? resource('windows-process-job', 'cindy-windows-process-job.node')
      : path.join(desktop, 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node'),
    posixScopeLauncher: process.platform === 'win32' ? null : release
      ? resource('posix-scope-launcher', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher')
      : path.join(desktop, 'native', 'posix-scope-launcher', 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'),
    dbSlimmingWorker: release ? path.join(root, 'bin', 'db-slimming-worker.mjs')
      : path.join(root, 'apps', 'host', 'src', 'agent', 'wave4', 'databaseSlimmingWorkerEntry.ts'),
    directoryPinBinary: release ? resource('tools', 'windows-directory-pin', 'directory_pin.node')
      : path.join(desktop, 'resources/tools/windows-directory-pin/directory_pin.node'),
    atomicRenameBinary: release ? resource('tools', 'windows-atomic-rename', 'cindy-windows-atomic-rename.exe') : null,
    atomicRenameSource: release ? null : path.join(desktop, 'native', 'windows-atomic-rename', 'main.rs'),
    nodeWorker: release ? path.join(root, 'bin', 'node-worker.cjs') : null,
    piSubagentRunner: release ? path.join(root, 'bin', 'pi-subagent-runner.cjs') : path.join(root, 'apps', 'host', 'src', 'agent', 'pi-subagent-runner-process.cts'),
    pluginBridge: release ? resource('plugin-bridge.js') : null,
    powerWorker: release ? path.join(root, 'bin', 'power-worker.cjs') : null,
    agentNetWorker: release ? path.join(root, 'bin', 'agent-net-worker.mjs') : path.join(root, 'packages', 'agent-net', 'dist', 'node-worker.mjs'),
    agentNetCore: release ? resource('agent-net', 'core.wasm') : path.join(root, 'packages', 'agent-net-core', 'dist', 'core.wasm'),
    credentialScript: release ? path.join(root, 'bin', 'electron-codec.cjs') : path.join(root, 'apps', 'host', 'src', 'credentials', 'electron-codec.cjs'),
    proxyWorker: release?.electronBinary ? path.join(root, 'bin', 'chromium-proxy-worker.cjs') : null,
    electronBinary: release?.electronBinary ? path.join(root, release.electronBinary) : null,
    chromiumExecutable: release?.chromiumExecutable ? path.join(root, release.chromiumExecutable) : null,
    chromiumInventory: release?.chromiumExecutable
      ? { inventory: path.join(root, 'SHA256SUMS.json'), entry: release.chromiumExecutable } : undefined,
    harnessRoot: release ? resource('harnesses') : path.join(root, 'apps'),
  };
}

export function hasAgentNetRuntimeAssets(layout, fileExists = fs.existsSync) {
  return Boolean(layout.packaged) || (fileExists(layout.agentNetWorker) && fileExists(layout.agentNetCore));
}
