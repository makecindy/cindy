import fs from 'node:fs';
import path from 'node:path';
import type { OrcaRemoteWorkerCompanionSummary } from '@cindy/device-link';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';

export interface StoredRemoteWorkerCompanion extends OrcaRemoteWorkerCompanionSummary {
  deviceId: string;
}

interface StoreFileV1 {
  version: 1;
  entries: Record<string, StoredRemoteWorkerCompanion>;
}

const FILE_NAME = 'orca-remote-companions.v1.json';
const MAX_ENTRIES = 500;

const cacheByScope = new Map<string, Map<string, StoredRemoteWorkerCompanion>>();

function resolveStorePath(): string | null {
  try {
    return ownerScopedUserDataPath(FILE_NAME);
  } catch {
    return null;
  }
}

function scopeKey(): string {
  try {
    return activeOwnerScopeKey();
  } catch {
    return 'default';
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

function loadScopeMap(): Map<string, StoredRemoteWorkerCompanion> {
  const key = scopeKey();
  const existing = cacheByScope.get(key);
  if (existing) return existing;
  const map = new Map<string, StoredRemoteWorkerCompanion>();
  const filePath = resolveStorePath();
  if (filePath) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreFileV1>;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        for (const [sessionId, entry] of Object.entries(parsed.entries)) {
          const valid = parseEntry(entry);
          if (valid && sessionId) map.set(sessionId, valid);
        }
      }
    } catch {
    }
  }
  cacheByScope.set(key, map);
  return map;
}

function flushScopeMap(map: Map<string, StoredRemoteWorkerCompanion>): void {
  const filePath = resolveStorePath();
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const entries: Record<string, StoredRemoteWorkerCompanion> = {};
    for (const [k, v] of map.entries()) entries[k] = v;
    const payload: StoreFileV1 = { version: 1, entries };
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
  }
}

export function readRemoteWorkerCompanion(
  proxySessionId: string,
  expectedDeviceId?: string,
): StoredRemoteWorkerCompanion | undefined {
  const entry = loadScopeMap().get(proxySessionId);
  if (!entry) return undefined;
  if (expectedDeviceId && entry.deviceId !== expectedDeviceId) return undefined;
  return entry;
}

export function saveRemoteWorkerCompanion(
  proxySessionId: string,
  companion: StoredRemoteWorkerCompanion,
): void {
  const map = loadScopeMap();
  map.delete(proxySessionId);
  map.set(proxySessionId, companion);
  while (map.size > MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
  flushScopeMap(map);
}

export function removeRemoteWorkerCompanion(proxySessionId: string): void {
  const map = loadScopeMap();
  if (!map.delete(proxySessionId)) return;
  flushScopeMap(map);
}

export function clearRemoteWorkerCompanionCacheForTests(): void {
  cacheByScope.clear();
}
