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
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { withCrossProcessLock } from './crossProcessLock';
import {
  bumpClearedCounter,
  cacheLockPath,
  clearPendingMark,
  hasPendingClears,
  listPendingClearScopes,
  markClearPending,
  controlDir,
  numericCounter,
  readClearCounter,
  CLEARED_ACCOUNT,
  CLEARED_ANY,
  type ClearCounter,
} from './mirrorCacheBarrier';
import { isScopedPeer, shortDeviceRef } from '@cindy/device-link';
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
const SWITCH_INDEX_DIR = 'switch-index';
const SESSION_LIST_FILE = 'session-list.json';
export const MAX_SWITCH_INDEX_DEVICES = 16;
export const MAX_SWITCH_INDEX_SESSIONS_PER_DEVICE = 1500;
export const MAX_SWITCH_INDEX_FILE_BYTES = 256 * 1024;
const MAX_SWITCH_INDEX_ID_CHARS = 128;
const MAX_SWITCH_INDEX_FIELD_CHARS = 64;
const MAX_SWITCH_INDEX_REMOTE_LEAD_CHARS = 8 * 1024;

export interface CachedDeviceSessions {
  deviceId: string;
  deviceName: string;
  projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
  sessions: Record<string, unknown>[];
}

export interface CachedRemoteSessionSwitchEntry {
  id: string;
  source: string | null;
  orcaRole: string | null;
  orcaLeadSessionId: string | null;
  agentKind?: string;
  activityAt: number;
  focusedAt?: number;
}

export interface CachedDeviceSwitchIndex {
  deviceId: string;
  entries: CachedRemoteSessionSwitchEntry[];
}

export interface RemoteSessionSwitchWriteContext {
  ownerRoot: string;
  accountCounter: number;
  deviceCounter: number;
  purgeAllEpoch: number;
  deviceGeneration: number;
  requestSeq: number;
  focusAt: number;
}

export interface UpsertRemoteSessionSwitchResult {
  written: boolean;
  persistedIds: string[];
  changedIds: string[];
}

export interface RemoveRemoteSessionSwitchResult {
  written: boolean;
  removedIds: string[];
}

