import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';

import { withCrossProcessLock } from '../../desktop/src/main/device-link/crossProcessLock.js';
import { appearanceResetPatch } from '../../desktop/src/main/appearance/definition.js';
import {
  composeAppearanceSnapshot, getHostThemeAppearanceProjection, mergeAppearanceOverrides,
  parseAppearanceResetFields, stripSyntheticAppearanceKeys,
} from '../../desktop/src/main/attachedAppearanceCore.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { readBoundedFileNoFollowSync } from '../../desktop/src/main/utils/readBoundedFile.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { LockedPublication, OverrideSettingsState } from '../../desktop/src/main/maker-host/override-settings-file.js';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
  normalizeCustomWallpaperUrl,
  type AppearanceSettings,
} from '../../desktop/src/shared/appearanceSettings.js';

const APPEARANCE_MAX_BYTES = 16 * 1024;
const CUSTOM_WALLPAPER_MAX_BYTES = 4096;
const APPEARANCE_READ_OP = 'readStrictAppearanceOverrides';
const APPEARANCE_READ_DIAGNOSTIC_THROTTLE_MS = 60_000;
const MAX_CONTROLLED_TOKEN_LENGTH = 32;

const CONTROLLED_ERROR_CODES = new Map<string, string>([
  ['EACCES', 'EACCES'],
  ['EAGAIN', 'EAGAIN'],
  ['EBADF', 'EBADF'],
  ['EBUSY', 'EBUSY'],
  ['EFAULT', 'EFAULT'],
  ['EFBIG', 'EFBIG'],
  ['EINTR', 'EINTR'],
  ['EINVAL', 'EINVAL'],
  ['EIO', 'EIO'],
  ['EISDIR', 'EISDIR'],
  ['ELOOP', 'ELOOP'],
  ['EMFILE', 'EMFILE'],
  ['ENAMETOOLONG', 'ENAMETOOLONG'],
  ['ENFILE', 'ENFILE'],
  ['ENODEV', 'ENODEV'],
  ['ENOENT', 'ENOENT'],
  ['ENOMEM', 'ENOMEM'],
  ['ENOSPC', 'ENOSPC'],
  ['ENOTDIR', 'ENOTDIR'],
  ['ENXIO', 'ENXIO'],
  ['EPERM', 'EPERM'],
  ['ESTALE', 'ESTALE'],
  ['ETIMEDOUT', 'ETIMEDOUT'],
  ['EWOULDBLOCK', 'EWOULDBLOCK'],
  ['FILE_CONTENT_CHANGED', 'FILE_CONTENT_CHANGED'],
  ['FILE_READ_UNCERTAIN', 'FILE_READ_UNCERTAIN'],
]);

const CONTROLLED_READ_STAGES = new Map<string, string>([
  ['open', 'open'],
  ['fstat', 'fstat'],
  ['read', 'read'],
  ['lstat', 'lstat'],
  ['close', 'close'],
]);

const appearanceReadLog = createLogger('appearance-settings');
const lastDiagnosticAtByStage = new Map<string, number>();

export const appearanceReadDiagnostics = {
  warn: (message: string, fields: { op: string; stage: string; code: string }) => {
    appearanceReadLog.warn(`${message} ${JSON.stringify(fields)}`);
  },
};

function readControlledToken(
  error: unknown,
  prop: 'code' | 'syscall',
  allowlist: ReadonlyMap<string, string>,
  fallback: string,
): string {
  try {
    if (error === null || typeof error !== 'object' || !(prop in error)) return fallback;
    const raw = (error as Record<string, unknown>)[prop];
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CONTROLLED_TOKEN_LENGTH) return fallback;
    return allowlist.get(raw) ?? fallback;
  } catch {
    return fallback;
  }
}

function recordStrictAppearanceReadFailure(
  stage: 'lstat' | 'read',
  error: unknown,
  preReadCode?: string,
): void {
  try {
    const resolvedStage = stage === 'lstat'
      ? 'lstat'
      : readControlledToken(error, 'syscall', CONTROLLED_READ_STAGES, 'unknown');
    const code = preReadCode ?? readControlledToken(error, 'code', CONTROLLED_ERROR_CODES, 'UNKNOWN');
    const throttleKey = `${APPEARANCE_READ_OP}:${resolvedStage}`;
    const now = Date.now();
    const last = lastDiagnosticAtByStage.get(throttleKey);
    if (last !== undefined && now >= last && now - last < APPEARANCE_READ_DIAGNOSTIC_THROTTLE_MS) return;
    lastDiagnosticAtByStage.set(throttleKey, now);
    appearanceReadDiagnostics.warn('Failed to read appearance settings', {
      op: APPEARANCE_READ_OP,
      stage: resolvedStage,
      code,
    });
  } catch {
  }
}

function readCustomWallpaperMeta(dataDir: string) {
  const file = path.join(dataDir, 'custom-wallpaper.json');
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(CUSTOM_WALLPAPER_MAX_BYTES)) return { url: '' };
    const bytes = readBoundedFileNoFollowSync(file, CUSTOM_WALLPAPER_MAX_BYTES);
    const parsed = bytes ? JSON.parse(bytes.toString('utf8')) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { url: '' };
    const url = normalizeCustomWallpaperUrl(parsed.url);
    const fallbackUrl = normalizeCustomWallpaperUrl(parsed.fallbackUrl);
    return fallbackUrl ? { url, fallbackUrl } : { url };
  } catch {
    return { url: '' };
  }
}

