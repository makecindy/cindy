import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFileSync,
  readAtomicFileSync,
  renameSyncWithRetry,
  stageExclusiveFileSync,
} from './utils/atomicWriteFile.js';

export const GPU_RENDERING_POLICY_FILE = 'gpu-rendering-policy.json';
export const GPU_CRASH_LOOP_THRESHOLD = 3;
export const GPU_CRASH_LOOP_WINDOW_MS = 120_000;

export type GpuFallbackReason = 'env' | 'user' | 'gpu-crash-loop';

export interface PersistedGpuRenderingPolicy {
  version: 1;
  disableHardwareAcceleration: boolean;
  reason: 'user' | 'gpu-crash-loop';
  appVersion?: string;
  crashCount?: number;
  updatedAt: string;
}

export interface GpuPolicyCommandLine {
  hasSwitch?(name: string): boolean;
  getSwitchValue?(name: string): string;
  appendSwitch(name: string, value?: string): void;
}

export interface ConfigureGpuRenderingPolicyOptions {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  commandLine: GpuPolicyCommandLine;
  disableHardwareAcceleration: () => void;
  repairBackup?: boolean;
  userDataDir?: string;
  userDataDirs?: readonly (string | undefined | null)[];
  appVersion?: string;
}

export interface CollectPreReadyGpuPolicyDirsInput {
  sourceDir: string;
  serviceProfileDir?: string | null;
  linuxTargetDir?: string | null;
  includeAttachedSource?: boolean;
  peekAttachedRoot: (profileDir: string, unattendedService: boolean) => string | null;
}

function isRealDirectory(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
  } catch {
    return false;
  }
}

export function collectPreReadyGpuPolicyDirs(input: CollectPreReadyGpuPolicyDirsInput): string[] {
  const dirs: string[] = [];
  const add = (dir: string | null | undefined) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };
  if (input.serviceProfileDir) {
    add(input.serviceProfileDir);
    add(input.peekAttachedRoot(input.serviceProfileDir, true));
    return dirs;
  }
  if (input.linuxTargetDir && isRealDirectory(input.linuxTargetDir)) {
    add(input.linuxTargetDir);
    add(input.sourceDir);
    return dirs;
  }
  add(input.sourceDir);
  if (input.includeAttachedSource !== false) {
    add(input.peekAttachedRoot(input.sourceDir, false));
  }
  return dirs;
}

export interface GpuRenderingPolicyResult {
  hardwareAccelerationDisabled: boolean;
  fallbackReason: GpuFallbackReason | null;
  skiaGraphiteDisabled: boolean;
}

let activeHardwareAccelerationDisabled = false;
let activeFallbackReason: GpuFallbackReason | null = null;
let activeSkiaGraphiteDisabled = false;

export function isHardwareAccelerationDisabled(): boolean {
  return activeHardwareAccelerationDisabled;
}

export function getActiveGpuRenderingPolicy(): GpuRenderingPolicyResult {
  return {
    hardwareAccelerationDisabled: activeHardwareAccelerationDisabled,
    fallbackReason: activeFallbackReason,
    skiaGraphiteDisabled: activeSkiaGraphiteDisabled,
  };
}

export function resetActiveGpuRenderingPolicyForTest(): void {
  activeHardwareAccelerationDisabled = false;
  activeFallbackReason = null;
  activeSkiaGraphiteDisabled = false;
}

function splitFeatureList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function readPersistedGpuRenderingPolicy(
  userDataDir: string | undefined,
  repairBackup = true,
): PersistedGpuRenderingPolicy | null {
  if (!userDataDir) return null;
  const filePath = path.join(userDataDir, GPU_RENDERING_POLICY_FILE);
  try {
    const raw = readAtomicFileSync(filePath, { repair: repairBackup, retryWindowsPermission: true });
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
    if (typeof parsed.disableHardwareAcceleration !== 'boolean') return null;
    const reason = parsed.reason === 'user' || parsed.reason === 'gpu-crash-loop' ? parsed.reason : null;
    if (!reason) return null;
    return {
      version: 1,
      disableHardwareAcceleration: parsed.disableHardwareAcceleration,
      reason,
      ...(typeof parsed.appVersion === 'string' ? { appVersion: parsed.appVersion } : {}),
      ...(typeof parsed.crashCount === 'number' && Number.isFinite(parsed.crashCount)
        ? { crashCount: parsed.crashCount }
        : {}),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return null;
  }
}

export function recordGpuCrashLoopFallback(options: {
  userDataDir: string;
  appVersion: string;
  crashCount: number;
  now?: Date;
}): boolean {
  const existing = readPersistedGpuRenderingPolicy(options.userDataDir);
  if (existing?.reason === 'user') {
    return false;
  }
  const filePath = path.join(options.userDataDir, GPU_RENDERING_POLICY_FILE);
  const payload: PersistedGpuRenderingPolicy = {
    version: 1,
    disableHardwareAcceleration: true,
    reason: 'gpu-crash-loop',
    appVersion: options.appVersion,
    crashCount: options.crashCount,
    updatedAt: (options.now ?? new Date()).toISOString(),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    if (fs.existsSync(filePath)) {
      atomicWriteFileSync(filePath, serialized, { durable: true, retryWindowsPermission: true });
      return true;
    }
    fs.mkdirSync(options.userDataDir, { recursive: true });
    const tmpPath = stageExclusiveFileSync(filePath, serialized, 0o600);
    try {
      renameSyncWithRetry(tmpPath, filePath, true);
      return true;
    } catch (error) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
      }
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        atomicWriteFileSync(filePath, serialized, { durable: true, retryWindowsPermission: true });
        return true;
      }
      throw error;
    }
  } catch {
    return false;
  }
}

