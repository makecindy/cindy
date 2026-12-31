import { cachedProjectAliases } from '@cindy/maker-shared/project-alias-sync';
import {
  coerceCachedSession,
  MAX_CACHED_DEVICES,
  MAX_CACHED_SESSIONS_PER_DEVICE,
  MAX_CACHED_TEXT_CHARS,
  MAX_SESSION_LIST_BYTES,
  SESSION_LIST_SHRINK_STEPS,
  sessionListActivityTime,
  truncateCachedText,
} from '../../shared/mirrorCacheSessionList.js';

import path from 'node:path';
import { historyCacheReceiptFollows } from '@cindy/maker-shared/message-window';
import fsp from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';

import { ownerScopedUserDataPath } from '../appSessionState';
import { decodeRemoteHistory, encodeRemoteHistory } from '../../shared/remoteHistoryCache';
import { withCrossProcessLock } from './crossProcessLock';
import {
  bumpClearedCounter,
  cacheLockPath,
  clearPendingMark,
  hasPendingClears,
  markClearPending,
  controlDir,
  numericCounter,
  readClearCounter,
  CLEARED_ACCOUNT,
  CLEARED_ANY,
  type ClearCounter,
} from './mirrorCacheBarrier';
import { shortDeviceRef } from '@cindy/device-link';
import { createLogger } from '../logger';

const log = createLogger('device-link:mirror-cache');

export const MAX_CACHED_MESSAGES = 50;
export const MAX_MESSAGE_FILE_BYTES = 512 * 1024;
export const MAX_MESSAGE_FILES = 200;
export const MAX_MESSAGE_DIR_BYTES = 64 * 1024 * 1024;
export {
  coerceCachedSession,
  MAX_CACHED_DEVICES,
  MAX_CACHED_SESSIONS_PER_DEVICE,
  MAX_CACHED_TEXT_CHARS,
  MAX_SESSION_LIST_BYTES,
};

const MESSAGES_DIR = 'messages';
const SESSION_LIST_FILE = 'session-list.json';

export interface CachedDeviceSessions {
  deviceId: string;
  deviceName: string;
  projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
  sessions: Record<string, unknown>[];
}

interface StoredMessages {
  version: 1;
  updatedAt: number;
  messages: Record<string, unknown>[];
  historyView?: string;
}

interface StoredSessionList {
  version: 1;
  updatedAt: number;
  devices: CachedDeviceSessions[];
}

export function messageFileName(deviceId: string, sessionId: string): string {
  const device = deviceId.trim();
  const session = sessionId.trim();
  return `${safeSegment(device)}-${shortHash(device)}-${safeSegment(session)}-${shortHash(session)}.json`;
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24) || 'x';
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function digestOf(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function normalizeMessages(input: readonly unknown[]): Record<string, unknown>[] {
  const byKey = new Map<string, Record<string, unknown>>();
  for (const item of input) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id : '';
    const clientId = typeof item.clientId === 'string' ? item.clientId : '';
    if (!id && !clientId) continue;
    byKey.set(id || clientId, { ...item, content: stripInlineMedia(item.content, 0) });
  }
  return [...byKey.values()]
    .sort((a, b) => messageOrderKey(a) - messageOrderKey(b))
    .slice(-MAX_CACHED_MESSAGES);
}

const HEAVY_BLOB_KEYS = new Set(['base64']);
const BASE64_SOURCE_DATA_KEYS = new Set(['data']);
const MAX_CONTENT_DEPTH = 12;

export function stripInlineMedia(value: unknown, depth: number): unknown {
  if (depth > MAX_CONTENT_DEPTH) return undefined;
  if (typeof value === 'string') return stripInlineMediaString(value, depth);
  if (Array.isArray(value)) return value.map((item) => stripInlineMedia(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const declaresBase64 = (value as Record<string, unknown>).type === 'base64';
    for (const [key, raw] of Object.entries(value)) {
      if (HEAVY_BLOB_KEYS.has(key)) continue;
      if (declaresBase64 && BASE64_SOURCE_DATA_KEYS.has(key)) continue;
      out[key] = stripInlineMedia(raw, depth + 1);
    }
    return out;
  }
  return value;
}

function stripInlineMediaString(value: string, depth: number): string {
  if (value.startsWith('data:') && value.includes(';base64,')) return '';
  if (value.includes('base64')) {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(stripInlineMedia(JSON.parse(value), depth + 1)) ?? '';
      } catch {
        return value;
      }
    }
  }
  return value;
}

