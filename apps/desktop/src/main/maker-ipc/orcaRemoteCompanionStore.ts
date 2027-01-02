import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OrcaRemoteWorkerCompanionSummary } from '@cindy/device-link';
import * as appSessionState from '../appSessionState.js';
import { createLogger } from '../logger.js';

export interface StoredRemoteWorkerCompanion extends OrcaRemoteWorkerCompanionSummary {
  deviceId: string;
}

interface StoreFileV1 {
  version: 1;
  entries: Record<string, StoredRemoteWorkerCompanion>;
}

interface DiskCacheEntry {
  scope: string;
  filePath: string;
  map: Map<string, StoredRemoteWorkerCompanion>;
}

interface UnbackedCacheEntry {
  scope: string;
  map: Map<string, StoredRemoteWorkerCompanion>;
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

const FILE_NAME = 'orca-remote-companions.v1.json';
const MAX_ENTRIES = 500;
const WARN_THROTTLE_MS = 30_000;
const SAFE_ERROR_CODES = new Set(['EIO', 'EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'EMFILE']);

const log = createLogger('orcaRemoteCompanionStore');

let diskCache: DiskCacheEntry | null = null;
let unbackedCache: UnbackedCacheEntry | null = null;
let invalidationEpoch = 0;
const lastWarnAt = new Map<string, number>();

function invalidateCaches(): void {
  invalidationEpoch += 1;
  diskCache = null;
  unbackedCache = null;
}

if (typeof appSessionState.onAppSessionInvalidated === 'function') {
  appSessionState.onAppSessionInvalidated(invalidateCaches);
}
if (typeof appSessionState.onAppSessionCommitted === 'function') {
  appSessionState.onAppSessionCommitted(invalidateCaches);
}

function isBoundaryPending(): boolean {
  try {
    return typeof appSessionState.isAppSessionBoundaryPending === 'function'
      && appSessionState.isAppSessionBoundaryPending();
  } catch {
    return true;
  }
}

function resolveStorePath(): string | null {
  try {
    const resolved = appSessionState.ownerScopedUserDataPath(FILE_NAME);
    return typeof resolved === 'string' && resolved.trim().length > 0 ? resolved : null;
  } catch {
    return null;
  }
}

function resolveScopeKey(): string | null {
  try {
    const key = appSessionState.activeOwnerScopeKey();
    return typeof key === 'string' && key.trim().length > 0 ? key : null;
  } catch {
    return null;
  }
}

function isTargetStillCurrent(expectedScope: string, expectedPath: string, expectedEpoch: number): boolean {
  if (invalidationEpoch !== expectedEpoch) return false;
  if (isBoundaryPending()) return false;
  return resolveScopeKey() === expectedScope && resolveStorePath() === expectedPath;
}

function readErrorCode(error: unknown): unknown {
  try {
    return (error as NodeJS.ErrnoException | null | undefined)?.code;
  } catch {
    return undefined;
  }
}

function failureCode(error: unknown): string {
  const code = readErrorCode(error);
  return typeof code === 'string' && SAFE_ERROR_CODES.has(code) ? code : 'UNKNOWN';
}

function warnOperationFailure(operation: string, phase: string, message: string, code: string): void {
  const key = `${operation}:${phase}`;
  const now = Date.now();
  const last = lastWarnAt.get(key);
  if (last !== undefined && now - last < WARN_THROTTLE_MS) return;
  try {
    log.warn(message, { code });
    lastWarnAt.set(key, now);
  } catch {
  }
}

function clearWarnThrottle(operation: string): void {
  for (const key of lastWarnAt.keys()) {
    if (key.startsWith(`${operation}:`)) lastWarnAt.delete(key);
  }
}

function parseEntry(raw: unknown): StoredRemoteWorkerCompanion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id.trim()) return null;
  if (typeof r.name !== 'string' || !r.name.trim()) return null;
  if (typeof r.deviceId !== 'string' || !r.deviceId.trim()) return null;
  return {
    id: r.id,
    name: r.name,
    deviceId: r.deviceId,
    ...(typeof r.avatar === 'string' || r.avatar === null ? { avatar: r.avatar } : {}),
    ...(typeof r.avatarColor === 'string' || r.avatarColor === null ? { avatarColor: r.avatarColor } : {}),
  };
}

function parseStoreFile(raw: string): { ok: true; map: Map<string, StoredRemoteWorkerCompanion> } | { ok: false; code: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'INVALID_ROOT' };
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    return { ok: false, code: 'UNSUPPORTED_VERSION' };
  }
  if (!record.entries || typeof record.entries !== 'object' || Array.isArray(record.entries)) {
    return { ok: false, code: 'INVALID_ENTRIES' };
  }
  const map = new Map<string, StoredRemoteWorkerCompanion>();
  for (const [sessionId, entry] of Object.entries(record.entries as Record<string, unknown>)) {
    const valid = parseEntry(entry);
    if (valid && sessionId) map.set(sessionId, valid);
  }
  return { ok: true, map };
}

