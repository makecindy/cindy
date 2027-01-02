import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import { recoveryFailure } from './handoverFailureCore.js';
import { restartStableScope } from './restartStableIdentityCore.js';

export const ATTACHED_CLIENT_DATA_PARENT = 'CindyClient';
export const PRE_READY_RELAUNCH_ARG = '--cindy-pre-ready-relaunch=1';
export const FIRST_SERVICE_CONNECTION_RELAUNCH_ARG = '--cindy-first-service-connection-relaunch=1';

export function hasPreReadyRelaunchArg(argv: readonly string[]): boolean {
  return argv.includes(PRE_READY_RELAUNCH_ARG);
}

export function takePreReadyRelaunchFlags(argv: string[]): {
  relaunched: boolean;
  firstServiceConnection: boolean;
} {
  let relaunched = false;
  let firstServiceConnection = false;
  let write = 0;
  for (let read = 0; read < argv.length; read += 1) {
    const arg = argv[read]!;
    if (arg === PRE_READY_RELAUNCH_ARG) {
      relaunched = true;
    } else if (arg === FIRST_SERVICE_CONNECTION_RELAUNCH_ARG) {
      firstServiceConnection = true;
    } else {
      argv[write] = arg;
      write += 1;
    }
  }
  argv.length = write;
  return { relaunched, firstServiceConnection };
}

export function buildPreReadyRelaunchArgs(
  argv: readonly string[],
  options?: { firstServiceConnection?: boolean },
): string[] {
  const cleaned = argv.filter(
    (arg) =>
      !arg.startsWith('--profile-handover-result=')
      && arg !== PRE_READY_RELAUNCH_ARG
      && arg !== FIRST_SERVICE_CONNECTION_RELAUNCH_ARG,
  );
  cleaned.push(PRE_READY_RELAUNCH_ARG);
  if (options?.firstServiceConnection) {
    cleaned.push(FIRST_SERVICE_CONNECTION_RELAUNCH_ARG);
  }
  return cleaned;
}

export function withFirstServiceConnection(layout: AttachedClientDataLayout): AttachedClientDataLayout {
  if (layout.firstServiceConnection) return layout;
  return Object.freeze({
    ...layout,
    firstServiceConnection: true as const,
  });
}

export interface AttachedClientDataLayout {
  readonly unattendedService?: true;
  readonly firstServiceConnection?: true;
  readonly profileDir: string;
  readonly scope: string;
  readonly root: string;
  readonly renameTo?: string;
  readonly sessionDataDir: string;
  readonly crashDumpsDir: string;
}

export interface AttachedClientDataPlan {
  readonly unattendedService?: true;
  readonly parent: string;
  readonly name: string;
  readonly profileDir: string;
  readonly scope: string;
  readonly root: string;
  readonly renameTo?: string;
  readonly sessionDataDir: string;
  readonly crashDumpsDir: string;
}

export interface AttachedClientElectronAppPaths {
  getPath(name: 'userData' | 'sessionData'): string;
  setPath(name: string, value: string): void;
}

let activeAttachedClientData: AttachedClientDataLayout | null = null;

function pathModule(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeForComparison(target: string, platform: NodeJS.Platform, caseInsensitive: boolean): string {
  const mod = pathModule(platform);
  const resolved = mod.resolve(target);
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

export function isSameOrDescendantPath(
  ancestor: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const mod = pathModule(platform);
  const exactAncestor = normalizeForComparison(ancestor, platform, false);
  const exactCandidate = normalizeForComparison(candidate, platform, false);
  const exactRel = mod.relative(exactAncestor, exactCandidate);
  if (exactRel === '' || (exactRel !== '..' && !exactRel.startsWith(`..${mod.sep}`) && !mod.isAbsolute(exactRel))) {
    return true;
  }
  if (platform === 'win32' || platform === 'darwin') {
    const ciAncestor = normalizeForComparison(ancestor, platform, true);
    const ciCandidate = normalizeForComparison(candidate, platform, true);
    const ciRel = mod.relative(ciAncestor, ciCandidate);
    if (ciRel === '' || (ciRel !== '..' && !ciRel.startsWith(`..${mod.sep}`) && !mod.isAbsolute(ciRel))) {
      return true;
    }
  }
  return false;
}

function resolveWithNearestExistingAncestor(
  target: string,
  platform: NodeJS.Platform,
  realpath: (value: string) => string,
): string | null {
  const mod = pathModule(platform);
  let current = mod.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const resolved = realpath(current);
      return tail.length ? mod.join(resolved, ...tail.reverse()) : resolved;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = mod.dirname(current);
      if (parent === current) return null;
      tail.push(mod.basename(current));
      current = parent;
    }
  }
}

