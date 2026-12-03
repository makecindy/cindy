/**
 * Account-scoped persistent WOL registry store.
 *
 * File: <userData>/device-link-wol-registry.json (mode 0600 on POSIX).
 *
 * Security invariants:
 * - Pure Node implementation (no Electron imports) so Desktop and Node Host share it.
 * - Records are strictly partitioned by hashed account scope so switching accounts never
 *   exposes or reuses another account's device MAC/subnet records.
 * - Every read and write re-validates MAC addresses and private IPv4 CIDR/broadcasts via
 *   `parseWolInterfaceTarget`.
 * - Never logs raw MAC addresses or IP addresses.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseWolInterfaceTarget,
  WOL_MAX_INTERFACES_PER_DEVICE,
  type WolInterfaceTarget,
} from '@cindy/device-link';
import { createLogger } from '../logger.js';

const log = createLogger('device-link:wol');

export interface WolStoredDeviceRecord {
  deviceId: string;
  interfaces: WolInterfaceTarget[];
  updatedAt: number;
}

interface WolRegistryFileData {
  version: 1;
  accounts: Record<string, Record<string, WolStoredDeviceRecord>>;
}

export interface WolRegistryStorePorts {
  getUserDataDir: () => string;
  now?: () => number;
}

const REGISTRY_FILE_NAME = 'device-link-wol-registry.json';
const MAX_DEVICES_PER_ACCOUNT = 128;

export function hashWolAccountScope(rawScope: string): string {
  return createHash('sha256').update(rawScope.trim()).digest('hex').slice(0, 24);
}

function normalizeInterfaces(raw: unknown): WolInterfaceTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: WolInterfaceTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseWolInterfaceTarget(item);
    if (!parsed) continue;
    const key = `${parsed.mac}|${parsed.subnetCidr}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= WOL_MAX_INTERFACES_PER_DEVICE) break;
  }
  return out;
}

function normalizeRegistryData(raw: unknown): WolRegistryFileData {
  const empty: WolRegistryFileData = { version: 1, accounts: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const root = raw as Record<string, unknown>;
  if (!root.accounts || typeof root.accounts !== 'object' || Array.isArray(root.accounts)) {
    return empty;
  }
  const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
  for (const [scopeKey, rawDevices] of Object.entries(root.accounts as Record<string, unknown>)) {
    if (!scopeKey || !rawDevices || typeof rawDevices !== 'object' || Array.isArray(rawDevices)) {
      continue;
    }
    const devices: Record<string, WolStoredDeviceRecord> = {};
    let count = 0;
    for (const [deviceId, rawRec] of Object.entries(rawDevices as Record<string, unknown>)) {
      const normalizedId = deviceId.trim();
      if (!normalizedId || normalizedId.length > 256 || !rawRec || typeof rawRec !== 'object') {
        continue;
      }
      const rec = rawRec as Record<string, unknown>;
      const interfaces = normalizeInterfaces(rec.interfaces);
      if (interfaces.length === 0) continue;
      const updatedAt =
        typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt >= 0
          ? rec.updatedAt
          : 0;
      devices[normalizedId] = { deviceId: normalizedId, interfaces, updatedAt };
      count += 1;
      if (count >= MAX_DEVICES_PER_ACCOUNT) break;
    }
    if (count > 0) {
      accounts[scopeKey] = devices;
    }
  }
  return { version: 1, accounts };
}

function interfacesEqual(a: readonly WolInterfaceTarget[], b: readonly WolInterfaceTarget[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i]!.mac !== b[i]!.mac
      || a[i]!.subnetCidr !== b[i]!.subnetCidr
      || a[i]!.broadcastAddress !== b[i]!.broadcastAddress
    ) {
      return false;
    }
  }
  return true;
}

export function createWolRegistryStore(ports: WolRegistryStorePorts) {
  const now = ports.now ?? Date.now;
  let cachedPath: string | null = null;
  let cachedMtimeMs = -1;
  let cachedData: WolRegistryFileData | null = null;

  function filePath(): string {
    return path.join(ports.getUserDataDir(), REGISTRY_FILE_NAME);
  }

  function readData(): WolRegistryFileData {
    const targetPath = filePath();
    if (cachedPath !== targetPath) {
      cachedPath = targetPath;
      cachedMtimeMs = -1;
      cachedData = null;
    }
    try {
      const stat = fs.statSync(targetPath);
      if (cachedData && stat.mtimeMs === cachedMtimeMs) {
        return cachedData;
      }
      const raw = fs.readFileSync(targetPath, 'utf8');
      const parsed = normalizeRegistryData(JSON.parse(raw));
      cachedMtimeMs = stat.mtimeMs;
      cachedData = parsed;
      return parsed;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        log.warn('failed to read wol registry, using empty fallback', { code: code ?? 'PARSE_ERROR' });
      }
      cachedMtimeMs = -1;
      cachedData = { version: 1, accounts: {} };
      return cachedData;
    }
  }

  function writeData(data: WolRegistryFileData): void {
    const targetPath = filePath();
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${now()}.tmp`;
    const serialized = JSON.stringify(data, null, 2);
    try {
      fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Windows / restricted filesystems may not support POSIX chmod.
      }
      fs.renameSync(tmpPath, targetPath);
      try {
        const stat = fs.statSync(targetPath);
        cachedPath = targetPath;
        cachedMtimeMs = stat.mtimeMs;
      } catch {
        cachedMtimeMs = -1;
      }
      cachedData = data;
    } catch (error) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      log.warn('failed to persist wol registry', {
        code: (error as NodeJS.ErrnoException | null)?.code ?? 'WRITE_ERROR',
      });
    }
  }

  function upsertDevice(
    rawAccountScope: string,
    deviceId: string,
    rawInterfaces: readonly WolInterfaceTarget[],
    updatedAt = now(),
  ): boolean {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    if (!scope || !id || id.length > 256) return false;
    const interfaces = normalizeInterfaces(rawInterfaces);
    if (interfaces.length === 0) return false;

    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    const bucket = data.accounts[scopeKey] ?? {};
    const existing = bucket[id];
    // Avoid redundant disk writes when interfaces are identical and recently saved (< 5 min).
    if (existing && interfacesEqual(existing.interfaces, interfaces) && updatedAt - existing.updatedAt < 300_000) {
      return false;
    }

    const nextBucket: Record<string, WolStoredDeviceRecord> = {
      ...bucket,
      [id]: { deviceId: id, interfaces, updatedAt },
    };
    writeData({
      version: 1,
      accounts: {
        ...data.accounts,
        [scopeKey]: nextBucket,
      },
    });
    return true;
  }

  function getDevice(rawAccountScope: string, deviceId: string): WolStoredDeviceRecord | null {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    if (!scope || !id) return null;
    const data = readData();
    const record = data.accounts[hashWolAccountScope(scope)]?.[id];
    if (!record) return null;
    return {
      deviceId: record.deviceId,
      interfaces: record.interfaces.map((item) => ({ ...item })),
      updatedAt: record.updatedAt,
    };
  }

  function listAccountDevices(rawAccountScope: string): WolStoredDeviceRecord[] {
    const scope = rawAccountScope.trim();
    if (!scope) return [];
    const data = readData();
    const bucket = data.accounts[hashWolAccountScope(scope)];
    if (!bucket) return [];
    return Object.values(bucket).map((record) => ({
      deviceId: record.deviceId,
      interfaces: record.interfaces.map((item) => ({ ...item })),
      updatedAt: record.updatedAt,
    }));
  }

  function removeDevice(rawAccountScope: string, deviceId: string): boolean {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    if (!scope || !id) return false;
    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    const bucket = data.accounts[scopeKey];
    if (!bucket || !(id in bucket)) return false;
    const nextBucket = { ...bucket };
    delete nextBucket[id];
    const nextAccounts = { ...data.accounts };
    if (Object.keys(nextBucket).length > 0) {
      nextAccounts[scopeKey] = nextBucket;
    } else {
      delete nextAccounts[scopeKey];
    }
    writeData({ version: 1, accounts: nextAccounts });
    return true;
  }

  function pruneUnregisteredDevices(
    rawAccountScope: string,
    registeredDeviceIds: ReadonlySet<string>,
  ): number {
    const scope = rawAccountScope.trim();
    if (!scope) return 0;
    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    const bucket = data.accounts[scopeKey];
    if (!bucket) return 0;
    let removed = 0;
    const nextBucket: Record<string, WolStoredDeviceRecord> = {};
    for (const [id, record] of Object.entries(bucket)) {
      if (registeredDeviceIds.has(id)) {
        nextBucket[id] = record;
      } else {
        removed += 1;
      }
    }
    if (removed === 0) return 0;
    const nextAccounts = { ...data.accounts };
    if (Object.keys(nextBucket).length > 0) {
      nextAccounts[scopeKey] = nextBucket;
    } else {
      delete nextAccounts[scopeKey];
    }
    writeData({ version: 1, accounts: nextAccounts });
    return removed;
  }

  function clearAccount(rawAccountScope: string): boolean {
    const scope = rawAccountScope.trim();
    if (!scope) return false;
    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    if (!(scopeKey in data.accounts)) return false;
    const nextAccounts = { ...data.accounts };
    delete nextAccounts[scopeKey];
    writeData({ version: 1, accounts: nextAccounts });
    return true;
  }

  return {
    upsertDevice,
    getDevice,
    listAccountDevices,
    removeDevice,
    pruneUnregisteredDevices,
    clearAccount,
  };
}

export type WolRegistryStore = ReturnType<typeof createWolRegistryStore>;