export function configureGpuRenderingPolicy(
  options: ConfigureGpuRenderingPolicyOptions,
): GpuRenderingPolicyResult {
  const { platform, env, commandLine, disableHardwareAcceleration, userDataDir, userDataDirs, appVersion } =
    options;

  let hardwareAccelerationDisabled = false;
  let fallbackReason: GpuFallbackReason | null = null;

  const candidateDirs: string[] = [];
  const seenDirs = new Set<string>();
  const addCandidateDir = (dir: string | undefined | null) => {
    if (!dir || seenDirs.has(dir)) return;
    seenDirs.add(dir);
    candidateDirs.push(dir);
  };
  addCandidateDir(userDataDir);
  if (userDataDirs) {
    for (const dir of userDataDirs) addCandidateDir(dir);
  }

  const envDisableHw = env.XDT_DISABLE_HARDWARE_ACCELERATION?.trim();
  if (envDisableHw === '1') {
    hardwareAccelerationDisabled = true;
    fallbackReason = 'env';
  } else if (envDisableHw !== '0') {
    for (const dir of candidateDirs) {
      const persisted = readPersistedGpuRenderingPolicy(dir, options.repairBackup);
      if (!persisted?.disableHardwareAcceleration) continue;
      if (persisted.reason === 'user') {
        hardwareAccelerationDisabled = true;
        fallbackReason = 'user';
        break;
      }
      if (
        persisted.reason === 'gpu-crash-loop' &&
        (!appVersion || !persisted.appVersion || persisted.appVersion === appVersion)
      ) {
        hardwareAccelerationDisabled = true;
        fallbackReason = 'gpu-crash-loop';
      }
    }
  }

  if (hardwareAccelerationDisabled) {
    disableHardwareAcceleration();
  }

  let skiaGraphiteDisabled = false;
  if (platform === 'darwin' && !hardwareAccelerationDisabled && env.XDT_ENABLE_SKIA_GRAPHITE !== '1') {
    const enabledFeatures = splitFeatureList(commandLine.getSwitchValue?.('enable-features'));
    const disabledFeatures = splitFeatureList(commandLine.getSwitchValue?.('disable-features'));
    if (!enabledFeatures.includes('SkiaGraphite')) {
      if (!disabledFeatures.includes('SkiaGraphite')) {
        disabledFeatures.push('SkiaGraphite');
        commandLine.appendSwitch('disable-features', disabledFeatures.join(','));
      }
      skiaGraphiteDisabled = true;
    }
  }

  activeHardwareAccelerationDisabled = hardwareAccelerationDisabled;
  activeFallbackReason = fallbackReason;
  activeSkiaGraphiteDisabled = skiaGraphiteDisabled;

  return {
    hardwareAccelerationDisabled,
    fallbackReason,
    skiaGraphiteDisabled,
  };
}

export interface GpuCrashRecordResult {
  crashCount: number;
  thresholdReached: boolean;
}

export function createGpuCrashTracker(options?: {
  threshold?: number;
  windowMs?: number;
}) {
  const threshold = options?.threshold ?? GPU_CRASH_LOOP_THRESHOLD;
  const windowMs = options?.windowMs ?? GPU_CRASH_LOOP_WINDOW_MS;
  const timestamps: number[] = [];
  let tripped = false;

  return {
    record(nowMs = Date.now()): GpuCrashRecordResult {
      const cutoff = nowMs - windowMs;
      while (timestamps.length > 0 && timestamps[0]! < cutoff) {
        timestamps.shift();
      }
      timestamps.push(nowMs);
      const justTripped = !tripped && timestamps.length >= threshold;
      if (justTripped) tripped = true;
      return {
        crashCount: timestamps.length,
        thresholdReached: justTripped,
      };
    },
    isTripped(): boolean {
      return tripped;
    },
    reset(): void {
      timestamps.length = 0;
      tripped = false;
    },
  };
}