function messageOrderKey(message: Record<string, unknown>): number {
  const createdAt = message.createdAt;
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) return createdAt;
  if (typeof createdAt === 'string') {
    const parsed = Date.parse(createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function normalizeDeviceSessions(
  input: readonly unknown[],
  perDeviceLimit = MAX_CACHED_SESSIONS_PER_DEVICE,
): CachedDeviceSessions[] {
  const devices: CachedDeviceSessions[] = [];
  for (const item of input) {
    if (!isRecord(item)) continue;
    const deviceId = typeof item.deviceId === 'string' ? item.deviceId.trim() : '';
    if (!deviceId) continue;
    const rawSessions = Array.isArray(item.sessions) ? item.sessions : [];
    const byId = new Map<string, Record<string, unknown>>();
    for (const raw of rawSessions) {
      const session = coerceCachedSession(raw);
      if (session) byId.set(session.id as string, session);
    }
    const sessions = [...byId.values()]
      .sort((a, b) => sessionListActivityTime(b) - sessionListActivityTime(a))
      .slice(0, perDeviceLimit);
    if (sessions.length === 0) continue;
    const deviceName =
      typeof item.deviceName === 'string' && item.deviceName.trim()
        ? truncateCachedText(item.deviceName.trim())
        : deviceId;
    devices.push({ deviceId, deviceName, sessions, projectAliases: cachedProjectAliases(item.projectAliases) });
  }
  return devices
    .sort((a, b) => sessionListActivityTime(b.sessions[0]) - sessionListActivityTime(a.sessions[0]))
    .slice(0, MAX_CACHED_DEVICES);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export class MirrorCachePurgeError extends Error {
  constructor(
    readonly root: string,
    readonly remaining: string[],
    readonly cause: unknown,
    readonly barriers: string[] = [],
    readonly tombstones: string[] = [],
  ) {
    super(`device-link mirror cache purge incomplete: ${remaining.length} file(s) remain`);
    this.name = 'MirrorCachePurgeError';
  }
}

async function purgeContents(root: string): Promise<string[]> {
  const remaining: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') remaining.push(dir);
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        await fsp.rmdir(full).catch(() => undefined);
        continue;
      }
      try {
        await fsp.rm(full, { force: true });
      } catch {
        remaining.push(full);
      }
    }
  };
  await walk(root);
  return remaining;
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

export interface MirrorCache {
  readMessages(deviceId: string, sessionId: string): Promise<Record<string, unknown>[]>;
  writeMessages(
    deviceId: string,
    sessionId: string,
    messages: readonly unknown[],
    expectedInvalidation?: number,
    expectedOwnerRoot?: string,
    expectedAccountCounter?: number,
    historyView?: string,
    mergeListMessage?: boolean,
  ): Promise<{ invalidation: number }>;
  readMessagesWithInvalidation(
    deviceId: string,
    sessionId: string,
  ): Promise<{
    messages: Record<string, unknown>[];
    historyView?: string;
    invalidation: number;
    ownerRoot: string;
    accountCounter: number;
  }>;
  readSessionList(): Promise<CachedDeviceSessions[]>;
  readSessionListWithInvalidation(): Promise<{
    devices: CachedDeviceSessions[];
    ownerRoot: string;
    accountCounter: number;
  }>;
  writeSessionList(
    devices: readonly unknown[],
    expectedOwnerRoot?: string,
    expectedAccountCounter?: number,
  ): Promise<void>;
  clearDevice(deviceId: string): Promise<void>;
  clearAll(): Promise<void>;
}

export function createMirrorCache(resolveRoot: () => string): MirrorCache {
  const messagesDir = (): string => path.join(resolveRoot(), MESSAGES_DIR);
  const sessionListPath = (): string => path.join(resolveRoot(), SESSION_LIST_FILE);
  const lastWritten = new Map<string, string>();

  function unchanged(file: string, content: string): boolean {
    return lastWritten.get(file) === digestOf(content);
  }

  function rememberWritten(file: string, content: string): void {
    lastWritten.set(file, digestOf(content));
  }

  let generation = 0;

  let purgeAllEpoch = 0;

  let purgeAllInFlight = 0;

  const writeChains = new Map<string, Promise<unknown>>();

  const clearingDevices = new Map<string, number>();

  function isClearingDevice(deviceId: string): boolean {
    return (clearingDevices.get(deviceId.trim()) ?? 0) > 0;
  }

  type WriteGuard =
    { kind: 'write'; epoch: number; deviceId?: string } | { kind: 'purge'; allEpoch: number };

  type SessionListWriteResult =
    | {
        outcome: 'written' | 'removed' | 'skipped' | 'stale' | 'failed' | 'invalidated';
        stuck?: undefined;
      }
    | { outcome: 'purge-failed'; stuck: string };

  function isStale(guard: WriteGuard): boolean {
    if (guard.kind === 'purge') {
      return guard.allEpoch !== purgeAllEpoch || purgeAllInFlight > 0;
    }
    if (guard.epoch !== generation || purgeAllInFlight > 0) return true;
    return guard.deviceId === undefined
      ? clearingDevices.size > 0
      : isClearingDevice(guard.deviceId);
  }

  async function invalidateSessionList(file: string): Promise<SessionListWriteResult> {
    lastWritten.delete(file);
    try {
      await fsp.rm(file, { recursive: true, force: true });
    } catch {
      if (await pathMaybeExists(file)) return { outcome: 'purge-failed', stuck: file };
    }
    return { outcome: 'invalidated' };
  }

  async function writeSessionListLocked(
    devices: readonly unknown[],
    guard: WriteGuard,
    fileOverride?: string,
    preNormalizedFirstStep?: readonly CachedDeviceSessions[],
  ): Promise<SessionListWriteResult> {
    const file = fileOverride ?? sessionListPath();
    if (isStale(guard)) return { outcome: 'stale' };
    for (let stepIdx = 0; stepIdx < SESSION_LIST_SHRINK_STEPS.length; stepIdx += 1) {
      const perDeviceLimit = SESSION_LIST_SHRINK_STEPS[stepIdx];
      const normalized =
        stepIdx === 0 && preNormalizedFirstStep !== undefined
          ? preNormalizedFirstStep
          : normalizeDeviceSessions(devices, perDeviceLimit);
      if (normalized.length === 0) {
        lastWritten.delete(file);
        try {
          await fsp.rm(file, { force: true });
          return { outcome: 'removed' };
        } catch {
          return { outcome: 'purge-failed', stuck: file };
        }
      }
      const body = JSON.stringify(normalized);
      const serialized = `{"version":1,"updatedAt":${Date.now()},"devices":${body}}`;
      if (Buffer.byteLength(serialized, 'utf8') > MAX_SESSION_LIST_BYTES) continue;
      if (unchanged(file, body)) return { outcome: 'skipped' };
      await ensureDir(path.dirname(file));
      if (isStale(guard)) return { outcome: 'stale' };
      const written = await writeFileAtomic(file, serialized);
      if (!written.ok) {
        lastWritten.delete(file);
        try {
          await fsp.rm(file, { recursive: true, force: true });
        } catch {
          if (await pathMaybeExists(file)) return { outcome: 'purge-failed', stuck: file };
        }
        return written.leftoverTmp
          ? { outcome: 'purge-failed', stuck: written.leftoverTmp }
          : { outcome: 'invalidated' };
      }
      if (isStale(guard)) {
        lastWritten.delete(file);
        try {
          await fsp.rm(file, { force: true });
        } catch {
          return { outcome: 'purge-failed', stuck: file };
        }
        return { outcome: 'stale' };
      }
      rememberWritten(file, body);
      return { outcome: 'written' };
    }
    const smallestBody = JSON.stringify(
      normalizeDeviceSessions(
        devices,
        SESSION_LIST_SHRINK_STEPS[SESSION_LIST_SHRINK_STEPS.length - 1],
      ),
    );
    if (unchanged(file, smallestBody)) return { outcome: 'skipped' };
    lastWritten.delete(file);
    try {
      await fsp.rm(file, { recursive: true, force: true });
    } catch {
      if (await pathMaybeExists(file)) return { outcome: 'purge-failed', stuck: file };
    }
    return { outcome: 'invalidated' };
  }

  function serializeWrite<T>(file: string, task: () => Promise<T>): Promise<T> {
    const prev = writeChains.get(file) ?? Promise.resolve();
    const next = prev.then(task, task);
    writeChains.set(file, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (writeChains.get(file) === next) writeChains.delete(file);
      });
    return next;
  }

  function sessionClearKey(deviceId: string, sessionId: string): string {
    return messageFileName(deviceId, sessionId).replace(/\.json$/, '');
  }

  function deviceClearKey(id: string): string {
    const trimmed = id.trim();
    return `${safeSegment(trimmed)}-${shortHash(trimmed)}`;
  }

  async function bumpClearCounters(root: string, id: string): Promise<void> {
    for (const key of [deviceClearKey(id), CLEARED_ANY]) await bumpClearedCounter(root, key);
  }

  function readCounters(root: string, keys: readonly string[]): Promise<ClearCounter[]> {
    return Promise.all(keys.map((key) => readClearCounter(root, key)));
  }

  function countersHeld(before: readonly ClearCounter[], after: readonly ClearCounter[]): boolean {
    return before.every((value, i) => typeof value === 'number' && value === after[i]);
  }

  function counterChanged(before: unknown, after: ClearCounter): boolean {
    return typeof before === 'number' && before >= 0 && typeof after === 'number' && after !== before;
  }

  async function clearedSince(root: string, key: string, before: ClearCounter): Promise<boolean> {
    if (typeof before !== 'number') return true;
    const now = await readClearCounter(root, key);
    if (typeof now !== 'number') return true;
    return now !== before;
  }

  const rootChains = new Map<string, Promise<unknown>>();

  function withRootMutex<T>(root: string, task: () => Promise<T>): Promise<T> {
    const prev = rootChains.get(root) ?? Promise.resolve();
    const next = prev.then(task, task);
    rootChains.set(
      root,
      next.catch(() => undefined),
    );
    return next;
  }

  async function withCacheFileLock<T>(
    root: string,
    task: (held: boolean) => Promise<T>,
  ): Promise<T> {
    await ensureDir(controlDir(root)).catch(() => undefined);
    return withCrossProcessLock(cacheLockPath(root), { label: 'mirror-cache' }, (status) =>
      task(status.held),
    );
  }

  async function withCacheLock<T>(root: string, task: (held: boolean) => Promise<T>): Promise<T> {
    return withRootMutex(root, () => withCacheFileLock(root, task));
  }

  async function clearDeviceLocked(id: string): Promise<void> {
    const rootAtStart = resolveRoot();
    return withCacheLock(rootAtStart, async (lockHeld) => {
      if (!lockHeld) {
        log.warn(`mirror cache: clearing ${shortDeviceRef(id)} without cross-process lock`);
      }
      const epochAll = purgeAllEpoch;
      const dir = path.join(rootAtStart, MESSAGES_DIR);
      const prefix = `${safeSegment(id)}-${shortHash(id)}-`;

      const stuck: string[] = [];

      let barrierPersisted = true;
      const stuckBarriers: string[] = [];
      try {
        await markClearPending(rootAtStart, deviceClearKey(id));
      } catch (err) {
        log.error(`mirror cache: failed to mark clear pending for ${shortDeviceRef(id)}`, err);
        throw new MirrorCachePurgeError(
          rootAtStart,
          [rootAtStart],
          err,
          [deviceClearKey(id), CLEARED_ANY],
          [deviceClearKey(id)],
        );
      }
      try {
        await bumpClearCounters(rootAtStart, id);
      } catch (err) {
        barrierPersisted = false;
        log.error(`mirror cache: failed to persist clear intent for ${shortDeviceRef(id)}`, err);
        stuck.push(rootAtStart);
        stuckBarriers.push(deviceClearKey(id), CLEARED_ANY);
      }

      const sweepMessages = async (): Promise<string[]> => {
        const left: string[] = [];
        const listed = await listMessageFileNames(dir);
        if (listed.unreadable) {
          left.push(dir);
          return left;
        }
        await Promise.all(
          listed.names
            .filter((name) => name.startsWith(prefix))
            .map(async (name) => {
              const file = path.join(dir, name);
              lastWritten.delete(file);
              try {
                await fsp.rm(file, { force: true });
              } catch {
                left.push(file);
              }
            }),
        );
        return left;
      };

      stuck.push(...(await sweepMessages()));

      const listFile = path.join(rootAtStart, SESSION_LIST_FILE);
      const outcome = await serializeWrite(listFile, async () => {
        if (!lockHeld) return invalidateSessionList(listFile);
        const guard = { kind: 'purge', allEpoch: epochAll } as const;
        if (isStale(guard)) return { outcome: 'stale' } as SessionListWriteResult;
        const parsed = await readJson(listFile);
        const devices = isRecord(parsed) && Array.isArray(parsed.devices) ? parsed.devices : [];
        const others = normalizeDeviceSessions(devices).filter((device) => device.deviceId !== id);
        return writeSessionListLocked(others, guard, listFile);
      });
      const rootTmp = await listRootTmpFiles(rootAtStart);
      if (rootTmp.unreadable) stuck.push(rootAtStart);
      for (const file of rootTmp.files) {
        try {
          await fsp.rm(file, { force: true });
        } catch {
          stuck.push(file);
        }
      }

      stuck.push(...(await sweepMessages()));

      try {
        await bumpClearCounters(rootAtStart, id);
      } catch (err) {
        log.error(`mirror cache: failed to persist clear barrier for ${shortDeviceRef(id)}`, err);
        if (barrierPersisted) {
          stuck.push(rootAtStart);
          stuckBarriers.push(deviceClearKey(id), CLEARED_ANY);
        }
      }
      generation += 1;

      if (outcome.outcome === 'failed') stuck.push(listFile);
      else if (outcome.outcome === 'purge-failed') stuck.push(outcome.stuck);

      const remaining = [...new Set(stuck)];
      if (remaining.length > 0) {
        throw new MirrorCachePurgeError(
          rootAtStart,
          remaining,
          null,
          [...new Set(stuckBarriers)],
          [deviceClearKey(id)],
        );
      }
      await clearPendingMark(rootAtStart, deviceClearKey(id)).catch((err: unknown) => {
        log.warn(`mirror cache: failed to drop pending clear mark for ${shortDeviceRef(id)}`, err);
      });
    });
  }

  return {
    async readMessagesWithInvalidation(deviceId, sessionId) {
      const root = resolveRoot();
      const ownerRoot = root;
      const key = sessionClearKey(deviceId, sessionId);
      if (await hasPendingClears(root)) {
        return { messages: [], invalidation: -1, ownerRoot, accountCounter: -1 };
      }
      const keys = [key, deviceClearKey(deviceId), CLEARED_ACCOUNT];
      const before = await readCounters(root, keys);
      const messages = await this.readMessages(deviceId, sessionId);
      const parsed = await readJson(path.join(root, MESSAGES_DIR, messageFileName(deviceId, sessionId)));
      const historyView = isRecord(parsed) && decodeRemoteHistory(parsed.historyView) ? parsed.historyView as string : undefined;
      const after = await readCounters(root, keys);
      if (await hasPendingClears(root)) {
        return { messages: [], invalidation: -1, ownerRoot, accountCounter: -1 };
      }
      if (!countersHeld(before, after)) {
        return {
          messages: [],
          invalidation: numericCounter(after[0]),
          ownerRoot,
          accountCounter: numericCounter(after[2]),
        };
      }
      return {
        messages,
        ...(historyView !== undefined ? { historyView } : {}),
        invalidation: numericCounter(after[0]),
        ownerRoot,
        accountCounter: numericCounter(after[2]),
      };
    },

    async readMessages(deviceId, sessionId) {
      if (!deviceId.trim() || !sessionId.trim()) return [];
      const parsed = await readJson(path.join(messagesDir(), messageFileName(deviceId, sessionId)));
      const messages = isRecord(parsed) && Array.isArray(parsed.messages) ? parsed.messages : [];
      return normalizeMessages(messages);
    },

    async writeMessages(
      deviceId,
      sessionId,
      messages,
      expectedInvalidation,
      expectedOwnerRoot,
      expectedAccountCounter,
      historyView,
      mergeListMessage,
    ) {
      if (!deviceId.trim() || !sessionId.trim()) return { invalidation: -1 };
      const rootAtStart = resolveRoot();
      const sessionKey = sessionClearKey(deviceId, sessionId);
      const epoch = generation;
      const allEpochAtStart = purgeAllEpoch;
      return withRootMutex(rootAtStart, async () => {
        const clearCounterAtStart = await readClearCounter(rootAtStart, deviceClearKey(deviceId));
        const accountCounterAtStart = await readClearCounter(rootAtStart, CLEARED_ACCOUNT);
        return withCacheFileLock(rootAtStart, async (held) => {
          const dir = path.join(rootAtStart, MESSAGES_DIR);
          const file = path.join(dir, messageFileName(deviceId, sessionId));
          let normalized = normalizeMessages(messages);
          let retainedListReceipts = false;
          const history = decodeRemoteHistory(historyView);
          let sanitizedHistory = history ? JSON.stringify(stripInlineMedia(JSON.parse(encodeRemoteHistory(history)), 0)) : undefined;
          if (historyView !== undefined && (!sanitizedHistory || !decodeRemoteHistory(sanitizedHistory))) {
            return { invalidation: numericCounter(await readClearCounter(rootAtStart, sessionKey)) };
          }
          if (mergeListMessage && (normalized.length !== 1 || historyView !== undefined)) {
            return { invalidation: numericCounter(await readClearCounter(rootAtStart, sessionKey)) };
          }
          if (normalized.length === 0 && sanitizedHistory === undefined) {
            const currentInvalidation = await readClearCounter(rootAtStart, sessionKey);
            const staleEmptyWrite =
              isStale({ kind: 'purge', allEpoch: allEpochAtStart })
              || isClearingDevice(deviceId)
              || (expectedOwnerRoot !== undefined
                && (typeof expectedOwnerRoot !== 'string' || expectedOwnerRoot !== rootAtStart))
              || (expectedAccountCounter !== undefined
                && counterChanged(expectedAccountCounter, await readClearCounter(rootAtStart, CLEARED_ACCOUNT)))
              || counterChanged(expectedInvalidation, currentInvalidation);
            if (staleEmptyWrite) {
              return { invalidation: numericCounter(currentInvalidation) };
            }
            try {
              await markClearPending(rootAtStart, sessionKey);
            } catch (err) {
              throw new MirrorCachePurgeError(rootAtStart, [file], err, [sessionKey], [sessionKey]);
            }
            try {
              await bumpClearedCounter(rootAtStart, sessionKey);
            } catch (err) {
              throw new MirrorCachePurgeError(rootAtStart, [file], err, [sessionKey], [sessionKey]);
            }
            const invalidation = numericCounter(await readClearCounter(rootAtStart, sessionKey));
            await serializeWrite(file, async () => {
              lastWritten.delete(file);
              const tmpStuck = await removeTmpSiblings(dir, path.basename(file));
              try {
                await fsp.rm(file, { recursive: true, force: true });
                if (tmpStuck.length > 0) {
                  throw new MirrorCachePurgeError(
                    rootAtStart,
                    tmpStuck,
                    null,
                    [sessionKey],
                    [sessionKey],
                  );
                }
              } catch (err) {
                if (err instanceof MirrorCachePurgeError) throw err;
                throw new MirrorCachePurgeError(
                  rootAtStart,
                  [file, ...tmpStuck],
                  err,
                  [sessionKey],
                  [sessionKey],
                );
              }
              await clearPendingMark(rootAtStart, sessionKey).catch((markErr: unknown) => {
                log.warn(
                  'mirror cache: failed to drop pending clear mark after empty write',
                  markErr,
                );
              });
            });
            return { invalidation };
          }
          const writeGuard: WriteGuard = { kind: 'write', epoch, deviceId };
          const canCommitNonEmpty = async (): Promise<boolean> => {
            if (!held || isStale(writeGuard)) return false;
            const now = await readClearCounter(rootAtStart, sessionKey);
            if (typeof now !== 'number' || now !== expectedInvalidation) return false;
            if (await clearedSince(rootAtStart, deviceClearKey(deviceId), clearCounterAtStart)) {
              return false;
            }
            if (await clearedSince(rootAtStart, CLEARED_ACCOUNT, accountCounterAtStart)) return false;
            if (typeof expectedOwnerRoot !== 'string' || expectedOwnerRoot !== rootAtStart) {
              return false;
            }
            if (
              typeof expectedAccountCounter !== 'number'
              || await clearedSince(rootAtStart, CLEARED_ACCOUNT, expectedAccountCounter)
            ) {
              return false;
            }
            return true;
          };
          if (mergeListMessage) {
            if (!(await canCommitNonEmpty())) return { invalidation: -1 };
            const previous = await readJson(file);
            const message = normalized[0];
            const rows = isRecord(previous) && Array.isArray(previous.messages) ? normalizeMessages(previous.messages) : [];
            normalized = normalizeMessages([...rows.filter(row => row.id !== message.id
              && (!message.clientId || row.clientId !== message.clientId)), message]);
            if (isRecord(previous) && decodeRemoteHistory(previous.historyView)) sanitizedHistory = previous.historyView as string;
          } else if (history) {
            if (!(await canCommitNonEmpty())) return { invalidation: -1 };
            const previous = await readJson(file);
            const rows = isRecord(previous) && Array.isArray(previous.messages) ? normalizeMessages(previous.messages) : [];
            const arrivals = rows.filter(row => historyCacheReceiptFollows(row.cacheReceipt, history.readReceipt));
            retainedListReceipts = arrivals.length > 0;
            normalized = normalizeMessages([...normalized, ...arrivals]);
          }
          const body = sanitizedHistory === undefined ? JSON.stringify(normalized) : JSON.stringify([normalized, sanitizedHistory]);
          const payload: StoredMessages = {
            version: 1,
            updatedAt: Date.now(),
            messages: normalized,
            ...(sanitizedHistory !== undefined ? { historyView: sanitizedHistory } : {}),
          };
          const serialized = JSON.stringify(payload);
          if (Buffer.byteLength(serialized, 'utf8') > MAX_MESSAGE_FILE_BYTES) {
            if (mergeListMessage || retainedListReceipts) return { invalidation: numericCounter(await readClearCounter(rootAtStart, sessionKey)) };
            await serializeWrite(file, async () => {
              if (!(await canCommitNonEmpty())) return;
              if (isStale(writeGuard)) return;
              if (unchanged(file, body)) return;
              lastWritten.delete(file);
              try {
                await fsp.rm(file, { recursive: true, force: true });
              } catch {
                if (await pathMaybeExists(file)) {
                  throw new MirrorCachePurgeError(rootAtStart, [file], null);
                }
              }
            });
            return {
              invalidation: numericCounter(await readClearCounter(rootAtStart, sessionKey)),
            };
          }
          await serializeWrite(file, async () => {
            if (!(await canCommitNonEmpty())) return;
            if (unchanged(file, body)) return;
            await ensureDir(dir);
            if (isStale(writeGuard)) return;
            const written = await writeFileAtomic(file, serialized);
            if (!written.ok) {
              lastWritten.delete(file);
              const stuck: string[] = [];
              try {
                await fsp.rm(file, { recursive: true, force: true });
              } catch {
                if (await pathMaybeExists(file)) stuck.push(file);
              }
              if (written.leftoverTmp) stuck.push(written.leftoverTmp);
              if (stuck.length > 0) throw new MirrorCachePurgeError(rootAtStart, stuck, null);
              return;
            }
            if (isStale(writeGuard)) {
              lastWritten.delete(file);
              try {
                await fsp.rm(file, { recursive: true, force: true });
              } catch (err) {
                throw new MirrorCachePurgeError(rootAtStart, [file], err);
              }
              return;
            }
            rememberWritten(file, body);
            await evictMessagesIfNeeded(dir, lastWritten);
          });
          return { invalidation: numericCounter(await readClearCounter(rootAtStart, sessionKey)) };
        });
      });
    },

    async readSessionList() {
      const { devices } = await this.readSessionListWithInvalidation();
      return devices;
    },

    async readSessionListWithInvalidation() {
      const root = resolveRoot();
      const ownerRoot = root;
      if (await hasPendingClears(root)) {
        return { devices: [], ownerRoot, accountCounter: -1 };
      }
      const keys = [CLEARED_ANY, CLEARED_ACCOUNT];
      const before = await readCounters(root, keys);
      const parsed = await readJson(sessionListPath());
      const after = await readCounters(root, keys);
      if (await hasPendingClears(root)) {
        return { devices: [], ownerRoot, accountCounter: numericCounter(after[1]) };
      }
      if (!countersHeld(before, after)) {
        return { devices: [], ownerRoot, accountCounter: numericCounter(after[1]) };
      }
      const devices = isRecord(parsed) && Array.isArray(parsed.devices) ? parsed.devices : [];
      return {
        devices: normalizeDeviceSessions(devices),
        ownerRoot,
        accountCounter: numericCounter(after[1]),
      };
    },

    async writeSessionList(devices, expectedOwnerRoot, expectedAccountCounter) {
      const epoch = generation;
      const rootAtStart = resolveRoot();
      const firstNormalized = normalizeDeviceSessions(devices, SESSION_LIST_SHRINK_STEPS[0]);
      const hasContent = firstNormalized.length > 0;
      return withRootMutex(rootAtStart, async () => {
        const clearCounterAtStart = await readClearCounter(rootAtStart, CLEARED_ANY);
        const accountCounterAtStart = await readClearCounter(rootAtStart, CLEARED_ACCOUNT);
        if (
          (hasContent || expectedOwnerRoot !== undefined)
          && (typeof expectedOwnerRoot !== 'string' || expectedOwnerRoot !== rootAtStart)
        ) {
          return;
        }
        if (
          hasContent
            ? typeof expectedAccountCounter !== 'number'
              || await clearedSince(rootAtStart, CLEARED_ACCOUNT, expectedAccountCounter)
            : expectedAccountCounter !== undefined
              && counterChanged(expectedAccountCounter, await readClearCounter(rootAtStart, CLEARED_ACCOUNT))
        ) {
          return;
        }
        return withCacheFileLock(rootAtStart, async (held) => {
          const listFile = path.join(rootAtStart, SESSION_LIST_FILE);
          const outcome = await serializeWrite(listFile, async () => {
            if (!hasContent) {
              const accountNow = await readClearCounter(rootAtStart, CLEARED_ACCOUNT);
              return counterChanged(accountCounterAtStart, accountNow)
                || counterChanged(expectedAccountCounter, accountNow)
                ? { outcome: 'stale' as const }
                : writeSessionListLocked(devices, { kind: 'write', epoch }, listFile, firstNormalized);
            }
            const lockFresh =
              held
              && !(await clearedSince(rootAtStart, CLEARED_ANY, clearCounterAtStart))
              && !(await clearedSince(rootAtStart, CLEARED_ACCOUNT, accountCounterAtStart))
              && (expectedAccountCounter === undefined
                || !(await clearedSince(rootAtStart, CLEARED_ACCOUNT, expectedAccountCounter)));
            return lockFresh
              ? writeSessionListLocked(devices, { kind: 'write', epoch }, listFile, firstNormalized)
              : invalidateSessionList(listFile);
          });
          if (outcome.outcome === 'purge-failed') {
            throw new MirrorCachePurgeError(rootAtStart, [outcome.stuck], null);
          }
        });
      });
    },

    async clearDevice(deviceId) {
      const id = deviceId.trim();
      if (!id) return;
      generation += 1;
      clearingDevices.set(id, (clearingDevices.get(id) ?? 0) + 1);
      try {
        return await clearDeviceLocked(id);
      } finally {
        const left = (clearingDevices.get(id) ?? 1) - 1;
        if (left > 0) clearingDevices.set(id, left);
        else clearingDevices.delete(id);
      }
    },

    async clearAll() {
      generation += 1;
      purgeAllEpoch += 1;
      purgeAllInFlight += 1;
      lastWritten.clear();
      const root = resolveRoot();
      return withCacheLock(root, async (lockHeld) => {
        if (!lockHeld) log.warn('mirror cache: clearAll without cross-process lock');
        try {
          await markClearPending(root, CLEARED_ACCOUNT);
          await bumpClearedCounter(root, CLEARED_ACCOUNT);
        } catch (err) {
          purgeAllInFlight -= 1;
          throw new MirrorCachePurgeError(root, [root], err, [CLEARED_ACCOUNT], [CLEARED_ACCOUNT]);
        }
        let failure: MirrorCachePurgeError | null = null;
        try {
          await fsp.rm(root, { recursive: true, force: true });
        } catch (err) {
          const remaining = await purgeContents(root);
          if (remaining.length === 0)
            log.debug(`mirror cache purged but root dir remains: ${root}`, err);
          else
            failure = new MirrorCachePurgeError(
              root,
              remaining,
              err,
              [CLEARED_ACCOUNT],
              [CLEARED_ACCOUNT],
            );
        } finally {
          purgeAllInFlight -= 1;
          generation += 1;
        }
        try {
          await bumpClearedCounter(root, CLEARED_ACCOUNT);
        } catch (err) {
          failure ??= new MirrorCachePurgeError(
            root,
            [root],
            err,
            [CLEARED_ACCOUNT],
            [CLEARED_ACCOUNT],
          );
        }
        if (failure) throw failure;
        await clearPendingMark(root, CLEARED_ACCOUNT).catch((err: unknown) => {
          log.warn('mirror cache: failed to drop pending clear mark after clearAll', err);
        });
      });
    },
  };
}

