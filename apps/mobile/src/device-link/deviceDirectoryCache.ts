import type { DeviceInfo, DeviceView } from '@cindy/device-link';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { utf8ByteLength } from '@/session/utf8ByteLength';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from './selfHostedRelayRouting';

const STORAGE_PREFIX = 'xdt.mobileDeviceDirectory.v1.';
const MAX_DEVICES = 128;
const MAX_BYTES = 256 * 1024;
const WRITE_DELAY_MS = 400;
export const DEVICE_DIRECTORY_TTL_MS = 24 * 60 * 60_000;
const SECRET_PATTERN =
  /[\u0000-\u001f\u007f]|:\/\/|(?:https?|file|data|urn|mailto):|(?:^|\s)Bearer\s|-----BEGIN|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\./i;

export interface DeviceDirectoryStoragePort {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

interface Scope {
  accountKey: string;
  relayKey: string;
  ownerGeneration: number;
  relayGeneration: number;
  storageKey: string;
  devices: DeviceView[] | null;
  updatedAt: number;
  expiresAt: number;
  hydrated: boolean;
  hydrating: boolean;
  touched: boolean;
  dirty: boolean;
  writeQueued: boolean;
  readFailed: boolean;
}

const digest = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function safeString(v: unknown, max = 160): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > max || SECRET_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

function safeNullableString(v: unknown, max = 160): string | null {
  if (v === null || v === undefined) return null;
  return safeString(v, max) ?? null;
}

function sanitizeDeviceInfo(raw: unknown): DeviceInfo | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const cpuLabel = safeString(raw.cpuLabel, 120);
  const osVersion = safeString(raw.osVersion, 80);
  const modelLabel = safeString(raw.modelLabel, 120);
  const memoryGb =
    typeof raw.memoryGb === 'number' && Number.isFinite(raw.memoryGb) && raw.memoryGb > 0 && raw.memoryGb <= 4096
      ? raw.memoryGb
      : undefined;
  const info: DeviceInfo = {
    ...(cpuLabel ? { cpuLabel } : {}),
    ...(memoryGb !== undefined ? { memoryGb } : {}),
    ...(osVersion ? { osVersion } : {}),
    ...(modelLabel ? { modelLabel } : {}),
  };
  return Object.keys(info).length > 0 ? info : null;
}

function sanitizeDeviceView(raw: unknown): DeviceView | null {
  if (!isRecord(raw)) return null;
  const deviceId = safeString(raw.deviceId, 256);
  if (!deviceId) return null;
  const name = safeString(raw.name, 160) ?? '';
  const selfName = raw.selfName === undefined ? undefined : safeNullableString(raw.selfName, 160);
  const deviceInfo = sanitizeDeviceInfo(raw.deviceInfo);
  const platform = safeNullableString(raw.platform, 40);
  const app = safeString(raw.app, 64);
  const appVersion = safeNullableString(raw.appVersion, 64);
  const lastSeenAt = safeNullableString(raw.lastSeenAt, 64);
  return {
    deviceId,
    name,
    ...(selfName !== undefined ? { selfName } : {}),
    ...(deviceInfo !== undefined ? { deviceInfo } : {}),
    platform,
    ...(app ? { app } : {}),
    appVersion,
    lastSeenAt,
    online: raw.online === true,
    busy: raw.busy === true,
    remoteControlEnabled: raw.remoteControlEnabled === true,
    ...(typeof raw.remoteDesktopEnabled === 'boolean' ? { remoteDesktopEnabled: raw.remoteDesktopEnabled } : {}),
    isSelf: raw.isSelf === true,
  };
}

function sanitizeDeviceList(raw: unknown): DeviceView[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: DeviceView[] = [];
  for (const item of raw.slice(0, MAX_DEVICES)) {
    const clean = sanitizeDeviceView(item);
    if (!clean || seen.has(clean.deviceId)) continue;
    seen.add(clean.deviceId);
    out.push(clean);
  }
  return out;
}

let storage: DeviceDirectoryStoragePort | undefined;
let active: Scope | null = null;
let queue = Promise.resolve();
let writeTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function clearWriteTimer(): void {
  if (writeTimer !== undefined) {
    clearTimeout(writeTimer);
    writeTimer = undefined;
  }
}

function enqueue(work: () => Promise<void>): Promise<void> {
  queue = queue.then(work).catch(() => undefined);
  return queue;
}