export interface WriteSessionListResult {
  status: 'written' | 'cleared' | 'skipped';
  persistedSessionIdsByDevice?: Record<string, string[]>;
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

interface StoredDeviceSwitchIndex {
  version: 1;
  deviceId: string;
  updatedAt: number;
  entries: CachedRemoteSessionSwitchEntry[];
}

export function switchIndexFileName(deviceId: string): string {
  const device = deviceId.trim();
  return `${safeSegment(device)}-${shortHash(device)}.json`;
}

export function coerceSwitchIndexEntry(input: unknown): CachedRemoteSessionSwitchEntry | null {
  if (!isRecord(input)) return null;
  if (typeof input.id !== 'string' || !input.id || input.id.length > MAX_SWITCH_INDEX_ID_CHARS) {
    return null;
  }
  if (input.status !== undefined && input.status !== 'active' && input.status !== 'archived') {
    return null;
  }
  const source =
    typeof input.source === 'string' && input.source.length <= MAX_SWITCH_INDEX_FIELD_CHARS
      ? input.source
      : null;
  const orcaRole =
    typeof input.orcaRole === 'string' && input.orcaRole.length <= MAX_SWITCH_INDEX_FIELD_CHARS
      ? input.orcaRole
      : null;
  let orcaLeadSessionId: string | null = null;
  if (
    typeof input.orcaLeadSessionId === 'string' &&
    input.orcaLeadSessionId.length > 0 &&
    input.orcaLeadSessionId.length <= MAX_SWITCH_INDEX_ID_CHARS
  ) {
    orcaLeadSessionId = input.orcaLeadSessionId;
  } else if (
    (typeof input.orcaRemoteLead === 'string' &&
      input.orcaRemoteLead.length <= MAX_SWITCH_INDEX_REMOTE_LEAD_CHARS) ||
    isRecord(input.orcaRemoteLead)
  ) {
    const parsedLead = parseOrcaRemoteLead(input.orcaRemoteLead)?.leadSessionId;
    if (typeof parsedLead === 'string' && parsedLead.length > 0 && parsedLead.length <= MAX_SWITCH_INDEX_ID_CHARS) {
      orcaLeadSessionId = parsedLead;
    }
  }
  const agentKind =
    typeof input.agentKind === 'string' &&
    input.agentKind.length > 0 &&
    input.agentKind.length <= MAX_SWITCH_INDEX_FIELD_CHARS
      ? input.agentKind
      : undefined;
  const activityAt =
    typeof input.activityAt === 'number' && Number.isFinite(input.activityAt) && input.activityAt >= 0
      ? input.activityAt
      : sessionListActivityTime(input);
  const focusedAt =
    typeof input.focusedAt === 'number' && Number.isFinite(input.focusedAt) && input.focusedAt > 0
      ? input.focusedAt
      : undefined;
  return {
    id: input.id,
    source,
    orcaRole,
    orcaLeadSessionId,
    ...(agentKind !== undefined ? { agentKind } : {}),
    activityAt,
    ...(focusedAt !== undefined ? { focusedAt } : {}),
  };
}

function sameSwitchIndexMetadata(
  left: CachedRemoteSessionSwitchEntry,
  right: CachedRemoteSessionSwitchEntry,
): boolean {
  return (
    left.id === right.id &&
    left.source === right.source &&
    left.orcaRole === right.orcaRole &&
    left.orcaLeadSessionId === right.orcaLeadSessionId &&
    left.agentKind === right.agentKind &&
    left.focusedAt === right.focusedAt
  );
}

function sameSwitchIndexEntry(
  left: CachedRemoteSessionSwitchEntry,
  right: CachedRemoteSessionSwitchEntry,
): boolean {
  return sameSwitchIndexMetadata(left, right) && left.activityAt === right.activityAt;
}

function normalizeStoredSwitchEntries(input: readonly unknown[]): CachedRemoteSessionSwitchEntry[] {
  const byId = new Map<string, CachedRemoteSessionSwitchEntry>();
  for (const item of input) {
    const entry = coerceSwitchIndexEntry(item);
    if (!entry) continue;
    const prev = byId.get(entry.id);
    if (!prev || entry.activityAt >= prev.activityAt) {
      byId.set(entry.id, entry);
    }
  }
  return [...byId.values()].slice(0, MAX_SWITCH_INDEX_SESSIONS_PER_DEVICE);
}

function mergeSwitchIndexEntries(
  existing: readonly CachedRemoteSessionSwitchEntry[],
  incoming: readonly CachedRemoteSessionSwitchEntry[],
  priority: 'focus' | 'detail' | 'list',
  focusTimestamp?: number,
  requestSeq?: number,
  recordedSeqById?: ReadonlyMap<string, number>,
  removedSeqById?: ReadonlyMap<string, number>,
): {
  entries: CachedRemoteSessionSwitchEntry[];
  changed: boolean;
  persistedIds: string[];
  metadataChangedIds: Set<string>;
  updatedSeqIds: Set<string>;
} {
  if (incoming.length === 0) {
    return {
      entries: [...existing],
      changed: false,
      persistedIds: [],
      metadataChangedIds: new Set(),
      updatedSeqIds: new Set(),
    };
  }
  const existingIndexById = new Map<string, number>();
  for (let i = 0; i < existing.length; i += 1) {
    existingIndexById.set(existing[i].id, i);
  }
  const dedupedIncoming = new Map<string, CachedRemoteSessionSwitchEntry>();
  for (const entry of incoming) {
    const prevIncoming = dedupedIncoming.get(entry.id);
    if (!prevIncoming || entry.activityAt >= prevIncoming.activityAt) {
      dedupedIncoming.set(entry.id, entry);
    }
  }
  const incomingById = new Map<string, CachedRemoteSessionSwitchEntry>();
  const metadataChangedIds = new Set<string>();
  const updatedSeqIds = new Set<string>();
  for (const entry of dedupedIncoming.values()) {
    const removedSeq = removedSeqById?.get(entry.id);
    if (removedSeq !== undefined && requestSeq !== undefined && requestSeq < removedSeq) {
      continue;
    }
    const existingIdx = existingIndexById.get(entry.id);
    const prevStored = existingIdx !== undefined ? existing[existingIdx] : undefined;
    const prevRecordedSeq = recordedSeqById?.get(entry.id);
    const isOlderActivity = prevStored !== undefined && entry.activityAt < prevStored.activityAt;
    const isSupersededSameActivity =
      prevStored !== undefined &&
      entry.activityAt === prevStored.activityAt &&
      requestSeq !== undefined &&
      prevRecordedSeq !== undefined &&
      requestSeq < prevRecordedSeq;

    let nextEntry: CachedRemoteSessionSwitchEntry;
    if (prevStored && (isOlderActivity || isSupersededSameActivity)) {
      const hydratedLead =
        isSupersededSameActivity &&
        prevStored.orcaRole === 'worker' &&
        prevStored.orcaLeadSessionId === null &&
        entry.orcaRole === 'worker' &&
        entry.orcaLeadSessionId !== null
          ? entry.orcaLeadSessionId
          : prevStored.orcaLeadSessionId;
      const nextFocusedAt =
        priority === 'focus' && focusTimestamp !== undefined
          ? Math.max(prevStored.focusedAt ?? 0, focusTimestamp)
          : prevStored.focusedAt;
      nextEntry = {
        ...prevStored,
        orcaLeadSessionId: hydratedLead,
        ...(nextFocusedAt !== undefined ? { focusedAt: nextFocusedAt } : {}),
      };
    } else {
      const preservedLead =
        priority !== 'list' &&
        entry.orcaRole === 'worker' &&
        entry.orcaLeadSessionId === null &&
        prevStored?.orcaRole === 'worker' &&
        prevStored.orcaLeadSessionId !== null
          ? prevStored.orcaLeadSessionId
          : entry.orcaLeadSessionId;
      const candidateFocusedAt =
        priority === 'focus' ? (focusTimestamp ?? entry.focusedAt) : entry.focusedAt;
      const resolvedFocusedAt =
        candidateFocusedAt !== undefined || prevStored?.focusedAt !== undefined
          ? Math.max(candidateFocusedAt ?? 0, prevStored?.focusedAt ?? 0)
          : undefined;
      nextEntry = {
        ...entry,
        orcaLeadSessionId: preservedLead,
        ...(resolvedFocusedAt !== undefined ? { focusedAt: resolvedFocusedAt } : {}),
      };
      updatedSeqIds.add(entry.id);
    }

    incomingById.set(entry.id, nextEntry);
    if (!prevStored || !sameSwitchIndexMetadata(prevStored, nextEntry)) {
      metadataChangedIds.add(entry.id);
    }
  }
  if (incomingById.size === 0) {
    return {
      entries: [...existing],
      changed: false,
      persistedIds: [],
      metadataChangedIds,
      updatedSeqIds,
    };
  }
  let allSameAndInPlace = true;
  for (const next of incomingById.values()) {
    const idx = existingIndexById.get(next.id);
    if (idx === undefined) {
      allSameAndInPlace = false;
      break;
    }
    const prev = existing[idx];
    if (!sameSwitchIndexEntry(prev, next)) {
      allSameAndInPlace = false;
      break;
    }
    if (
      priority !== 'list' &&
      existing.length >= MAX_SWITCH_INDEX_SESSIONS_PER_DEVICE &&
      idx >= 64
    ) {
      allSameAndInPlace = false;
      break;
    }
  }
  if (allSameAndInPlace) {
    return {
      entries: [...existing],
      changed: false,
      persistedIds: [...incomingById.keys()],
      metadataChangedIds,
      updatedSeqIds,
    };
  }
  const merged: CachedRemoteSessionSwitchEntry[] = [];
  const seen = new Set<string>();
  for (const next of incomingById.values()) {
    merged.push(next);
    seen.add(next.id);
  }
  for (const prev of existing) {
    if (seen.has(prev.id)) continue;
    merged.push(prev);
    seen.add(prev.id);
  }
  return {
    entries: merged.slice(0, MAX_SWITCH_INDEX_SESSIONS_PER_DEVICE),
    changed: true,
    persistedIds: [...incomingById.keys()],
    metadataChangedIds,
    updatedSeqIds,
  };
}

function fitSwitchIndexPayload(
  deviceId: string,
  entries: readonly CachedRemoteSessionSwitchEntry[],
): { entries: CachedRemoteSessionSwitchEntry[]; serialized: string } {
  let trimmed = entries.slice(0, MAX_SWITCH_INDEX_SESSIONS_PER_DEVICE);
  const encode = (list: CachedRemoteSessionSwitchEntry[]): string =>
    JSON.stringify({
      version: 1,
      deviceId,
      updatedAt: Date.now(),
      entries: list,
    } satisfies StoredDeviceSwitchIndex);
  let serialized = encode(trimmed);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_SWITCH_INDEX_FILE_BYTES) {
    return { entries: trimmed, serialized };
  }
  let lo = 0;
  let hi = trimmed.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = encode(trimmed.slice(0, mid));
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_SWITCH_INDEX_FILE_BYTES) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  trimmed = trimmed.slice(0, lo);
  serialized = encode(trimmed);
  return { entries: trimmed, serialized };
}