function readStrictAppearanceOverrides(file: string): Record<string, unknown> {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    const code = readControlledToken(error, 'code', CONTROLLED_ERROR_CODES, 'UNKNOWN');
    if (code === 'ENOENT') return {};
    recordStrictAppearanceReadFailure('lstat', error, code);
    throwIpcError('INTERNAL', 'Unable to read appearance settings');
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(APPEARANCE_MAX_BYTES)) {
    throwIpcError('INTERNAL', 'Unable to read appearance settings');
  }
  let bytes: Buffer | null;
  try { bytes = readBoundedFileNoFollowSync(file, APPEARANCE_MAX_BYTES); }
  catch (error) {
    recordStrictAppearanceReadFailure('read', error);
    throwIpcError('INTERNAL', 'Unable to read appearance settings');
  }
  if (!bytes) throwIpcError('INTERNAL', 'Unable to read appearance settings');
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); }
  catch { throwIpcError('INTERNAL', 'Unable to read appearance settings'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throwIpcError('INTERNAL', 'Unable to read appearance settings');
  }
  return stripSyntheticAppearanceKeys(parsed);
}

type Save = (file: string, value: Record<string, unknown>) => void;
type Check = () => void;

export function appearanceSnapshot(dataDir: string, raw: unknown) {
  return composeAppearanceSnapshot(
    stripSyntheticAppearanceKeys(raw), readCustomWallpaperMeta(dataDir), getHostThemeAppearanceProjection(dataDir),
  );
}

function update<T>(file: string, check: Check, save: Save, run: (publish: (value: Record<string, unknown>) => void) => T | Promise<T>) {
  check();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withCrossProcessLock(
    file + '.lock',
    { label: 'appearance-settings', waitMs: 12_000, beforeAttempt: check },
    async lock => {
      if (!lock.held) throw new Error('appearance settings are busy in another process');
      check();
      return run(value => {
        check();
        if (Object.keys(value).length) save(file, value);
        else fs.rmSync(file, { force: true });
      });
    },
  );
}

export function applyAppearancePatch(
  dataDir: string, file: string, raw: unknown, check: Check, save: Save,
) {
  return update(file, check, save, publish => {
    const existing = readStrictAppearanceOverrides(file);
    const theme = getHostThemeAppearanceProjection(dataDir);
    const patch = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const { overrides } = mergeAppearanceOverrides(existing, patch, !!theme && Object.keys(theme).length > 0);
    publish(overrides);
    return composeAppearanceSnapshot(overrides, readCustomWallpaperMeta(dataDir), theme);
  });
}

export function resetAppearanceFields(dataDir: string, file: string, fields: unknown, check: Check, save: Save) {
  const patch = appearanceResetPatch(parseAppearanceResetFields(fields));
  return update(file, check, save, publish => {
    const next = readStrictAppearanceOverrides(file);
    for (const key of Object.keys(patch)) delete next[key];
    publish(next);
    return { settings: appearanceSnapshot(dataDir, next), clearedWallpaper: Object.hasOwn(patch, 'wallpaperId') };
  });
}

export function appearanceOverrideState(file: string, existing = readStrictAppearanceOverrides(file)): OverrideSettingsState<AppearanceSettings> {
  const customizedKeys = Object.keys(existing);
  return {
    value: normalizeAppearanceSettings({ ...DEFAULT_APPEARANCE_SETTINGS, ...existing }),
    defaults: DEFAULT_APPEARANCE_SETTINGS,
    isCustomized: customizedKeys.length > 0,
    customizedKeys,
  };
}

export function updateAppearanceOverrides(
  dataDir: string,
  file: string,
  check: Check,
  save: Save,
  updater: (current: OverrideSettingsState<AppearanceSettings>) => Partial<AppearanceSettings> | null,
  publishLocked?: LockedPublication,
): Promise<AppearanceSettings> {
  return update(file, check, save, async publish => {
    const existing = readStrictAppearanceOverrides(file);
    const patch = updater(appearanceOverrideState(file, existing));
    const theme = getHostThemeAppearanceProjection(dataDir);
    if (!patch) return composeAppearanceSnapshot(existing, readCustomWallpaperMeta(dataDir), theme);
    const preserveDefaults = !!publishLocked || (!!theme && Object.keys(theme).length > 0);
    const { overrides } = mergeAppearanceOverrides(existing, patch, preserveDefaults);
    if (publishLocked) {
      if (Buffer.byteLength(JSON.stringify(overrides)) + 1 > APPEARANCE_MAX_BYTES) {
        throwIpcError('INVALID_PARAMS', 'Appearance settings too large');
      }
      await publishLocked(() => {
        check();
        if (!isDeepStrictEqual(existing, readStrictAppearanceOverrides(file))) {
          throwIpcError('PRECONDITION_FAILED', 'Appearance settings changed');
        }
        publish(overrides);
        if (!isDeepStrictEqual(overrides, readStrictAppearanceOverrides(file))) {
          throwIpcError('INTERNAL', 'Appearance settings not saved');
        }
      });
      return appearanceSnapshot(dataDir, overrides);
    }
    if (JSON.stringify(overrides) !== JSON.stringify(existing)) publish(overrides);
    return composeAppearanceSnapshot(overrides, readCustomWallpaperMeta(dataDir), theme);
  });
}