function currentScopeIdentity(): {
  accountKey: string;
  relayKey: string;
  ownerGeneration: number;
  relayGeneration: number;
} | null {
  const owner = getMobileAuthOwner();
  if (!owner.accountKey || owner.switching) return null;
  return {
    accountKey: owner.accountKey,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    ownerGeneration: owner.generation,
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function createScope(
  accountKey: string,
  relayKey: string,
  ownerGeneration: number,
  relayGeneration: number,
): Scope {
  return {
    accountKey,
    relayKey,
    ownerGeneration,
    relayGeneration,
    storageKey: `${STORAGE_PREFIX}${digest(accountKey)}.${relayKey}`,
    devices: null,
    updatedAt: 0,
    expiresAt: 0,
    hydrated: false,
    hydrating: false,
    touched: false,
    dirty: false,
    writeQueued: false,
    readFailed: false,
  };
}

function ensureActiveScope(): Scope | null {
  const identity = currentScopeIdentity();
  if (!identity) {
    if (active) {
      clearWriteTimer();
      active = null;
    }
    return null;
  }
  if (
    active
    && active.accountKey === identity.accountKey
    && active.relayKey === identity.relayKey
    && active.ownerGeneration === identity.ownerGeneration
    && active.relayGeneration === identity.relayGeneration
  ) {
    return active;
  }
  clearWriteTimer();
  active = createScope(
    identity.accountKey,
    identity.relayKey,
    identity.ownerGeneration,
    identity.relayGeneration,
  );
  return active;
}

function scheduleWrite(scope: Scope, immediate = false): void {
  if (!storage || scope.readFailed) return;
  scope.dirty = true;
  if (immediate) {
    void flushDeviceDirectoryCache();
    return;
  }
  if (writeTimer === undefined) {
    writeTimer = setTimeout(() => {
      writeTimer = undefined;
      void flushDeviceDirectoryCache();
    }, WRITE_DELAY_MS);
  }
}

export function installDeviceDirectoryStorage(port: DeviceDirectoryStoragePort): void {
  storage = port;
}

export function flushDeviceDirectoryCache(): Promise<void> {
  clearWriteTimer();
  const scope = active;
  if (!scope?.dirty || scope.writeQueued || scope.readFailed || !storage) return queue;
  scope.writeQueued = true;
  return enqueue(async () => {
    scope.writeQueued = false;
    if (active !== scope || !scope.dirty || scope.readFailed || !storage) return;
    const now = Date.now();
    scope.dirty = false;
    try {
      if (!scope.devices || scope.expiresAt <= now) {
        await storage.removeItem(scope.storageKey);
        return;
      }
      const payload = JSON.stringify({
        version: 1,
        owner: digest(scope.accountKey),
        relay: scope.relayKey,
        updatedAt: scope.updatedAt,
        expiresAt: scope.expiresAt,
        devices: scope.devices,
      });
      if (utf8ByteLength(payload) > MAX_BYTES) {
        await storage.removeItem(scope.storageKey);
        return;
      }
      await storage.setItem(scope.storageKey, payload);
    } catch {
      if (active === scope) scope.dirty = true;
    }
  });
}

registerBackgroundCacheFlusher('device-directory', flushDeviceDirectoryCache);

export function activateDeviceDirectoryScope(accountKey: string, relayKey: string): Promise<void> {
  if (!accountKey || !storage) {
    clearWriteTimer();
    if (active) {
      active = null;
      notify();
    }
    return queue;
  }
  const owner = getMobileAuthOwner();
  const relayGen = getSelfHostedRelayRouteGeneration();
  const sameScope = active && active.accountKey === accountKey && active.relayKey === relayKey;
  if (sameScope && (active!.hydrated || active!.hydrating)) return queue;
  clearWriteTimer();
  const scope = sameScope
    ? active!
    : createScope(accountKey, relayKey, owner.generation, relayGen);
  scope.hydrating = true;
  active = scope;
  notify();
  const expectedOwner = digest(accountKey);
  return enqueue(async () => {
    try {
      let raw: string | null;
      try {
        raw = await storage!.getItem(scope.storageKey);
      } catch {
        if (active === scope) scope.readFailed = true;
        return;
      }
      if (!raw || active !== scope) return;
      if (raw.length > MAX_BYTES || utf8ByteLength(raw) > MAX_BYTES) {
        scope.dirty = true;
        return;
      }
      const saved = JSON.parse(raw) as unknown;
      const now = Date.now();
      if (
        !isRecord(saved)
        || saved.version !== 1
        || saved.owner !== expectedOwner
        || saved.relay !== relayKey
        || typeof saved.expiresAt !== 'number'
        || !Number.isFinite(saved.expiresAt)
        || saved.expiresAt <= now
        || saved.expiresAt > now + DEVICE_DIRECTORY_TTL_MS
      ) {
        scope.dirty = true;
        return;
      }
      const devices = sanitizeDeviceList(saved.devices);
      if (!devices) {
        scope.dirty = true;
        return;
      }
      if (!scope.touched) {
        scope.devices = devices;
        scope.updatedAt = typeof saved.updatedAt === 'number' && Number.isFinite(saved.updatedAt) ? saved.updatedAt : now;
        scope.expiresAt = saved.expiresAt;
      }
    } catch {
      if (active === scope) scope.dirty = true;
    } finally {
      if (active === scope) {
        scope.hydrated = true;
        scope.hydrating = false;
        notify();
        if (scope.dirty && !scope.readFailed) scheduleWrite(scope);
      }
    }
  });
}

export function clearDeviceDirectoryAccount(accountKey: string): Promise<void> {
  if (!accountKey) return queue;
  const prefix = `${STORAGE_PREFIX}${digest(accountKey)}.`;
  if (active?.accountKey === accountKey) {
    clearWriteTimer();
    active = null;
    notify();
  }
  return enqueue(async () => {
    if (!storage) return;
    try {
      const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(prefix));
      await Promise.all(keys.map((key) => storage!.removeItem(key).catch(() => undefined)));
    } catch {
    }
  });
}

export function clearDeviceDirectoryCache(): void {
  clearWriteTimer();
  if (!active) return;
  active = null;
  notify();
}

export function clearPersistedDeviceDirectoryCache(): Promise<void> {
  clearDeviceDirectoryCache();
  return enqueue(async () => {
    if (!storage) return;
    try {
      const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(STORAGE_PREFIX));
      await Promise.all(keys.map((key) => storage!.removeItem(key).catch(() => undefined)));
    } catch {
    }
  });
}