export function isPathInsideForbiddenProfile(
  candidate: string,
  forbiddenProfileDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
  realpath: (value: string) => string = (value) => realpathSync.native(value),
): boolean {
  if (!forbiddenProfileDir) return false;
  if (isSameOrDescendantPath(forbiddenProfileDir, candidate, platform)) return true;
  let realForbidden: string;
  try {
    realForbidden = realpath(forbiddenProfileDir);
  } catch {
    return true;
  }
  if (isSameOrDescendantPath(realForbidden, candidate, platform)) return true;
  const resolvedCandidate = resolveWithNearestExistingAncestor(candidate, platform, realpath);
  if (!resolvedCandidate) return true;
  return isSameOrDescendantPath(realForbidden, resolvedCandidate, platform)
    || isSameOrDescendantPath(forbiddenProfileDir, resolvedCandidate, platform);
}

function directoryScope(directory: string): { realDir: string; scope: string; recorded: string } {
  try {
    const realDir = realpathSync.native(directory);
    const stat = lstatSync(realDir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) throw recoveryFailure('DIRECTORY');
    const scope = createHash('sha256')
      .update(JSON.stringify([realDir, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]))
      .digest('hex');
    return { realDir, scope, recorded: restartStableScope(realDir, stat) };
  } catch (error) {
    if (error instanceof Error && error.name === 'AdmissionError') throw error;
    throw recoveryFailure('DIRECTORY');
  }
}

function entryExists(target: string): boolean {
  return lstatSync(target, { bigint: true, throwIfNoEntry: false }) !== undefined;
}

function clientDataName(region: CindyRegion, scope: string): string {
  return `${region}-${scope.slice(0, 16)}`;
}

function verifyOwnedRealDirectory(directory: string, checkPermissions: boolean): string {
  try {
    const stat = lstatSync(directory, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) throw recoveryFailure('DIRECTORY');
    const realDir = realpathSync.native(directory);
    if (realDir !== directory) throw recoveryFailure('DIRECTORY');
    if (checkPermissions && process.platform !== 'win32' && process.getuid) {
      if (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n) !== 0n) {
        throw recoveryFailure('DIRECTORY');
      }
    }
    return realDir;
  } catch (error) {
    if (error instanceof Error && error.name === 'AdmissionError') throw error;
    throw recoveryFailure('DIRECTORY');
  }
}

function ensureIsolatedChildDir(
  parent: string,
  name: string,
  realProfileDir: string,
  platform: NodeJS.Platform,
): string {
  const target = path.join(parent, name);
  const existing = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
    throw recoveryFailure('DIRECTORY');
  }
  if (!existing) {
    try {
      mkdirSync(target, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw error;
    }
  }
  const verified = verifyOwnedRealDirectory(target, true);
  if (
    isSameOrDescendantPath(realProfileDir, verified, platform)
    || isSameOrDescendantPath(verified, realProfileDir, platform)
  ) {
    throw recoveryFailure('DIRECTORY');
  }
  return verified;
}

export interface AttachedClientDataInput {
  appDataDir: string;
  profileDir: string;
  region: CindyRegion;
  platform: NodeJS.Platform;
  sameDirectoryCutover: boolean;
  unattendedService?: true;
  expectedScope?: string;
}

export function peekAttachedClientDataRoot(input: {
  appDataDir: string;
  profileDir: string;
  region: CindyRegion;
  platform: NodeJS.Platform;
  sameDirectoryCutover?: boolean;
  unattendedService?: true;
}): string | null {
  if (!input.unattendedService && (!input.sameDirectoryCutover || input.platform === 'linux')) return null;
  if (input.region !== 'global' && input.region !== 'cn' && input.region !== 'dev') return null;
  try {
    const { realDir: realProfile, scope, recorded } = directoryScope(input.profileDir);
    const realAppData = realpathSync.native(input.appDataDir);
    verifyOwnedRealDirectory(realAppData, false);
    if (isSameOrDescendantPath(realProfile, realAppData, input.platform)) return null;
    const parent = path.join(realAppData, ATTACHED_CLIENT_DATA_PARENT);
    if (!lstatSync(parent, { bigint: true, throwIfNoEntry: false })) return null;
    const verifiedParent = verifyOwnedRealDirectory(parent, true);
    if (
      isSameOrDescendantPath(realProfile, verifiedParent, input.platform)
      || isSameOrDescendantPath(verifiedParent, realProfile, input.platform)
    ) {
      return null;
    }
    const root = (input.unattendedService ? [recorded, scope] : [recorded])
      .map(value => path.join(verifiedParent, clientDataName(input.region, value)))
      .find(entryExists);
    if (!root) return null;
    const verifiedRoot = verifyOwnedRealDirectory(root, true);
    if (
      isSameOrDescendantPath(realProfile, verifiedRoot, input.platform)
      || isSameOrDescendantPath(verifiedRoot, realProfile, input.platform)
    ) {
      return null;
    }
    return verifiedRoot;
  } catch {
    return null;
  }
}

