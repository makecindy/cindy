import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import { linuxUserDesktopName, recognizeLinuxUserInstallationAsync } from './linuxInstallation';
import { createLogger } from './logger';

const execFileAsync = promisify(execFile);
const log = createLogger('deepLink');
const CN_SCHEME_MIME_RE = /^MimeType=(?:.*;)?x-scheme-handler\/cindycn(?:;|\r?$)/m;

export interface LinuxDesktopReconcileDeps {
  platform?: NodeJS.Platform;
  execPath?: string;
  home?: string;
  uid?: number | null;
  env?: NodeJS.ProcessEnv;
  runHelper?: (helperPath: string, prefix: string, env: NodeJS.ProcessEnv) => Promise<void>;
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const relative = path.relative(baseDir, targetPath);
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function resolveUserDataDir(env: NodeJS.ProcessEnv, home: string): string | null {
  const configured = env.XDG_DATA_HOME;
  if (configured && configured.length > 0) {
    if (!path.isAbsolute(configured) || /[\n\r\t]/.test(configured)) return null;
    return configured;
  }
  return path.join(home, '.local', 'share');
}

export async function reconcileLinuxUserDesktopRegistration(
  region: CindyRegion,
  deps: LinuxDesktopReconcileDeps = {},
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux' || region !== 'cn') return false;
  const uid = deps.uid !== undefined
    ? deps.uid
    : (typeof process.getuid === 'function' ? process.getuid() : null);
  if (uid === null || uid === 0) return false;

  const baseEnv = deps.env ?? process.env;
  const home = deps.home ?? baseEnv.HOME ?? os.homedir();
  const env = baseEnv.HOME ? baseEnv : { ...baseEnv, HOME: home };
  const execPath = deps.execPath ?? process.execPath;
  const installation = await recognizeLinuxUserInstallationAsync(execPath, home, uid);
  if (!installation || installation.region !== 'cn') return false;

  const rawDataDir = resolveUserDataDir(env, home);
  if (!rawDataDir) return false;

  const fsp = fs.promises;
  let desktopPath: string;
  try {
    const realHome = await fsp.realpath(home);
    const realDataDir = await fsp.realpath(rawDataDir);
    if (!isInsideDir(realHome, realDataDir)) return false;

    const appsDir = path.join(realDataDir, 'applications');
    const realAppsDir = await fsp.realpath(appsDir);
    if (!isInsideDir(realHome, realAppsDir)) return false;

    desktopPath = path.join(realAppsDir, linuxUserDesktopName(installation.prefix));
    const desktopStat = await fsp.lstat(desktopPath);
    if (!desktopStat.isFile() || desktopStat.isSymbolicLink() || desktopStat.uid !== uid) return false;

    const desktopContent = await fsp.readFile(desktopPath, 'utf8');
    if (CN_SCHEME_MIME_RE.test(desktopContent)) return false;
  } catch {
    return false;
  }

  let realHelperPath: string;
  try {
    const releaseDir = await fsp.realpath(path.join(installation.prefix, installation.current));
    const helperPath = path.join(releaseDir, 'resources', 'linux', 'register-desktop.sh');
    const helperStat = await fsp.lstat(helperPath);
    if (!helperStat.isFile() || helperStat.isSymbolicLink() || helperStat.uid !== uid) return false;
    realHelperPath = await fsp.realpath(helperPath);
    if (!isInsideDir(releaseDir, realHelperPath)) return false;
  } catch {
    return false;
  }

  const runHelper = deps.runHelper ?? (async (script, prefix, runEnv) => {
    await execFileAsync('bash', [script, prefix], { env: runEnv, timeout: 15_000 });
  });
  try {
    await runHelper(realHelperPath, installation.prefix, env);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    log.warn('could not refresh Linux user desktop registration', {
      code: typeof code === 'string' ? code : 'unknown',
    });
    return false;
  }
}