async function evictMessagesIfNeeded(dir: string, lastWritten: Map<string, string>): Promise<void> {
  await sweepStaleTmpFiles(dir);
  const names = await listFiles(dir);
  if (names.length === 0) return;
  const stats: Array<{ name: string; size: number; mtimeMs: number }> = [];
  for (const name of names) {
    try {
      const stat = await fsp.stat(path.join(dir, name));
      stats.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
    }
  }
  let totalBytes = stats.reduce((sum, entry) => sum + entry.size, 0);
  if (stats.length <= MAX_MESSAGE_FILES && totalBytes <= MAX_MESSAGE_DIR_BYTES) return;
  stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let count = stats.length;
  for (const entry of stats) {
    if (count <= MAX_MESSAGE_FILES && totalBytes <= MAX_MESSAGE_DIR_BYTES) break;
    const file = path.join(dir, entry.name);
    lastWritten.delete(file);
    await fsp.rm(file, { force: true }).catch(() => undefined);
    count -= 1;
    totalBytes -= entry.size;
  }
}

async function listRootTmpFiles(root: string): Promise<{ files: string[]; unreadable: boolean }> {
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    return {
      files: entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.tmp'))
        .map((entry) => path.join(root, entry.name)),
      unreadable: false,
    };
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { files: [], unreadable: false };
    return { files: [], unreadable: true };
  }
}

