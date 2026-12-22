import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { withCrossProcessLock } from './device-link/crossProcessLock.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { WALLPAPER_IDS, clampAppearanceWallpaperOverlay, clampAppearanceWallpaperVisibility, clampAppearanceWallpaperBlur, type WallpaperId } from '../shared/appearanceSettings.js';
import { COMPANION_WALLPAPERS_CHANGED_CHANNEL, type CompanionWallpaperPatch, type CompanionWallpaperMap, isValidCompanionWallpaperKey, normalizeCompanionWallpapers } from '../shared/companionWallpapers.js';
import { throwIpcError } from './utils/ipcValidate.js';

function parseNumber(
  value: unknown,
  name: string,
  clamp: (value: number) => number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a finite number`);
  }
  return clamp(value);
}

export function parseCompanionWallpaperPatch(rawPatch: unknown): CompanionWallpaperPatch {
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    throwIpcError('INVALID_PARAMS', 'buddy wallpaper patch must be an object');
  }
  const raw = rawPatch as Record<string, unknown>;
  const allowed = new Set([
    'wallpaperId', 'wallpaperOverlay', 'wallpaperVisibility',
    'desktopVisibility', 'wallpaperBlur', 'wallpaperMotion',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throwIpcError('INVALID_PARAMS', `unknown buddy wallpaper field: ${key}`);
  }
  const patch: CompanionWallpaperPatch = {};
  if ('wallpaperId' in raw) {
    if (raw.wallpaperId === null) {
      patch.wallpaperId = null;
    } else if (
      typeof raw.wallpaperId === 'string' &&
      (WALLPAPER_IDS as readonly string[]).includes(raw.wallpaperId)
    ) {
      patch.wallpaperId = raw.wallpaperId as WallpaperId;
    } else {
      throwIpcError('INVALID_PARAMS', 'wallpaperId is not supported');
    }
  }
  if ('wallpaperOverlay' in raw) {
    patch.wallpaperOverlay = parseNumber(raw.wallpaperOverlay, 'wallpaperOverlay', clampAppearanceWallpaperOverlay);
  }
  if ('wallpaperMotion' in raw) {
    if (raw.wallpaperMotion !== 'static' && raw.wallpaperMotion !== 'dynamic') {
      throwIpcError('INVALID_PARAMS', 'wallpaperMotion is not supported');
    }
    patch.wallpaperMotion = raw.wallpaperMotion;
  }
  for (const field of ['wallpaperVisibility', 'desktopVisibility', 'wallpaperBlur'] as const) {
    if (!(field in raw)) continue;
    const clamp = field === 'wallpaperBlur' ? clampAppearanceWallpaperBlur : clampAppearanceWallpaperVisibility;
    patch[field] = raw[field] === null ? null : parseNumber(raw[field], field, clamp);
  }
  return patch;
}

interface CompanionCommands {
  lock<T>(work: () => Promise<T>, assertWritable: () => void): Promise<T>;
  patch(key: string, patch: CompanionWallpaperPatch, assertWritable: () => void): Promise<CompanionWallpaperMap>;
  clear(key: string, assertWritable: () => void): Promise<CompanionWallpaperMap>;
  drop(key: string, assertWritable: () => void): Promise<CompanionWallpaperMap>;
  recycle(assertWritable: () => void): Promise<void>;
}

export function createCompanionWallpaperCommands(ports: CompanionCommands) {
  return bindCompanionWallpaperCommands(ports);
}

export function bindCompanionWallpaperCommands(ports: Omit<CompanionCommands, 'recycle'> & Partial<Pick<CompanionCommands, 'recycle'>>) {
  return async (action: 'set-patch' | 'reset' | 'remove-wallpaper' | 'delete-entry', key: unknown, raw: unknown,
    assertWritable: () => void, assertDeliveryCurrent?: () => void) => {
    if (!isValidCompanionWallpaperKey(key)) throwIpcError('INVALID_PARAMS', 'Invalid buddy wallpaper key');
    const patch = action === 'set-patch' ? parseCompanionWallpaperPatch(raw) : { wallpaperId: null };
    return ports.lock(async () => {
      assertWritable();
      const map = action === 'remove-wallpaper' ? await ports.clear(key, assertWritable)
        : action === 'delete-entry' ? await ports.drop(key, assertWritable) : await ports.patch(key, patch, assertWritable);
      if (ports.recycle && (action === 'remove-wallpaper' || action === 'delete-entry')) {
        if (assertDeliveryCurrent) await recycleAfterCommit(ports.recycle, assertWritable, assertDeliveryCurrent);
        else {
          assertWritable();
          await ports.recycle(assertWritable);
        }
      }
      (assertDeliveryCurrent ?? assertWritable)();
      return map;
    }, assertWritable);
  };
}

export async function recycleAfterCommit(recycle: (check: () => void) => Promise<void>,
  check: () => void, deliver: () => void) {
  deliver();
  try {
    check();
    await recycle(check);
  } catch {
    deliver();
  }
}

export function createProfileWallpaperLock(profile: () => string) {
  return <T>(work: () => Promise<T>, check?: () => void) => withProfileWallpaperLock(profile(), work, check);
}

export function withProfileWallpaperLock<T>(profile: string, action: () => Promise<T>, check?: () => void) {
  return withCrossProcessLock(path.join(profile, 'client-wallpaper-operation.lock'),
    { label: 'client-wallpaper', waitMs: 12_000, beforeAttempt: check }, async status => {
      if (!status.held) throw new Error('Client wallpaper is being changed in another process');
      check?.();
      return action();
    });
}

export const wallpaperRequests = new AsyncLocalStorage<() => void>();

export interface CompanionWallpaperPushWindow {
  webContents: { send(channel: string, ...args: unknown[]): void };
}

export function deliverCompanionWallpaperHostPush<W extends CompanionWallpaperPushWindow>(input: {
  payload: unknown;
  ownerStamp: unknown;
  windows: readonly W[];
  isTrusted: (window: W) => boolean;
  currentOwner: () => HostIpcOwnerStamp | null;
}): number {
  if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) return 0;
  const initial = input.currentOwner();
  if (!initial?.dataOwnerId || !matchesHostIpcOwnerStamp(input.ownerStamp, initial)) return 0;
  const map = normalizeCompanionWallpapers(input.payload);
  let delivered = 0;
  for (const window of input.windows) {
    if (!input.isTrusted(window)) continue;
    const owner = input.currentOwner();
    if (!owner?.dataOwnerId || !matchesHostIpcOwnerStamp(input.ownerStamp, owner)) break;
    try {
      window.webContents.send(COMPANION_WALLPAPERS_CHANGED_CHANNEL, map);
      delivered += 1;
    } catch {
      continue;
    }
  }
  return delivered;
}
