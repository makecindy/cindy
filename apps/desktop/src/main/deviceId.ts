/**
 * deviceId.ts
 * ---------------------------------------------------------------------------
 * `node-machine-id`'s `machineIdSync()` runs bare `ioreg` on macOS (and relies on
 * `/usr/sbin:/sbin` on Linux). An app launched from Finder/Dock inherits a minimal
 * PATH — often just `/usr/bin:/bin` — that omits those dirs, so the command isn't
 * found and `machineIdSync()` throws `ioreg: command not found`. Because the device
 * id is read at module top level, that throw took the whole main process down on
 * launch — the "打开即闪退" (launch → instant crash) reported on packaged 0.1.14.
 *
 * The fix is just to guarantee the system bin dirs are on PATH before any device-id
 * probe runs. Call `ensureSystemBinPathForMachineId()` once, early in startup,
 * before the module that reads the device id loads.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cloudGuestVerifierKey,
  hasCloudGuestStateSync,
  readCloudGuestSync,
} from '@cindy/auth-client/linux-cloud';
import { PERSISTED_AUTH_CREDENTIAL_KEYS } from './authCredentialKeys.js';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';

/**
 * A computer whose hardware id collides with another computer's (Windows images
 * deployed without regenerating MachineGuid, or Linux cloud desktops reset on a
 * hypervisor with a fixed DMI product_uuid / machine-id) takes a per-install
 * replacement identity. The record lives at the profile root, shared by Desktop
 * and the Node Host.
 */
export const DEVICE_IDENTITY_FILE = 'device-identity.json';
const REPLACEMENT_DEVICE_ID = /^[0-9a-f]{64}$/;

export interface RuntimeDeviceIdentity {
  deviceId: string;
  source: 'override' | 'hardware' | 'replacement';
  /** The hardware id read on this start; null under an explicit override. */
  hardwareId: string | null;
  retiredDeviceIds?: readonly string[];
}

export interface ResolveDeviceIdentityOptions {
  /**
   * Invoked only when neither an explicit override nor a valid replacement
   * record exists yet. Returning true atomically creates `device-identity.json`
   * with a fresh random identity before first sign-in.
   */
  shouldProvisionReplacement?: () => boolean;
}

export interface CloudGuestIdentityProbe {
  requestId: string;
  membershipId: string;
  organizationId: string;
  receipt: string;
  protocol?: 'tencent-init-key-v1';
}

export interface FreshCloudDesktopProfileDeps {
  platform?: NodeJS.Platform;
  readCloudGuest?: () => CloudGuestIdentityProbe | null;
  hasCloudGuestState?: (guest: CloudGuestIdentityProbe, homeDir?: string) => boolean;
  homeDir?: string;
  probePath?: (filePath: string) => void;
}

/**
 * The replacement only applies on the computer whose hardware id it replaced: a
 * profile copied to another computer, or a hardware id changed afterwards, falls back
 * to that hardware id instead of carrying the identity elsewhere. A missing or
 * malformed record means no replacement.
 */
function readReplacementDeviceIdentity(profileDir: string, physicalId: string): {
  deviceId: string; retiredDeviceIds: string[];
} | null {
  let raw: string | null;
  try {
    raw = readAtomicFileSync(path.join(profileDir, DEVICE_IDENTITY_FILE));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as { version?: unknown; deviceId?: unknown; replaces?: unknown; retiredDeviceIds?: unknown };
    if (record?.version !== 1 || record.replaces !== physicalId) return null;
    if (typeof record.deviceId !== 'string' || !REPLACEMENT_DEVICE_ID.test(record.deviceId)) return null;
    if (record.deviceId === physicalId) return null;
    const retired = Array.isArray(record.retiredDeviceIds)
      ? record.retiredDeviceIds.filter((id): id is string =>
        typeof id === 'string' && REPLACEMENT_DEVICE_ID.test(id) && id !== record.deviceId)
      : [];
    return { deviceId: record.deviceId, retiredDeviceIds: [...new Set([physicalId, ...retired])] };
  } catch {
    return null;
  }
}

/**
 * Gives this computer a new random identity in the same shape as the hardware-derived
 * one (64 lowercase hex, within the server's 64-character limit). Takes effect on the
 * next start; returns the new id.
 */
export function writeReplacementDeviceId(profileDir: string, physicalId: string, outgoingId = physicalId): string {
  const deviceId = randomBytes(32).toString('hex');
  const previous = readReplacementDeviceIdentity(profileDir, physicalId);
  const retiredDeviceIds = [...new Set([...(previous?.retiredDeviceIds ?? []), outgoingId])]
    .filter((id) => id !== physicalId);
  atomicWriteFileSync(
    path.join(profileDir, DEVICE_IDENTITY_FILE),
    JSON.stringify({ version: 1, deviceId, replaces: physicalId, retiredDeviceIds, createdAt: Date.now() }),
  );
  return deviceId;
}

/**
 * Atomically creates `device-identity.json` once if absent (`wx` + hard `link`),
 * so concurrent launches converge on the same identity and pre-existing files or
 * symlinks are never overwritten.
 */