export function resolveAttachedClientDataPlan(input: AttachedClientDataInput): AttachedClientDataPlan | null {
  if (!input.unattendedService && (!input.sameDirectoryCutover || input.platform === 'linux')) return null;
  if (input.region !== 'global' && input.region !== 'cn' && input.region !== 'dev') {
    throw recoveryFailure('DIRECTORY');
  }
  const { realDir: realProfile, scope, recorded } = directoryScope(input.profileDir);
  if (input.expectedScope && input.expectedScope !== scope) throw recoveryFailure('DIRECTORY');
  let realAppData: string;
  try {
    realAppData = realpathSync.native(input.appDataDir);
  } catch {
    throw recoveryFailure('DIRECTORY');
  }
  verifyOwnedRealDirectory(realAppData, false);
  if (isSameOrDescendantPath(realProfile, realAppData, input.platform)) {
    throw recoveryFailure('DIRECTORY');
  }
  const parent = ensureIsolatedChildDir(realAppData, ATTACHED_CLIENT_DATA_PARENT, realProfile, input.platform);
  const stableRoot = path.join(parent, clientDataName(input.region, recorded));
  const previousName = clientDataName(input.region, scope);
  const keepsPrevious = input.unattendedService && !entryExists(stableRoot) && entryExists(path.join(parent, previousName));
  const name = keepsPrevious ? previousName : path.basename(stableRoot);
  const root = path.join(parent, name);
  return Object.freeze({
    ...(keepsPrevious ? { renameTo: stableRoot } : {}),
    ...(input.unattendedService ? { unattendedService: true as const } : {}),
    parent,
    name,
    profileDir: realProfile,
    scope,
    root,
    sessionDataDir: path.join(root, 'session'),
    crashDumpsDir: path.join(root, 'Crashpad'),
  });
}

export function renameClientDataAfterLock(
  layout: AttachedClientDataLayout | null,
  serviceVerified: boolean,
): boolean {
  if (!serviceVerified || !layout?.renameTo) return false;
  try {
    if (!entryExists(layout.renameTo)) renameSync(verifyOwnedRealDirectory(layout.root, true), layout.renameTo);
    return true;
  } catch {
    return false;
  }
}

export function ensureAttachedClientDataDirs(
  plan: AttachedClientDataPlan,
  platform: NodeJS.Platform,
): AttachedClientDataLayout {
  const firstServiceConnection = plan.unattendedService && !existsSync(plan.root);
  const root = ensureIsolatedChildDir(plan.parent, plan.name, plan.profileDir, platform);
  const sessionDataDir = ensureIsolatedChildDir(root, 'session', plan.profileDir, platform);
  const crashDumpsDir = ensureIsolatedChildDir(root, 'Crashpad', plan.profileDir, platform);
  return Object.freeze({
    ...(plan.unattendedService ? { unattendedService: true as const } : {}),
    ...(firstServiceConnection ? { firstServiceConnection: true as const } : {}),
    ...(plan.renameTo ? { renameTo: plan.renameTo } : {}),
    profileDir: plan.profileDir,
    scope: plan.scope,
    root,
    sessionDataDir,
    crashDumpsDir,
  });
}

export function prepareAttachedClientDataDir(input: AttachedClientDataInput): AttachedClientDataLayout | null {
  const plan = resolveAttachedClientDataPlan(input);
  if (!plan) return null;
  return ensureAttachedClientDataDirs(plan, input.platform);
}

export function applyAttachedClientElectronPaths(
  appPaths: Pick<AttachedClientElectronAppPaths, 'setPath'>,
  layout: AttachedClientDataLayout,
): void {
  appPaths.setPath('userData', layout.root);
  appPaths.setPath('sessionData', layout.sessionDataDir);
  appPaths.setPath('crashDumps', layout.crashDumpsDir);
  activeAttachedClientData = layout;
}