async function removeTmpSiblings(dir: string, baseName: string): Promise<string[]> {
  const stuck: string[] = [];
  let names: string[];
  try {
    names = (await fsp.readdir(dir, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isFile() && entry.name.startsWith(`${baseName}.`) && entry.name.endsWith('.tmp'),
      )
      .map((entry) => entry.name);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') stuck.push(dir);
    return stuck;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      await fsp.rm(file, { force: true });
    } catch {
      stuck.push(file);
    }
  }
  return stuck;
}

async function pathMaybeExists(file: string): Promise<boolean> {
  try {
    await fsp.stat(file);
    return true;
  } catch (err) {
    const code = errnoCode(err);
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

const STALE_TMP_MS = 60_000;

async function sweepStaleTmpFiles(dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = (await fsp.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.tmp'))
      .map((entry) => entry.name);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    const file = path.join(dir, name);
    try {
      const stat = await fsp.stat(file);
      if (now - stat.mtimeMs < STALE_TMP_MS) continue;
      await fsp.rm(file, { force: true });
    } catch {
    }
  }
}

async function listMessageFileNames(
  dir: string,
): Promise<{ names: string[]; unreadable: boolean }> {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return {
      names: entries
        .filter(
          (entry) =>
            entry.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.tmp')),
        )
        .map((entry) => entry.name),
      unreadable: false,
    };
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { names: [], unreadable: false };
    return { names: [], unreadable: true };
  }
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true }).catch(() => undefined);
}

async function writeFileAtomic(
  file: string,
  content: string,
): Promise<{ ok: boolean; leftoverTmp?: string }> {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, content, 'utf8');
    await fsp.rename(tmp, file);
    return { ok: true };
  } catch (err) {
    log.debug(`mirror cache write failed: ${file}`, err);
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    const leftover = await pathMaybeExists(tmp);
    return leftover ? { ok: false, leftoverTmp: tmp } : { ok: false };
  }
}

let instance: MirrorCache | null = null;

export function getMirrorCache(): MirrorCache {
  instance ??= createMirrorCache(() => ownerScopedUserDataPath('device-link-mirror-cache'));
  return instance;
}

export const __testing = {
  messagesDirName: MESSAGES_DIR,
  sessionListFileName: SESSION_LIST_FILE,
  safeSegment,
  shortHash,
  purgeContents,
  sweepStaleTmpFiles,
  listRootTmpFiles,
  staleTmpMs: STALE_TMP_MS,
};