function sessionIdsByDevice(devices: readonly CachedDeviceSessions[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const device of devices) {
    const ids = device.sessions
      .map((session) => session.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length > 0) out[device.deviceId] = ids;
  }
  return out;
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
  ): Promise<WriteSessionListResult>;
  readRemoteSessionSwitchIndex(): Promise<CachedDeviceSwitchIndex[]>;
  captureRemoteSessionSwitchWriteContext(
    deviceId: string,
  ): Promise<RemoteSessionSwitchWriteContext | null>;
  upsertRemoteSessionSwitchEntries(
    deviceId: string,
    sessions: readonly unknown[],
    context: RemoteSessionSwitchWriteContext,
    priority?: 'focus' | 'detail' | 'list',
  ): Promise<UpsertRemoteSessionSwitchResult>;
  hydrateRemoteWorkerLeadSessionId(
    deviceId: string,
    workerSessionId: string,
    leadSessionId: string,
    context: RemoteSessionSwitchWriteContext,
  ): Promise<boolean>;
  removeRemoteSessionSwitchEntries(
    deviceId: string,
    sessionIds: readonly string[],
    context: RemoteSessionSwitchWriteContext,
  ): Promise<RemoveRemoteSessionSwitchResult>;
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

  let switchRequestSeq = 0;

  let lastFocusTimestamp = 0;

  function nextFocusTimestamp(): number {
    const next = Math.max(Date.now(), lastFocusTimestamp + 1);
    lastFocusTimestamp = next;
    return next;
  }

  let purgeAllEpoch = 0;

  let purgeAllInFlight = 0;

  const deviceGenerations = new Map<string, number>();

  const switchRecordedSeq = new Map<string, number>();

  const switchRemovedSeq = new Map<string, number>();

  function switchSeqKey(deviceId: string, sessionId: string): string {
    return `${deviceId}\0${sessionId}`;
  }

  function clearDeviceSwitchSeq(deviceId: string): void {
    const prefix = `${deviceId}\0`;
    for (const key of switchRecordedSeq.keys()) {
      if (key.startsWith(prefix)) switchRecordedSeq.delete(key);
    }
    for (const key of switchRemovedSeq.keys()) {
      if (key.startsWith(prefix)) switchRemovedSeq.delete(key);
    }
  }

  const writeChains = new Map<string, Promise<unknown>>();

  const clearingDevices = new Map<string, number>();

  function isClearingDevice(deviceId: string): boolean {
    return (clearingDevices.get(deviceId.trim()) ?? 0) > 0;
  }

  type WriteGuard =
    | { kind: 'write'; epoch: number; deviceId?: string }
    | { kind: 'purge'; allEpoch: number }
    | { kind: 'switch-index'; purgeAllEpoch: number; deviceGeneration: number; deviceId: string };

  type SessionListWriteResult =
    | {
        outcome: 'written' | 'removed' | 'skipped' | 'stale' | 'failed' | 'invalidated';
        devices?: CachedDeviceSessions[];
        stuck?: undefined;
      }
    | { outcome: 'purge-failed'; stuck: string };

  function isStale(guard: WriteGuard): boolean {
    if (guard.kind === 'purge') {
      return guard.allEpoch !== purgeAllEpoch || purgeAllInFlight > 0;
    }
    if (guard.kind === 'switch-index') {
      return (
        guard.purgeAllEpoch !== purgeAllEpoch ||
        purgeAllInFlight > 0 ||
        guard.deviceGeneration !== (deviceGenerations.get(guard.deviceId) ?? 0) ||
        isClearingDevice(guard.deviceId)
      );
    }
    if (guard.epoch !== generation || purgeAllInFlight > 0) return true;
    return guard.deviceId === undefined
      ? clearingDevices.size > 0
      : isClearingDevice(guard.deviceId);
  }

  async function hasPendingClearsForDevice(root: string, deviceId: string): Promise<boolean> {
    try {
      const scopes = await listPendingClearScopes(root);
      const targetKey = deviceClearKey(deviceId);
      return scopes.some((scope) => scope === CLEARED_ACCOUNT || scope === targetKey);
    } catch {
      return true;
    }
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
  ): Promise<SessionListWriteResult> {
    const file = fileOverride ?? sessionListPath();
    if (isStale(guard)) return { outcome: 'stale' };
    for (const perDeviceLimit of SESSION_LIST_SHRINK_STEPS) {
      const normalized = normalizeDeviceSessions(devices, perDeviceLimit);
      if (normalized.length === 0) {
        lastWritten.delete(file);
        try {
          await fsp.rm(file, { force: true });
          return { outcome: 'removed' };
        } catch {
          return { outcome: 'purge-failed', stuck: file };
        }
      }
      const payload: StoredSessionList = { version: 1, updatedAt: Date.now(), devices: normalized };
      const serialized = JSON.stringify(payload);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_SESSION_LIST_BYTES) continue;
      const body = JSON.stringify(normalized);
      if (unchanged(file, body)) return { outcome: 'skipped', devices: normalized };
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
      return { outcome: 'written', devices: normalized };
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

      const switchDir = path.join(rootAtStart, SWITCH_INDEX_DIR);
      const switchFile = switchIndexFileName(id);
      const switchPath = path.join(switchDir, switchFile);
      const sweepSwitchIndex = async (): Promise<string[]> =>
        serializeWrite(switchPath, async () => {
          const left: string[] = [];
          lastWritten.delete(switchPath);
          try {
            await fsp.rm(switchPath, { force: true });
          } catch {
            if (await pathMaybeExists(switchPath)) left.push(switchPath);
          }
          left.push(...(await removeTmpSiblings(switchDir, switchFile)));
          return left;
        });

      stuck.push(...(await sweepMessages()));
      stuck.push(...(await sweepSwitchIndex()));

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
      stuck.push(...(await sweepSwitchIndex()));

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
      const hasContent = normalizeDeviceSessions(devices).length > 0;
      return withRootMutex(rootAtStart, async (): Promise<WriteSessionListResult> => {
        const clearCounterAtStart = await readClearCounter(rootAtStart, CLEARED_ANY);
        const accountCounterAtStart = await readClearCounter(rootAtStart, CLEARED_ACCOUNT);
        if (hasContent && (typeof expectedOwnerRoot !== 'string' || expectedOwnerRoot !== rootAtStart)) {
          return { status: 'skipped' };
        }
        if (
          hasContent
          && (typeof expectedAccountCounter !== 'number'
            || await clearedSince(rootAtStart, CLEARED_ACCOUNT, expectedAccountCounter))
        ) {
          return { status: 'skipped' };
        }
        if (hasContent && await hasPendingClears(rootAtStart)) {
          return { status: 'skipped' };
        }
        return withCacheFileLock(rootAtStart, async (held): Promise<WriteSessionListResult> => {
          const listFile = path.join(rootAtStart, SESSION_LIST_FILE);
          const outcome = await serializeWrite(listFile, async () =>
            !hasContent ||
            (held &&
              !(await hasPendingClears(rootAtStart)) &&
              !(await clearedSince(rootAtStart, CLEARED_ANY, clearCounterAtStart)) &&
              !(await clearedSince(rootAtStart, CLEARED_ACCOUNT, accountCounterAtStart)))
              ? writeSessionListLocked(devices, { kind: 'write', epoch }, listFile)
              :
                invalidateSessionList(listFile),
          );
          if (outcome.outcome === 'purge-failed') {
            throw new MirrorCachePurgeError(rootAtStart, [outcome.stuck], null);
          }
          if (outcome.outcome === 'written' || (outcome.outcome === 'skipped' && outcome.devices)) {
            return {
              status: 'written',
              persistedSessionIdsByDevice: sessionIdsByDevice(outcome.devices ?? []),
            };
          }
          if (outcome.outcome === 'removed' || outcome.outcome === 'invalidated') {
            return { status: 'cleared', persistedSessionIdsByDevice: {} };
          }
          return { status: 'skipped' };
        });
      });
    },

    async readRemoteSessionSwitchIndex() {
      const root = resolveRoot();
      if (await hasPendingClears(root)) return [];
      const keys = [CLEARED_ANY, CLEARED_ACCOUNT];
      const before = await readCounters(root, keys);
      const dir = path.join(root, SWITCH_INDEX_DIR);
      const names = (await listFiles(dir)).slice(0, MAX_SWITCH_INDEX_DEVICES);
      const devices: CachedDeviceSwitchIndex[] = [];
      for (const name of names) {
        const parsed = await readJson(path.join(dir, name));
        if (!isRecord(parsed) || typeof parsed.deviceId !== 'string') continue;
        const deviceId = parsed.deviceId.trim();
        if (!deviceId || isScopedPeer(deviceId) || !Array.isArray(parsed.entries)) continue;
        const entries = normalizeStoredSwitchEntries(parsed.entries);
        if (entries.length > 0) devices.push({ deviceId, entries });
      }
      const after = await readCounters(root, keys);
      if (await hasPendingClears(root) || !countersHeld(before, after)) return [];
      return devices;
    },

    async captureRemoteSessionSwitchWriteContext(deviceId) {
      const id = deviceId.trim();
      if (!id || isScopedPeer(id)) return null;
      const root = resolveRoot();
      if (purgeAllInFlight > 0 || isClearingDevice(id)) return null;
      const capturedPurgeAllEpoch = purgeAllEpoch;
      const capturedDeviceGeneration = deviceGenerations.get(id) ?? 0;
      if (await hasPendingClearsForDevice(root, id)) return null;
      const [deviceCounter, accountCounter] = await readCounters(root, [
        deviceClearKey(id),
        CLEARED_ACCOUNT,
      ]);
      if (typeof deviceCounter !== 'number' || typeof accountCounter !== 'number') {
        return null;
      }
      if (
        purgeAllInFlight > 0 ||
        isClearingDevice(id) ||
        capturedPurgeAllEpoch !== purgeAllEpoch ||
        capturedDeviceGeneration !== (deviceGenerations.get(id) ?? 0) ||
        (await hasPendingClearsForDevice(root, id))
      ) {
        return null;
      }
      return {
        ownerRoot: root,
        accountCounter,
        deviceCounter,
        purgeAllEpoch: capturedPurgeAllEpoch,
        deviceGeneration: capturedDeviceGeneration,
        requestSeq: ++switchRequestSeq,
        focusAt: nextFocusTimestamp(),
      };
    },

    async upsertRemoteSessionSwitchEntries(deviceId, sessions, context, priority = 'list') {
      const skipped: UpsertRemoteSessionSwitchResult = {
        written: false,
        persistedIds: [],
        changedIds: [],
      };
      const id = deviceId.trim();
      if (!id || isScopedPeer(id)) return skipped;
      const incoming: CachedRemoteSessionSwitchEntry[] = [];
      for (const raw of sessions) {
        if (!isRecord(raw) || (raw.status !== 'active' && raw.status !== 'archived')) continue;
        const entry = coerceSwitchIndexEntry(raw);
        if (entry) incoming.push(entry);
      }
      if (incoming.length === 0) return skipped;
      const rootAtStart = resolveRoot();
      if (context.ownerRoot !== rootAtStart) return skipped;
      const writeGuard: WriteGuard = {
        kind: 'switch-index',
        purgeAllEpoch: context.purgeAllEpoch,
        deviceGeneration: context.deviceGeneration,
        deviceId: id,
      };
      return withRootMutex(rootAtStart, async () => {
        if (
          isStale(writeGuard) ||
          (await hasPendingClearsForDevice(rootAtStart, id)) ||
          (await clearedSince(rootAtStart, CLEARED_ACCOUNT, context.accountCounter)) ||
          (await clearedSince(rootAtStart, deviceClearKey(id), context.deviceCounter))
        ) {
          return skipped;
        }
        return withCacheFileLock(rootAtStart, async (held) => {
          const dir = path.join(rootAtStart, SWITCH_INDEX_DIR);
          const fileName = switchIndexFileName(id);
          const file = path.join(dir, fileName);
          const canCommit = async (): Promise<boolean> => {
            if (!held || isStale(writeGuard)) return false;
            if (resolveRoot() !== rootAtStart) return false;
            if (await hasPendingClearsForDevice(rootAtStart, id)) return false;
            if (await clearedSince(rootAtStart, CLEARED_ACCOUNT, context.accountCounter)) return false;
            if (await clearedSince(rootAtStart, deviceClearKey(id), context.deviceCounter)) return false;
            return true;
          };
          return serializeWrite(file, async () => {
            if (!(await canCommit())) return skipped;
            const parsed = await readJson(file);
            const existing =
              isRecord(parsed) && parsed.deviceId === id && Array.isArray(parsed.entries)
                ? normalizeStoredSwitchEntries(parsed.entries)
                : [];
            const recordedSeqById = new Map<string, number>();
            const removedSeqById = new Map<string, number>();
            for (const item of incoming) {
              const key = switchSeqKey(id, item.id);
              const rec = switchRecordedSeq.get(key);
              if (rec !== undefined) recordedSeqById.set(item.id, rec);
              const rem = switchRemovedSeq.get(key);
              if (rem !== undefined) removedSeqById.set(item.id, rem);
            }
            const {
              entries: merged,
              changed,
              persistedIds,
              metadataChangedIds,
              updatedSeqIds,
            } = mergeSwitchIndexEntries(
              existing,
              incoming,
              priority,
              priority === 'focus' ? context.focusAt : undefined,
              context.requestSeq,
              recordedSeqById,
              removedSeqById,
            );
            if (persistedIds.length === 0) return skipped;
            const fitted = fitSwitchIndexPayload(id, merged);
            const fittedIds = new Set(fitted.entries.map((entry) => entry.id));
            const confirmedPersistedIds = persistedIds.filter((entryId) => fittedIds.has(entryId));
            const confirmedChangedIds = [...metadataChangedIds].filter((entryId) =>
              fittedIds.has(entryId),
            );
            const commitRecordedSeq = (): void => {
              for (const entryId of updatedSeqIds) {
                if (!fittedIds.has(entryId)) continue;
                const key = switchSeqKey(id, entryId);
                switchRecordedSeq.set(
                  key,
                  Math.max(switchRecordedSeq.get(key) ?? 0, context.requestSeq),
                );
              }
            };
            const body = JSON.stringify({ deviceId: id, entries: fitted.entries });
            if (!changed && existing.length > 0 && fitted.entries.length === existing.length) {
              rememberWritten(file, body);
              commitRecordedSeq();
              return {
                written: true,
                persistedIds: confirmedPersistedIds,
                changedIds: confirmedChangedIds,
              };
            }
            if (unchanged(file, body)) {
              commitRecordedSeq();
              return {
                written: true,
                persistedIds: confirmedPersistedIds,
                changedIds: confirmedChangedIds,
              };
            }
            await ensureDir(dir);
            if (!(await canCommit())) return skipped;
            const written = await writeFileAtomic(file, fitted.serialized);
            if (!written.ok) {
              lastWritten.delete(file);
              return skipped;
            }
            if (isStale(writeGuard)) {
              lastWritten.delete(file);
              await fsp.rm(file, { force: true }).catch(() => undefined);
              return skipped;
            }
            rememberWritten(file, body);
            commitRecordedSeq();
            await evictSwitchIndexIfNeeded(dir, fileName, lastWritten);
            return {
              written: true,
              persistedIds: confirmedPersistedIds,
              changedIds: confirmedChangedIds,
            };
          });
        });
      });
    },

    async hydrateRemoteWorkerLeadSessionId(deviceId, workerSessionId, leadSessionId, context) {
      const id = deviceId.trim();
      const workerId = workerSessionId.trim();
      const leadId = leadSessionId.trim();
      if (
        !id ||
        isScopedPeer(id) ||
        !workerId ||
        workerId.length > MAX_SWITCH_INDEX_ID_CHARS ||
        !leadId ||
        leadId.length > MAX_SWITCH_INDEX_ID_CHARS
      ) {
        return false;
      }
      const rootAtStart = resolveRoot();
      if (context.ownerRoot !== rootAtStart) return false;
      const writeGuard: WriteGuard = {
        kind: 'switch-index',
        purgeAllEpoch: context.purgeAllEpoch,
        deviceGeneration: context.deviceGeneration,
        deviceId: id,
      };
      return withRootMutex(rootAtStart, async () => {
        if (
          isStale(writeGuard) ||
          (await hasPendingClearsForDevice(rootAtStart, id)) ||
          (await clearedSince(rootAtStart, CLEARED_ACCOUNT, context.accountCounter)) ||
          (await clearedSince(rootAtStart, deviceClearKey(id), context.deviceCounter))
        ) {
          return false;
        }
        return withCacheFileLock(rootAtStart, async (held) => {
          const dir = path.join(rootAtStart, SWITCH_INDEX_DIR);
          const fileName = switchIndexFileName(id);
          const file = path.join(dir, fileName);
          const canCommit = async (): Promise<boolean> => {
            if (!held || isStale(writeGuard)) return false;
            if (resolveRoot() !== rootAtStart) return false;
            if (await hasPendingClearsForDevice(rootAtStart, id)) return false;
            if (await clearedSince(rootAtStart, CLEARED_ACCOUNT, context.accountCounter)) return false;
            if (await clearedSince(rootAtStart, deviceClearKey(id), context.deviceCounter)) return false;
            return true;
          };
          return serializeWrite(file, async () => {
            if (!(await canCommit())) return false;
            const key = switchSeqKey(id, workerId);
            const removedSeq = switchRemovedSeq.get(key);
            if (removedSeq !== undefined && context.requestSeq < removedSeq) return false;
            const parsed = await readJson(file);
            if (!isRecord(parsed) || parsed.deviceId !== id || !Array.isArray(parsed.entries)) {
              return false;
            }
            const existing = normalizeStoredSwitchEntries(parsed.entries);
            const idx = existing.findIndex((entry) => entry.id === workerId);
            if (idx === -1) return false;
            const current = existing[idx];
            if (current.orcaRole !== 'worker') return false;
            const prevRecordedSeq = switchRecordedSeq.get(key);
            if (
              current.orcaLeadSessionId !== null &&
              prevRecordedSeq !== undefined &&
              context.requestSeq < prevRecordedSeq
            ) {
              return false;
            }
            if (current.orcaLeadSessionId === leadId) {
              switchRecordedSeq.set(key, Math.max(prevRecordedSeq ?? 0, context.requestSeq));
              return true;
            }
            const updated = [...existing];
            updated[idx] = { ...current, orcaLeadSessionId: leadId };
            const fitted = fitSwitchIndexPayload(id, updated);
            const body = JSON.stringify({ deviceId: id, entries: fitted.entries });
            await ensureDir(dir);
            if (!(await canCommit())) return false;
            const written = await writeFileAtomic(file, fitted.serialized);
            if (!written.ok) {
              lastWritten.delete(file);
              return false;
            }
            if (isStale(writeGuard)) {
              lastWritten.delete(file);
              await fsp.rm(file, { force: true }).catch(() => undefined);
              return false;
            }
            rememberWritten(file, body);
            switchRecordedSeq.set(key, Math.max(prevRecordedSeq ?? 0, context.requestSeq));
            return true;
          });
        });
      });
    },

    async removeRemoteSessionSwitchEntries(deviceId, sessionIds, context) {
      const skipped: RemoveRemoteSessionSwitchResult = { written: false, removedIds: [] };
      const id = deviceId.trim();
      if (!id || isScopedPeer(id)) return skipped;
      const toRemove = new Set(
        sessionIds.filter((value): value is string => typeof value === 'string' && value.length > 0),
      );
      if (toRemove.size === 0) return skipped;
      const rootAtStart = resolveRoot();
      if (context.ownerRoot !== rootAtStart) return skipped;
      const writeGuard: WriteGuard = {
        kind: 'switch-index',
        purgeAllEpoch: context.purgeAllEpoch,
        deviceGeneration: context.deviceGeneration,
        deviceId: id,
      };
      return withRootMutex(rootAtStart, async () => {
        if (
          isStale(writeGuard) ||
          (await hasPendingClearsForDevice(rootAtStart, id)) ||
          (await clearedSince(rootAtStart, CLEARED_ACCOUNT, context.accountCounter)) ||
          (await clearedSince(rootAtStart, deviceClearKey(id), context.deviceCounter))
        ) {
          return skipped;
        }
        return withCacheFileLock(rootAtStart, async (held) => {
          const dir = path.join(rootAtStart, SWITCH_INDEX_DIR);
          const fileName = switchIndexFileName(id);
          const file = path.join(dir, fileName);
          const canCommit = async (): Promise<boolean> => {
            if (!held || isStale(writeGuard)) return false;
            if (resolveRoot() !== rootAtStart) return false;
            if (await hasPendingClearsForDevice(rootAtStart, id)) return false;
            if (await clearedSince(rootAtStart, CLEARED_ACCOUNT, context.accountCounter)) return false;
            if (await clearedSince(rootAtStart, deviceClearKey(id), context.deviceCounter)) return false;
            return true;
          };
          return serializeWrite(file, async () => {
            if (!(await canCommit())) return skipped;
            const allowedIds: string[] = [];
            for (const targetId of toRemove) {
              const prevRecorded = switchRecordedSeq.get(switchSeqKey(id, targetId));
              if (prevRecorded !== undefined && context.requestSeq < prevRecorded) continue;
              allowedIds.push(targetId);
            }
            if (allowedIds.length === 0) return skipped;
            const allowedSet = new Set(allowedIds);
            const recordRemoved = (): void => {
              for (const targetId of allowedIds) {
                const key = switchSeqKey(id, targetId);
                switchRecordedSeq.delete(key);
                switchRemovedSeq.set(
                  key,
                  Math.max(switchRemovedSeq.get(key) ?? 0, context.requestSeq),
                );
              }
            };
            const parsed = await readJson(file);
            if (!isRecord(parsed) || parsed.deviceId !== id || !Array.isArray(parsed.entries)) {
              recordRemoved();
              return { written: true, removedIds: allowedIds };
            }
            const existing = normalizeStoredSwitchEntries(parsed.entries);
            const remaining = existing.filter((entry) => !allowedSet.has(entry.id));
            if (remaining.length === existing.length) {
              recordRemoved();
              return { written: true, removedIds: allowedIds };
            }
            if (remaining.length === 0) {
              lastWritten.delete(file);
              await fsp.rm(file, { force: true }).catch(() => undefined);
              recordRemoved();
              return { written: true, removedIds: allowedIds };
            }
            const fitted = fitSwitchIndexPayload(id, remaining);
            const body = JSON.stringify({ deviceId: id, entries: fitted.entries });
            const written = await writeFileAtomic(file, fitted.serialized);
            if (!written.ok) {
              lastWritten.delete(file);
              return skipped;
            }
            if (isStale(writeGuard)) {
              lastWritten.delete(file);
              await fsp.rm(file, { force: true }).catch(() => undefined);
              return skipped;
            }
            rememberWritten(file, body);
            recordRemoved();
            return { written: true, removedIds: allowedIds };
          });
        });
      });
    },

    async clearDevice(deviceId) {
      const id = deviceId.trim();
      if (!id) return;
      generation += 1;
      deviceGenerations.set(id, (deviceGenerations.get(id) ?? 0) + 1);
      clearDeviceSwitchSeq(id);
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
      switchRecordedSeq.clear();
      switchRemovedSeq.clear();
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

async function evictSwitchIndexIfNeeded(
  dir: string,
  keepName: string,
  lastWritten: Map<string, string>,
): Promise<void> {
  await sweepStaleTmpFiles(dir);
  const names = await listFiles(dir);
  if (names.length <= MAX_SWITCH_INDEX_DEVICES) return;
  const stats: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (name === keepName) continue;
    try {
      const stat = await fsp.stat(path.join(dir, name));
      stats.push({ name, mtimeMs: stat.mtimeMs });
    } catch {
    }
  }
  stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let count = names.length;
  for (const entry of stats) {
    if (count <= MAX_SWITCH_INDEX_DEVICES) break;
    const file = path.join(dir, entry.name);
    lastWritten.delete(file);
    await fsp.rm(file, { force: true }).catch(() => undefined);
    count -= 1;
  }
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
  switchIndexDirName: SWITCH_INDEX_DIR,
  sessionListFileName: SESSION_LIST_FILE,
  switchIndexFileName,
  safeSegment,
  shortHash,
  purgeContents,
  sweepStaleTmpFiles,
  listRootTmpFiles,
  staleTmpMs: STALE_TMP_MS,
};