function ensureReplacementDeviceIdentity(
  profileDir: string,
  physicalId: string,
): { deviceId: string; retiredDeviceIds: string[] } | null {
  const existing = readReplacementDeviceIdentity(profileDir, physicalId);
  if (existing) return existing;

  let deviceId = randomBytes(32).toString('hex');
  while (deviceId === physicalId) {
    deviceId = randomBytes(32).toString('hex');
  }
  const target = path.join(profileDir, DEVICE_IDENTITY_FILE);
  const temp = path.join(profileDir, `.${DEVICE_IDENTITY_FILE}.${randomBytes(16).toString('hex')}.tmp`);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const contents = JSON.stringify({ version: 1, deviceId, replaces: physicalId, retiredDeviceIds: [], createdAt: Date.now() });
  const descriptor = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(descriptor, contents);
    } finally {
      fs.closeSync(descriptor);
    }
    try {
      fs.linkSync(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      return readReplacementDeviceIdentity(profileDir, physicalId);
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Best-effort temp cleanup.
    }
  }
  return { deviceId, retiredDeviceIds: [physicalId] };
}

function hasPersistedSafeStorageKeysSync(
  profileDir: string,
  keys: readonly string[],
  probePath: (filePath: string) => void = (filePath) => { fs.lstatSync(filePath); },
): boolean {
  const safeStorageDir = path.join(profileDir, 'safe-storage');
  return keys.some((key) =>
    ['', '.bak'].some((suffix) => {
      try {
        probePath(path.join(safeStorageDir, `${key}.enc${suffix}`));
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
      }
    }),
  );
}

/**
 * Returns true only for a Linux cloud desktop whose enrollment has not yet
 * started or persisted credentials. Fails closed (false) on any ambiguity or
 * I/O error so already-enrolled cloud desktops upgrading in place preserve
 * their existing device identity and reconnect binding.
 */
export function isFreshCloudDesktopProfile(
  profileDir: string,
  deps: FreshCloudDesktopProfileDeps = {},
): boolean {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const readGuest = deps.readCloudGuest ?? readCloudGuestSync;
  const hasState = deps.hasCloudGuestState ?? hasCloudGuestStateSync;
  const homeDir = deps.homeDir ?? os.homedir();
  try {
    const guest = readGuest();
    if (!guest) return false;
    if (hasState(guest, homeDir)) return false;
    const keys = [...PERSISTED_AUTH_CREDENTIAL_KEYS, cloudGuestVerifierKey(guest)];
    if (hasPersistedSafeStorageKeysSync(profileDir, keys, deps.probePath)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Auth, remote registration and the Node launcher must use one identity. An
 * explicitly isolated instance must never silently register its physical host. */
export function resolveRuntimeDeviceIdentity(
  readPhysicalId: () => string,
  override = process.env.XDT_DEVICE_ID_OVERRIDE,
  profileDir?: string,
  options?: ResolveDeviceIdentityOptions,
): RuntimeDeviceIdentity {
  const explicit = override?.trim();
  if (explicit) return { deviceId: explicit, source: 'override', hardwareId: null };
  ensureSystemBinPathForMachineId();
  const hardwareId = readPhysicalId();
  const replacement = profileDir ? readReplacementDeviceIdentity(profileDir, hardwareId) : null;
  if (replacement) return { ...replacement, source: 'replacement', hardwareId };
  if (profileDir && options?.shouldProvisionReplacement) {
    try {
      if (options.shouldProvisionReplacement()) {
        const provisioned = ensureReplacementDeviceIdentity(profileDir, hardwareId);
        if (provisioned) return { ...provisioned, source: 'replacement', hardwareId };
      }
    } catch {
      // Fail closed: keep the hardware identity rather than crashing startup.
    }
  }
  return { deviceId: hardwareId, source: 'hardware', hardwareId };
}

export function resolveRuntimeDeviceId(
  readPhysicalId: () => string,
  override = process.env.XDT_DEVICE_ID_OVERRIDE,
  profileDir?: string,
): string {
  return resolveRuntimeDeviceIdentity(readPhysicalId, override, profileDir).deviceId;
}

/**
 * Ensure the system bin directories are on PATH so `node-machine-id`'s bare
 * `ioreg` / `hostnamectl` invocations resolve regardless of how the app was
 * launched. Idempotent; safe to call before `app` is ready. No-op on Windows
 * (registry-based, no PATH dependency).
 */
export function ensureSystemBinPathForMachineId(): void {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const required = ['/usr/sbin', '/sbin'];
  const raw = process.env.PATH ?? '';
  // Membership check only — the Set may include empty segments; that's fine, we
  // only look up the required dirs.
  const present = new Set(raw.split(path.delimiter));
  const missing = required.filter((dir) => !present.has(dir));
  if (missing.length === 0) return;
  // Non-empty PATH: keep it verbatim (including any empty segments, which mean
  // CWD on Unix) and append the missing dirs at the end — no reordering, no
  // dropped segments. Empty/unset PATH: set just the system dirs; we intentionally
  // do not materialise an implicit "" / CWD entry into PATH.
  process.env.PATH = raw === '' ? missing.join(path.delimiter) : [raw, ...missing].join(path.delimiter);
}