function readDiskSnapshot(
  expectedScope: string,
  filePath: string,
  expectedEpoch: number,
): Map<string, StoredRemoteWorkerCompanion> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = readErrorCode(error);
    if (code === 'ENOENT') {
      if (!isTargetStillCurrent(expectedScope, filePath, expectedEpoch)) return null;
      clearWarnThrottle('read');
      return new Map();
    }
    warnOperationFailure('read', 'read', 'failed to read remote worker companion store', failureCode(error));
    return null;
  }
  const parsed = parseStoreFile(raw);
  if (!parsed.ok) {
    warnOperationFailure('read', 'parse', 'remote worker companion store is unreadable', parsed.code);
    return null;
  }
  if (!isTargetStillCurrent(expectedScope, filePath, expectedEpoch)) return null;
  clearWarnThrottle('read');
  return parsed.map;
}

function cleanupOwnedTmp(tmpPath: string, identity: FileIdentity | null): void {
  try {
    if (identity) {
      const current = fs.lstatSync(tmpPath, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino) return;
    }
    fs.rmSync(tmpPath, { force: true });
  } catch {
  }
}

function flushScopeMap(
  expectedScope: string,
  filePath: string,
  expectedEpoch: number,
  map: Map<string, StoredRemoteWorkerCompanion>,
): boolean {
  const entries: Record<string, StoredRemoteWorkerCompanion> = {};
  for (const [k, v] of map.entries()) entries[k] = v;
  const payload: StoreFileV1 = { version: 1, entries };
  const serialized = JSON.stringify(payload);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID()}`;
  let ownedTmp = false;
  let createdIdentity: FileIdentity | null = null;
  let committed = false;
  try {
    if (!isTargetStillCurrent(expectedScope, filePath, expectedEpoch)) return false;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (!isTargetStillCurrent(expectedScope, filePath, expectedEpoch)) return false;
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(tmpPath, flags, 0o600);
    ownedTmp = true;
    try {
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        createdIdentity = { dev: stat.dev, ino: stat.ino };
      } catch {
        createdIdentity = null;
      }
      if (!isTargetStillCurrent(expectedScope, filePath, expectedEpoch)) return false;
      fs.writeFileSync(fd, serialized, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (!isTargetStillCurrent(expectedScope, filePath, expectedEpoch)) return false;
    fs.renameSync(tmpPath, filePath);
    committed = true;
    return true;
  } catch (error) {
    warnOperationFailure('persist', 'write', 'failed to persist remote worker companion store', failureCode(error));
    return false;
  } finally {
    if (ownedTmp && !committed) {
      cleanupOwnedTmp(tmpPath, createdIdentity);
    }
  }
}

function applySaveMutation(
  map: Map<string, StoredRemoteWorkerCompanion>,
  proxySessionId: string,
  companion: StoredRemoteWorkerCompanion,
): void {
  map.delete(proxySessionId);
  map.set(proxySessionId, { ...companion });
  while (map.size > MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

function matchEntry(
  entry: StoredRemoteWorkerCompanion | undefined,
  expectedDeviceId?: string,
): StoredRemoteWorkerCompanion | undefined {
  if (!entry) return undefined;
  if (expectedDeviceId && entry.deviceId !== expectedDeviceId) return undefined;
  return { ...entry };
}

export function readRemoteWorkerCompanion(
  proxySessionId: string,
  expectedDeviceId?: string,
): StoredRemoteWorkerCompanion | undefined {
  if (isBoundaryPending()) return undefined;
  const scope = resolveScopeKey();
  if (!scope) {
    diskCache = null;
    unbackedCache = null;
    return undefined;
  }
  const filePath = resolveStorePath();
  if (!filePath) {
    diskCache = null;
    if (unbackedCache && unbackedCache.scope !== scope) unbackedCache = null;
    return matchEntry(unbackedCache?.map.get(proxySessionId), expectedDeviceId);
  }
  unbackedCache = null;
  const epoch = invalidationEpoch;
  if (diskCache && diskCache.scope === scope && diskCache.filePath === filePath) {
    return matchEntry(diskCache.map.get(proxySessionId), expectedDeviceId);
  }
  diskCache = null;
  const snapshot = readDiskSnapshot(scope, filePath, epoch);
  if (!snapshot) return undefined;
  if (isTargetStillCurrent(scope, filePath, epoch)) {
    diskCache = { scope, filePath, map: snapshot };
  }
  return matchEntry(snapshot.get(proxySessionId), expectedDeviceId);
}

export function saveRemoteWorkerCompanion(
  proxySessionId: string,
  companion: StoredRemoteWorkerCompanion,
): void {
  if (isBoundaryPending()) return;
  const scope = resolveScopeKey();
  if (!scope) {
    diskCache = null;
    unbackedCache = null;
    warnOperationFailure('save', 'scope', 'skipped remote worker companion save without owner scope', 'OWNER_SCOPE_UNAVAILABLE');
    return;
  }
  const filePath = resolveStorePath();
  if (!filePath) {
    diskCache = null;
    if (!unbackedCache || unbackedCache.scope !== scope) {
      unbackedCache = { scope, map: new Map() };
    }
    applySaveMutation(unbackedCache.map, proxySessionId, companion);
    return;
  }
  unbackedCache = null;
  const epoch = invalidationEpoch;
  const snapshot = readDiskSnapshot(scope, filePath, epoch);
  if (!snapshot) {
    diskCache = null;
    return;
  }
  const nextMap = new Map(snapshot);
  applySaveMutation(nextMap, proxySessionId, companion);
  const ok = flushScopeMap(scope, filePath, epoch, nextMap);
  if (!isTargetStillCurrent(scope, filePath, epoch)) {
    diskCache = null;
    return;
  }
  diskCache = { scope, filePath, map: ok ? nextMap : snapshot };
}

export function removeRemoteWorkerCompanion(proxySessionId: string): void {
  if (isBoundaryPending()) return;
  const scope = resolveScopeKey();
  if (!scope) {
    diskCache = null;
    unbackedCache = null;
    warnOperationFailure('remove', 'scope', 'skipped remote worker companion remove without owner scope', 'OWNER_SCOPE_UNAVAILABLE');
    return;
  }
  const filePath = resolveStorePath();
  if (!filePath) {
    diskCache = null;
    if (unbackedCache && unbackedCache.scope !== scope) unbackedCache = null;
    unbackedCache?.map.delete(proxySessionId);
    return;
  }
  unbackedCache = null;
  const epoch = invalidationEpoch;
  const snapshot = readDiskSnapshot(scope, filePath, epoch);
  if (!snapshot) {
    diskCache = null;
    return;
  }
  if (!snapshot.has(proxySessionId)) {
    diskCache = isTargetStillCurrent(scope, filePath, epoch) ? { scope, filePath, map: snapshot } : null;
    return;
  }
  const nextMap = new Map(snapshot);
  nextMap.delete(proxySessionId);
  const ok = flushScopeMap(scope, filePath, epoch, nextMap);
  if (!isTargetStillCurrent(scope, filePath, epoch)) {
    diskCache = null;
    return;
  }
  diskCache = { scope, filePath, map: ok ? nextMap : snapshot };
}

export function clearRemoteWorkerCompanionCacheForTests(): void {
  diskCache = null;
  unbackedCache = null;
  lastWarnAt.clear();
}