export function getCachedDeviceDirectory(now = Date.now()): readonly DeviceView[] | null {
  const scope = ensureActiveScope();
  if (!scope || !scope.devices) return null;
  if (scope.expiresAt <= now) {
    scope.devices = null;
    return null;
  }
  return scope.devices;
}

export function putCachedDeviceDirectory(
  owner: ReturnType<typeof getMobileAuthOwner>,
  relayGeneration: number,
  devices: readonly DeviceView[],
  now = Date.now(),
): void {
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  const sanitized = sanitizeDeviceList(devices);
  if (!sanitized) return;
  scope.touched = true;
  scope.devices = sanitized;
  scope.updatedAt = now;
  scope.expiresAt = now + DEVICE_DIRECTORY_TTL_MS;
  scheduleWrite(scope);
  notify();
}

export function renameCachedDeviceDirectoryEntry(
  owner: ReturnType<typeof getMobileAuthOwner>,
  relayGeneration: number,
  deviceId: string,
  name: string,
): void {
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) return;
  const scope = ensureActiveScope();
  if (!scope?.devices) return;
  const safeName = safeString(name, 160);
  if (!safeName) return;
  let changed = false;
  const next = scope.devices.map((device) => {
    if (device.deviceId !== deviceId) return device;
    if (device.name === safeName) return device;
    changed = true;
    return { ...device, name: safeName };
  });
  if (!changed) return;
  scope.touched = true;
  scope.devices = next;
  scope.updatedAt = Date.now();
  scope.expiresAt = scope.updatedAt + DEVICE_DIRECTORY_TTL_MS;
  scheduleWrite(scope);
  notify();
}

export function removeCachedDeviceDirectoryEntry(
  owner: ReturnType<typeof getMobileAuthOwner>,
  relayGeneration: number,
  deviceId: string,
): void {
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) return;
  const scope = ensureActiveScope();
  if (!scope?.devices) return;
  const next = scope.devices.filter((device) => device.deviceId !== deviceId);
  if (next.length === scope.devices.length) return;
  scope.touched = true;
  scope.devices = next;
  scope.updatedAt = Date.now();
  scope.expiresAt = scope.updatedAt + DEVICE_DIRECTORY_TTL_MS;
  scheduleWrite(scope);
  notify();
}

export function subscribeDeviceDirectory(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getDeviceDirectorySnapshot(): readonly DeviceView[] | null {
  return getCachedDeviceDirectory();
}

export function resetDeviceDirectoryCacheForTests(): void {
  clearWriteTimer();
  active = null;
  storage = undefined;
  queue = Promise.resolve();
  notify();
}

subscribeMobileAuthOwner(() => clearDeviceDirectoryCache());
subscribeSelfHostedRelayRoute(() => clearDeviceDirectoryCache());
