import { compareAppUpdateVersions } from '../updateVersionPolicy.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { createLogger } from '../logger.js';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import {
  decodeUsageDeviceRowsResponse,
  isDayKey,
  isUnixMs,
  sanitizeUsageDeviceRows,
  type UsageDeviceRows,
  type UsageTaskDelta,
} from './usageDeviceRows.js';

const log = createLogger('peerUsageSync');

const USAGE_DEVICE_ROWS_CHANNEL = MAKER_INVOKE.USAGE_DEVICE_ROWS;
const SYNC_MIN_INTERVAL_MS = 60_000;
const PEER_FANOUT = 3;
const CACHE_VERSION = 2;

export type UsageDeviceStatus =
  | 'ok'
  | 'syncing'
  | 'offline'
  | 'remote-disabled'
  | 'unsupported'
  | 'error';

export interface UsageDeviceSummary {
  deviceId: string;
  name: string;
  platform: string | null;
  isSelf: boolean;
  syncedAt: number | null;
  status: UsageDeviceStatus;
}

interface CachedPeer {
  name: string;
  platform: string | null;
  syncedAt: number;
  todayKey: string;
  tasksToken?: string;
  rows: UsageDeviceRows;
}

interface CacheFile {
  version: number;
  peers: Record<string, CachedPeer>;
}

export interface PeerUsageSyncDeps {
  userId(): string | null;
  selfDeviceId(): string | null;
  listDevices(): Promise<{ devices: DeviceLinkDeviceView[] }>;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
  ): Promise<
    { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }
  >;
  readCache(userId: string): Promise<string | null>;
  writeCache(userId: string, contents: string): Promise<boolean>;
  now(): number;
}

export interface PeerUsageSnapshot {
  version: number;
  selfDeviceId: string | null;
  devices: UsageDeviceSummary[];
  peerRows: ReadonlyMap<string, UsageDeviceRows>;
}

export interface PeerUsageSync {
  snapshot(): Promise<PeerUsageSnapshot>;
  sync(): Promise<void>;
  drain(): Promise<void>;
  isSyncing(): boolean;
  version(): number;
}

function dayBefore(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, (d ?? 1) - 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function mergeIncrementalRows(
  cached: UsageDeviceRows | null,
  sinceDay: string | null,
  incoming: UsageDeviceRows,
  tasksDelta?: UsageTaskDelta,
): UsageDeviceRows {
  let tasks = incoming.tasks;
  if (cached && sinceDay !== null && tasksDelta) {
    const removed = new Set(tasksDelta.removedTaskIds);
    const upserted = new Map(incoming.tasks.map((task) => [task.sessionId, task]));
    const seen = new Set<string>();
    tasks = [];
    for (const existing of cached.tasks) {
      if (removed.has(existing.sessionId)) continue;
      seen.add(existing.sessionId);
      tasks.push(upserted.get(existing.sessionId) ?? existing);
    }
    for (const added of incoming.tasks) {
      if (removed.has(added.sessionId) || seen.has(added.sessionId)) continue;
      seen.add(added.sessionId);
      tasks.push(added);
    }
  }
  const taskIds = new Set(tasks.map((task) => task.sessionId));
  const merged =
    !cached || sinceDay === null
      ? { ...incoming, tasks }
      : {
          ...(incoming.providerYears ? { providerYears: incoming.providerYears } : {}),
          spendDays: [
            ...cached.spendDays.filter((row) => row.day < sinceDay),
            ...incoming.spendDays,
          ],
          modelRows: [
            ...cached.modelRows.filter((row) => row.day < sinceDay),
            ...incoming.modelRows,
          ],
          sessionRows: [
            ...cached.sessionRows.filter((row) => row.day < sinceDay),
            ...incoming.sessionRows,
          ],
          tasks,
        };
  return {
    ...merged,
    sessionRows: merged.sessionRows.filter((row) => taskIds.has(row.sessionId)),
  };
}

function parseCacheFile(raw: string | null): Record<string, CachedPeer> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Partial<CacheFile>;
    if (parsed.version !== CACHE_VERSION || !parsed.peers || typeof parsed.peers !== 'object')
      return {};
    const peers: Record<string, CachedPeer> = {};
    for (const [deviceId, value] of Object.entries(parsed.peers)) {
      const peer = value as Partial<CachedPeer> | null;
      if (!peer || typeof peer.name !== 'string' || !isDayKey(peer.todayKey)) continue;
      if (!isUnixMs(peer.syncedAt)) continue;
      const rows = sanitizeUsageDeviceRows(peer.rows);
      if (!rows) continue;
      peers[deviceId] = {
        name: peer.name,
        platform: typeof peer.platform === 'string' ? peer.platform : null,
        syncedAt: peer.syncedAt,
        todayKey: peer.todayKey,
        ...(typeof peer.tasksToken === 'string' && peer.tasksToken.length > 0 && peer.tasksToken.length <= 128
          ? { tasksToken: peer.tasksToken }
          : {}),
        rows,
      };
    }
    return peers;
  } catch {
    return {};
  }
}

