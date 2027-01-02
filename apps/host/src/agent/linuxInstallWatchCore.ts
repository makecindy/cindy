import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recognizeLinuxDebDesktopName } from '../../../desktop/src/main/linuxDesktopName.js';
import { linuxUserDesktopName, recognizeLinuxUserInstallation } from '../../../desktop/src/main/linuxInstallation.js';
import { desktopExecValue } from '../../../desktop/src/main/linux-login-item.js';
const LOGIN_ITEM_MARKER = 'X-Cindy-Login-Item=true';
export const DEFAULT_LINUX_INSTALL_WATCH_INTERVAL_MS = 30_000, DEFAULT_LINUX_INSTALL_WATCH_MISSES = 3;
export type LinuxInstallWatchFs = {
  lstat(target: string): Promise<{ isFile(): boolean; uid: number }>; stat(target: string): Promise<unknown>;
  readFile(target: string, encoding: 'utf8'): Promise<string>; rm(target: string, opts?: { force?: boolean }): Promise<void>;
  readdir?(target: string): Promise<string[]>;
};
export type LinuxAutostartTarget = Readonly<{ file: string; exec: string }>;
export type LinuxManagedInstall = Readonly<{
  kind: 'user' | 'deb' | 'macos' | 'other'; scriptPath: string; userMarkerPath?: string; userCurrentScriptPath?: string;
  appBundlePath?: string; volumeRoot?: string; updateSwapPrefix?: string; autostart: LinuxAutostartTarget | null;
}>;
export type LinuxInstallWatchOptions = {
  packaged: boolean; managed: boolean; scriptPath?: string; platform?: NodeJS.Platform; home?: string; uid?: number; env?: NodeJS.ProcessEnv; intervalMs?: number; requiredMisses?: number;
  fs?: LinuxInstallWatchFs; realpathSync?: (target: string) => string; recognizeUser?: typeof recognizeLinuxUserInstallation; recognizeDeb?: typeof recognizeLinuxDebDesktopName;
  hasDesktopClient?: () => boolean | undefined;
  onUninstall(): void; log?: { info?(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void };
};
const probe = async (check: () => Promise<unknown>): Promise<'present' | 'missing' | 'error'> => {
  try { await check(); return 'present'; } catch (e) { return (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'missing' : 'error'; }
};
export function resolveLinuxManagedInstall(scriptPath: string | undefined, opts: Pick<LinuxInstallWatchOptions, 'home' | 'uid' | 'env' | 'realpathSync' | 'recognizeUser' | 'recognizeDeb'> = {}): LinuxManagedInstall | null {
  if (!scriptPath || !path.isAbsolute(scriptPath)) return null;
  const realpathSync = opts.realpathSync ?? fs.realpathSync;
  let resolved: string; try { resolved = realpathSync(scriptPath); } catch { return null; }
  const binDir = path.dirname(resolved), hostDir = path.dirname(binDir), resDir = path.dirname(hostDir), appRoot = path.dirname(resDir);
  if (path.basename(resolved) !== 'host.mjs' || path.basename(binDir) !== 'bin' || path.basename(hostDir) !== 'cindy-host' || path.basename(resDir) !== 'resources') return null;
  const home = opts.home ?? os.homedir(), uid = opts.uid ?? process.getuid?.() ?? -1, env = opts.env ?? process.env;
  const autoDir = path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, '.config'), 'autostart');
  const exe = path.join(appRoot, 'Cindy'), user = (opts.recognizeUser ?? recognizeLinuxUserInstallation)(exe, home, uid);
  if (user) return {
    kind: 'user', scriptPath: resolved, userMarkerPath: path.join(user.prefix, '.cindy-user-install'),
    userCurrentScriptPath: path.join(user.prefix, 'current', 'resources', 'cindy-host', 'bin', 'host.mjs'),
    autostart: { file: path.join(autoDir, linuxUserDesktopName(user.prefix)), exec: path.join(user.prefix, 'launch') },
  };
  const deb = (opts.recognizeDeb ?? recognizeLinuxDebDesktopName)(exe, realpathSync);
  return deb?.endsWith('.desktop')
    ? { kind: 'deb', scriptPath: resolved, autostart: { file: path.join(autoDir, deb), exec: `/usr/bin/${deb.slice(0, -8)}` } }
    : { kind: 'other', scriptPath: resolved, autostart: null };
}
export function resolveMacosManagedInstall(scriptPath: string | undefined, opts: Pick<LinuxInstallWatchOptions, 'realpathSync'> = {}): LinuxManagedInstall | null {
  if (!scriptPath || !path.isAbsolute(scriptPath)) return null;
  let resolved: string; try { resolved = (opts.realpathSync ?? fs.realpathSync)(scriptPath); } catch { return null; }
  if (resolved.includes('/AppTranslocation/')) return null;
  const binDir = path.dirname(resolved), hostDir = path.dirname(binDir), resDir = path.dirname(hostDir), contentsDir = path.dirname(resDir), appBundle = path.dirname(contentsDir);
  if (path.basename(resolved) !== 'host.mjs' || path.basename(binDir) !== 'bin' || path.basename(hostDir) !== 'cindy-host' || path.basename(resDir) !== 'Resources' || path.basename(contentsDir) !== 'Contents' || !path.basename(appBundle).endsWith('.app')) return null;
  const vol = /^\/Volumes\/([^/]+)\//.exec(appBundle);
  return { kind: 'macos', scriptPath: resolved, appBundlePath: appBundle, volumeRoot: vol ? `/Volumes/${vol[1]}` : undefined, updateSwapPrefix: `.${path.basename(appBundle)}.cindy-update-`, autostart: null };
}
export async function isLinuxInstallMissing(target: LinuxManagedInstall, fsApi: LinuxInstallWatchFs = fs.promises): Promise<boolean> {
  if (await probe(() => fsApi.lstat(target.scriptPath)) !== 'missing') return false;
  if (target.kind === 'macos' && target.appBundlePath) {
    if (await probe(() => fsApi.lstat(target.appBundlePath!)) !== 'missing') return false;
    if (target.volumeRoot && await probe(() => fsApi.lstat(target.volumeRoot!)) !== 'present') return false;
    try {
      const entries = await (fsApi.readdir ?? fs.promises.readdir)(path.dirname(target.appBundlePath));
      if (target.updateSwapPrefix && entries.some(name => name.startsWith(target.updateSwapPrefix!))) return false;
    } catch (e) { if ((e as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return false; }
    return true;
  }
  if (target.kind !== 'user' || !target.userMarkerPath || !target.userCurrentScriptPath) return true;
  const [marker, current] = await Promise.all([probe(() => fsApi.lstat(target.userMarkerPath!)), probe(() => fsApi.stat(target.userCurrentScriptPath!))]);
  return marker !== 'error' && current !== 'error' && (marker === 'missing' || current === 'missing');
}
export async function cleanupRemovedLinuxAutostart(target: LinuxAutostartTarget | null, uid: number, fsApi: LinuxInstallWatchFs = fs.promises): Promise<boolean> {
  if (!target || await probe(() => fsApi.lstat(target.exec)) !== 'missing') return false;
  try {
    const stat = await fsApi.lstat(target.file);
    if (!stat.isFile() || (uid >= 0 && stat.uid !== uid)) return false;
    const lines = (await fsApi.readFile(target.file, 'utf8')).split(/\r?\n/).map(line => line.trim());
    if (!lines.includes(LOGIN_ITEM_MARKER)) return false;
    let inMain = false, execValue: string | undefined;
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) { inMain = line === '[Desktop Entry]'; continue; }
      const eq = line.indexOf('=');
      if (inMain && execValue === undefined && eq > 0 && line.slice(0, eq).trim() === 'Exec') execValue = line.slice(eq + 1).trim();
    }
    if (execValue !== desktopExecValue(target.exec) || await probe(() => fsApi.lstat(target.exec)) !== 'missing') return false;
    await fsApi.rm(target.file, { force: true }); return true;
  } catch { return false; }
}
export function startLinuxInstallWatch(opts: LinuxInstallWatchOptions) {
  const platform = opts.platform ?? process.platform;
  const target = opts.packaged && opts.managed ? (platform === 'linux' ? resolveLinuxManagedInstall(opts.scriptPath, opts) : platform === 'darwin' ? resolveMacosManagedInstall(opts.scriptPath, opts) : null) : null;
  if (!target) return { target: null, tick: async () => false, dispose() {}, cleanupAutostartIfUninstalled: async () => false };
  const fsApi = opts.fs ?? fs.promises, uid = opts.uid ?? process.getuid?.() ?? -1, required = Math.max(2, opts.requiredMisses ?? DEFAULT_LINUX_INSTALL_WATCH_MISSES);
  const desktopConnected = (): boolean => {
    if (!opts.hasDesktopClient) return false;
    try { return opts.hasDesktopClient() !== false; } catch { return true; }
  };
  let misses = 0, disposed = false, inFlight = false, confirmed = false;
  const dispose = () => { if (!disposed) { disposed = true; clearInterval(timer); } };
  const tick = async (): Promise<boolean> => {
    if (disposed || inFlight) return false;
    inFlight = true;
    try {
      if (desktopConnected()) { misses = 0; return false; }
      const missing = await isLinuxInstallMissing(target, fsApi);
      if (disposed) return false;
      if (desktopConnected()) { misses = 0; return false; }
      if ((misses = missing ? misses + 1 : 0) < required) return false;
      confirmed = true; dispose(); opts.log?.info?.('Managed installation removed; stopping Host cleanly', { kind: target.kind }); opts.onUninstall(); return true;
    } finally { inFlight = false; }
  };
  const timer = setInterval(() => { void tick().catch(e => opts.log?.warn('Linux install watch failed', { error: String(e) })); }, Math.max(10, opts.intervalMs ?? DEFAULT_LINUX_INSTALL_WATCH_INTERVAL_MS));
  timer.unref?.();
  return { target, tick, dispose, cleanupAutostartIfUninstalled: () => confirmed ? cleanupRemovedLinuxAutostart(target.autostart, uid, fsApi) : Promise.resolve(false) };
}