export function getActiveAttachedClientData(): AttachedClientDataLayout | null {
  return activeAttachedClientData;
}

export function resetAttachedClientDataForTest(): void {
  activeAttachedClientData = null;
}

export function resolveBusinessUserDataDir(
  electronUserDataDir: string,
  layout: AttachedClientDataLayout | null = activeAttachedClientData,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!layout) return electronUserDataDir;
  if (
    isSameOrDescendantPath(layout.root, electronUserDataDir, platform)
    || isSameOrDescendantPath(layout.profileDir, electronUserDataDir, platform)
  ) {
    return layout.profileDir;
  }
  return electronUserDataDir;
}

export function resolveAttachedServiceProfile(userData: string): string {
  const layout = activeAttachedClientData;
  if (!layout) return userData;
  const profile = resolveBusinessUserDataDir(userData, layout);
  if (profile !== layout.profileDir || directoryScope(profile).scope !== layout.scope) {
    throw recoveryFailure('DIRECTORY');
  }
  return profile;
}

export function acquireScopedSingleInstanceLock(input: {
  appPaths: AttachedClientElectronAppPaths;
  lockScopeDir: string;
  requestLock: () => boolean;
  ensureDir?: (dir: string) => void;
  layout?: AttachedClientDataLayout | null;
}): boolean {
  const layout = input.layout === undefined ? activeAttachedClientData : input.layout;
  const previousUserData = input.appPaths.getPath('userData');
  const sessionDataDir = layout?.sessionDataDir;
  if (input.lockScopeDir === previousUserData) {
    try {
      return input.requestLock();
    } finally {
      if (sessionDataDir) input.appPaths.setPath('sessionData', sessionDataDir);
    }
  }
  input.ensureDir?.(input.lockScopeDir);
  input.appPaths.setPath('userData', input.lockScopeDir);
  try {
    return input.requestLock();
  } finally {
    input.appPaths.setPath('userData', previousUserData);
    if (sessionDataDir) input.appPaths.setPath('sessionData', sessionDataDir);
  }
}

export function isIsolatedClientWriteTarget(
  targetDir: string,
  layout: AttachedClientDataLayout | null = activeAttachedClientData,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!layout) return true;
  if (isPathInsideForbiddenProfile(targetDir, layout.profileDir, platform)) return false;
  let realTarget: string;
  try {
    realTarget = realpathSync.native(targetDir);
  } catch {
    const resolved = resolveWithNearestExistingAncestor(targetDir, platform, (value) => realpathSync.native(value));
    if (!resolved) return false;
    realTarget = resolved;
  }
  return isSameOrDescendantPath(layout.root, realTarget, platform)
    && !isSameOrDescendantPath(layout.profileDir, realTarget, platform);
}

export function flushAttachedClientStorageSafely(input: {
  flushStorageData: () => void;
  sessionDataDir: () => string;
  layout?: AttachedClientDataLayout | null;
  platform?: NodeJS.Platform;
}): { flushed: boolean; reason?: 'unisolated-session-data' } {
  const layout = input.layout === undefined ? activeAttachedClientData : input.layout;
  const platform = input.platform ?? process.platform;
  if (!layout) {
    input.flushStorageData();
    return { flushed: true };
  }
  let currentSessionDir: string;
  try {
    currentSessionDir = input.sessionDataDir();
    const stat = lstatSync(currentSessionDir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { flushed: false, reason: 'unisolated-session-data' };
    }
    const realSessionDir = realpathSync.native(currentSessionDir);
    if (
      realSessionDir !== layout.sessionDataDir
      || isSameOrDescendantPath(layout.profileDir, realSessionDir, platform)
      || isSameOrDescendantPath(realSessionDir, layout.profileDir, platform)
    ) {
      return { flushed: false, reason: 'unisolated-session-data' };
    }
  } catch {
    return { flushed: false, reason: 'unisolated-session-data' };
  }
  input.flushStorageData();
  return { flushed: true };
}

export function readAttachedFallbackJson(
  clientFilePath: string,
  fileName: string,
  maxBytes: number,
  layout: AttachedClientDataLayout | null = activeAttachedClientData,
): unknown {
  if (!layout || existsSync(clientFilePath)) return undefined;
  const fallbackPath = path.join(layout.profileDir, fileName);
  try {
    const stat = lstatSync(fallbackPath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(maxBytes)) return undefined;
    return JSON.parse(readFileSync(fallbackPath, 'utf8'));
  } catch {
    return undefined;
  }
}