function errorStatus(code: string): UsageDeviceStatus {
  if (
    code === 'CHANNEL_NOT_ALLOWED' ||
    code === 'NO_HANDLER' ||
    code === 'UNSUPPORTED_CAPABILITY'
  ) {
    return 'unsupported';
  }
  if (code === 'DEVICE_OFFLINE' || code === 'PEER_OFFLINE' || code === 'TIMEOUT') return 'offline';
  if (
    code === 'REMOTE_DISABLED' ||
    code === 'CONTROL_TARGET_DISABLED' ||
    code === 'PERMISSION_DENIED' ||
    code === 'ACCESS_REVOKED'
  ) {
    return 'remote-disabled';
  }
  return 'error';
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /^\[([A-Z_]+)\]/.exec(message)?.[1] ?? 'REMOTE_UNAVAILABLE';
}

const LAST_VERSION_WITHOUT_BACKGROUND_READ = '0.1.93';

export function mayServeBackgroundRead(appVersion: string | null): boolean {
  if (appVersion === '0.0.0') return true;
  return compareAppUpdateVersions(appVersion, LAST_VERSION_WITHOUT_BACKGROUND_READ) === 'newer';
}

export function createPeerUsageSync(deps: PeerUsageSyncDeps): PeerUsageSync {
  let loadedUserId: string | null = null;
  let loadPromise: Promise<void> | null = null;
  let peers: Record<string, CachedPeer> = {};
  let directory: DeviceLinkDeviceView[] | null = null;
  const statuses = new Map<string, UsageDeviceStatus>();
  const unsupportedVersions = new Map<string, string | null>();
  let version = 0;
  let persistRevision = 0;
  let persistedRevision = 0;
  let epoch = 0;
  let inflight: Promise<void> | null = null;
  let lastSyncStartedAt = 0;
  let closed = false;
  let activeWrite: Promise<unknown> | null = null;

  const bumpRows = (): void => {
    version += 1;
  };
  const sameRows = (a: UsageDeviceRows | undefined, b: UsageDeviceRows): boolean =>
    a !== undefined && JSON.stringify(a) === JSON.stringify(b);

  const resetForUser = (userId: string | null): void => {
    epoch += 1;
    inflight = null;
    loadedUserId = userId;
    loadPromise = null;
    peers = {};
    directory = null;
    statuses.clear();
    unsupportedVersions.clear();
    lastSyncStartedAt = 0;
    persistRevision = 0;
    persistedRevision = 0;
    bumpRows();
  };

  const ensureLoaded = async (): Promise<string | null> => {
    const userId = deps.userId();
    if (userId !== loadedUserId) resetForUser(userId);
    if (!userId) return null;
    if (!loadPromise) {
      const loadEpoch = epoch;
      loadPromise = deps
        .readCache(userId)
        .catch(() => null)
        .then((raw) => {
          if (loadEpoch !== epoch || loadedUserId !== userId || deps.userId() !== userId) return;
          const cached = parseCacheFile(raw);
          peers = { ...cached, ...peers };
          if (Object.keys(cached).length > 0) bumpRows();
        });
    }
    await loadPromise;
    return deps.userId() === userId ? userId : null;
  };

  const persist = async (userId: string, isCurrent: () => boolean): Promise<void> => {
    if (closed || !isCurrent() || persistRevision === persistedRevision) return;
    const targetRevision = persistRevision;
    const file: CacheFile = { version: CACHE_VERSION, peers };
    const write = Promise.resolve().then(() => deps.writeCache(userId, JSON.stringify(file)));
    activeWrite = write;
    try {
      const written = await write;
      if (written && isCurrent()) persistedRevision = Math.max(persistedRevision, targetRevision);
    } catch (err) {
      log.debug('write peer usage cache failed:', err instanceof Error ? err.message : String(err));
    } finally {
      if (activeWrite === write) activeWrite = null;
    }
  };

  const syncPeer = async (
    device: DeviceLinkDeviceView,
    isCurrent: () => boolean,
  ): Promise<void> => {
    const setStatus = (status: UsageDeviceStatus): void => {
      if (isCurrent()) statuses.set(device.deviceId, status);
    };
    if (!device.online) {
      setStatus('offline');
      return;
    }
    if (!device.remoteControlEnabled || !device.controlEnabled) {
      setStatus('remote-disabled');
      return;
    }
    if (
      !mayServeBackgroundRead(device.appVersion) ||
      (unsupportedVersions.has(device.deviceId) &&
        unsupportedVersions.get(device.deviceId) === device.appVersion)
    ) {
      setStatus('unsupported');
      return;
    }
    const markFailed = (code: string): void => {
      const status = errorStatus(code);
      if (status === 'unsupported' && isCurrent()) {
        unsupportedVersions.set(device.deviceId, device.appVersion);
      }
      setStatus(status);
    };
    const cached = peers[device.deviceId] ?? null;
    const sinceDay = cached ? dayBefore(cached.todayKey) : null;
    setStatus('syncing');
    try {
      const response = await deps.invoke(device.deviceId, USAGE_DEVICE_ROWS_CHANNEL, [
        sinceDay
          ? { sinceDay, ...(cached?.tasksToken ? { tasksBase: cached.tasksToken } : {}) }
          : {},
      ]);
      if (!response.ok) {
        markFailed(errorCodeOf(response.error));
        return;
      }
      const decoded = await decodeUsageDeviceRowsResponse(response.result);
      if (!decoded || decoded.kind === 'oversize') {
        setStatus('error');
        return;
      }
      if (!isCurrent()) return;
      const effectiveSince = decoded.sinceDay === sinceDay ? sinceDay : null;
      const rows = mergeIncrementalRows(
        cached?.rows ?? null,
        effectiveSince,
        decoded.rows,
        effectiveSince ? decoded.tasksDelta : undefined,
      );
      const rowsChanged = !sameRows(cached?.rows, rows);
      const metadataChanged =
        !cached ||
        cached.name !== device.name ||
        cached.platform !== device.platform ||
        cached.todayKey !== decoded.todayKey ||
        (cached.tasksToken ?? undefined) !== (decoded.tasksToken ?? undefined);
      peers[device.deviceId] = {
        name: device.name,
        platform: device.platform,
        syncedAt: deps.now(),
        todayKey: decoded.todayKey,
        ...(decoded.tasksToken ? { tasksToken: decoded.tasksToken } : {}),
        rows,
      };
      if (rowsChanged) bumpRows();
      if (rowsChanged || metadataChanged) persistRevision += 1;
      setStatus('ok');
    } catch (error) {
      markFailed(errorCodeOf(error));
    }
  };

  const markPeersUnreadable = (): void => {
    const selfDeviceId = deps.selfDeviceId();
    const ids = new Set([
      ...(directory ?? [])
        .filter((device) => !device.isSelf && !isMobilePlatform(device.platform))
        .map((device) => device.deviceId),
      ...Object.keys(peers),
    ]);
    for (const deviceId of ids) {
      if (deviceId !== selfDeviceId) statuses.set(deviceId, 'error');
    }
  };

  const runSync = async (): Promise<void> => {
    if (closed) return;
    const userId = await ensureLoaded();
    if (closed || !userId) return;
    const runEpoch = epoch;
    const isCurrent = (): boolean =>
      !closed && runEpoch === epoch && loadedUserId === userId && deps.userId() === userId;
    let devices: DeviceLinkDeviceView[];
    try {
      devices = (await deps.listDevices()).devices;
    } catch (err) {
      log.debug(
        'list devices for usage sync failed:',
        err instanceof Error ? err.message : String(err),
      );
      if (isCurrent()) markPeersUnreadable();
      return;
    }
    if (!isCurrent()) return;
    directory = devices;
    const known = new Set(devices.map((device) => device.deviceId));
    for (const deviceId of Object.keys(peers)) {
      if (known.has(deviceId)) continue;
      delete peers[deviceId];
      bumpRows();
      persistRevision += 1;
    }
    const targets = devices.filter(
      (device) => !device.isSelf && !isMobilePlatform(device.platform),
    );
    for (const device of targets) {
      if (
        device.online &&
        device.remoteControlEnabled &&
        device.controlEnabled &&
        mayServeBackgroundRead(device.appVersion)
      ) {
        statuses.set(device.deviceId, 'syncing');
      }
    }
    for (let offset = 0; offset < targets.length; offset += PEER_FANOUT) {
      await Promise.all(
        targets.slice(offset, offset + PEER_FANOUT).map((device) => syncPeer(device, isCurrent)),
      );
    }
    if (!isCurrent()) return;
    await persist(userId, isCurrent);
  };

  const snapshot = async (): Promise<PeerUsageSnapshot> => {
    await ensureLoaded();
    const selfDeviceId = deps.selfDeviceId();
    if (deps.userId() !== loadedUserId) {
      resetForUser(deps.userId());
      return { version, selfDeviceId, devices: [], peerRows: new Map() };
    }
    const devices: UsageDeviceSummary[] = [];
    const listed = new Set<string>();
    for (const device of directory ?? []) {
      if (isMobilePlatform(device.platform)) continue;
      const isSelf = device.isSelf || device.deviceId === selfDeviceId;
      listed.add(device.deviceId);
      devices.push({
        deviceId: device.deviceId,
        name: device.name,
        platform: device.platform,
        isSelf,
        syncedAt: isSelf ? null : (peers[device.deviceId]?.syncedAt ?? null),
        status: isSelf
          ? 'ok'
          : (statuses.get(device.deviceId) ??
            (peers[device.deviceId] ? 'ok' : device.online ? 'syncing' : 'offline')),
      });
    }
    for (const [deviceId, peer] of Object.entries(peers)) {
      if (listed.has(deviceId) || deviceId === selfDeviceId) continue;
      devices.push({
        deviceId,
        name: peer.name,
        platform: peer.platform,
        isSelf: false,
        syncedAt: peer.syncedAt,
        status: statuses.get(deviceId) ?? 'offline',
      });
    }
    const peerRows = new Map<string, UsageDeviceRows>();
    for (const [deviceId, peer] of Object.entries(peers)) {
      if (deviceId !== selfDeviceId) peerRows.set(deviceId, peer.rows);
    }
    return { version, selfDeviceId, devices, peerRows };
  };

  return {
    snapshot,
    sync() {
      if (closed) return Promise.resolve();
      const userId = deps.userId();
      if (userId !== loadedUserId) resetForUser(userId);
      if (inflight) return inflight;
      if (deps.now() - lastSyncStartedAt < SYNC_MIN_INTERVAL_MS) return Promise.resolve();
      lastSyncStartedAt = deps.now();
      const run: Promise<void> = runSync()
        .catch((err) => {
          log.debug('peer usage sync failed:', err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (inflight === run) inflight = null;
        });
      inflight = run;
      return run;
    },
    async drain() {
      closed = true;
      epoch += 1;
      while (activeWrite) {
        const current = activeWrite;
        await current.catch(() => undefined);
      }
    },
    isSyncing: () => inflight !== null,
    version: () => version,
  };
}

export function withPeerUsageAccessGate(
  assertAllowed: () => void,
  deps: PeerUsageSyncDeps,
): PeerUsageSyncDeps {
  return {
    ...deps,
    listDevices: async () => {
      assertAllowed();
      return deps.listDevices();
    },
    invoke: async (deviceId, channel, args) => {
      assertAllowed();
      return deps.invoke(deviceId, channel, args);
    },
  };
}

let defaultSync: PeerUsageSync | null = null;

export function peerUsageCacheFilePath(userDataDir: string, userId: string): string {
  return path.join(userDataDir, 'cache', `usage-peer-rows.${encodeURIComponent(userId)}.json`);
}

export function configurePeerUsageSync(deps: PeerUsageSyncDeps): void {
  defaultSync = createPeerUsageSync(deps);
}

export function getPeerUsageSync(): PeerUsageSync | null {
  return defaultSync;
}

export async function readPeerUsageCacheFile(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export async function writePeerUsageCacheFile(file: string, contents: string): Promise<boolean> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, contents, 'utf8');
  await fs.rename(tmp, file);
  return true;
}

export function __resetPeerUsageSyncForTesting(): void {
  defaultSync = null;
}
