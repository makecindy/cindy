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

export const DEVICE_IDENTITY_FILE = 'device-identity.json';
const REPLACEMENT_DEVICE_ID = /^[0-9a-f]{64}$/;

export interface RuntimeDeviceIdentity {
  deviceId: string;
  source: 'override' | 'hardware' | 'replacement';
  hardwareId: string | null;
  retiredDeviceIds?: readonly string[];
}

export interface ResolveDeviceIdentityOptions {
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

export function ensureSystemBinPathForMachineId(): void {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const required = ['/usr/sbin', '/sbin'];
  const raw = process.env.PATH ?? '';
  const present = new Set(raw.split(path.delimiter));
  const missing = required.filter((dir) => !present.has(dir));
  if (missing.length === 0) return;
  process.env.PATH = raw === '' ? missing.join(path.delimiter) : [raw, ...missing].join(path.delimiter);
}
