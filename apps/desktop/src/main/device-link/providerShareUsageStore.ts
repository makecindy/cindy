import type { StandbyUsageTotal } from './providerShareAvailabilityUsage.js';
/**
 * 供应商分享的用量账本(分享者电脑上)：按(日期、分享、受邀者、Agent、供应商、模型)聚合 token 与轮次。
 *
 * 每行另带 `byMember`：这一行里各台组内电脑分别用了多少(组内电脑的稳定键，本机是 `local`，转给组内电脑的是
 * 那台的键)。行的键与合计仍是原来那套，旧版本读到时照常累计合计、原样带着 `byMember` 写回，降级不丢用量；
 * 合计比各台之和多出来的部分(加这个字段之前记的、降级期间旧版本记的，或单行分布超容量的)读出来算没区分电脑(null)。
 *
 * Agent 在分享者电脑上运行时本机直接记录；委托组内电脑直连时，由执行电脑发送带去重 ID 的用量回执。
 * 文件放在 userData/remote-agent 下，
 * 原子替换写入；分享与成员 id 由服务端生成、全局唯一，查询时只返回当前账号拥有的分享。
 * 删除成员后记录保留(管理页不再显示)；同一人重新加入时服务端沿用原成员 id，用量接续。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { cleanupStaleTmpFiles, writeAtomicJsonFile } from '../remote-agent/host/atomicJsonFile.js';
import type { GuestUsageSample } from '../remote-agent/host/guestUsage';

const FILE_VERSION = 1;
const DELTA_FILE_VERSION = 1;
const RETAIN_DAYS = 400;
const MAX_ROWS = 20_000;
const MAX_RECENT_USAGE_IDS = 20_000;
const MAX_DIRECT_RECEIPT_ROUTES = 20_000;
const MAX_DIRECT_TASK_LOCATIONS = 20_000;
const MAX_DIRECT_CLEANUP_TARGETS = 20_000;
const DIRECT_RECEIPT_GRACE_MS = 30 * 60_000;
const USAGE_RETRY_DEDUP_MS = DIRECT_RECEIPT_GRACE_MS + 2 * 60_000;
const FLUSH_DELAY_MS = 60_000;
const DEFAULT_DELTA_MIN_BASE_ENTRIES = 64;
const DEFAULT_MAX_DELTA_ENTRIES = 500;
const DEFAULT_MAX_DELTA_BYTES = 256 * 1024;
const UUID_RE = /^[0-9a-f-]{36}$/;
const MEMBER_KEY = /^[A-Za-z0-9_.:-]{1,300}$/;
/** 一行里最多分几台组内电脑(防止损坏的文件无限膨胀)。 */
const MAX_MEMBERS_PER_ROW = 512;

const COUNTERS = ['turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'sdkCostUsd'] as const;
type Counters = Record<(typeof COUNTERS)[number], number>;

export interface ProviderShareUsageRow extends Counters {
  day: string;
  shareId: string;
  memberId: string;
  kind: string;
  providerId: string | null;
  model: string;
  lastAt: number;
  /** 各台组内电脑分别用了多少；没有这个字段的旧行全部算没区分电脑。 */
  byMember?: Record<string, Counters>;
}

/** Minimal O-issued assignment proof for a delayed, content-free executor receipt. */
export interface ProviderShareDirectReceiptRoute {
  ownerScope: string;
  ownerDeviceId: string;
  shareId: string;
  memberId: string;
  guestDeviceId: string;
  sessionId: string;
  executorDeviceId: string;
  executorProviderId: string;
  agentKind: string;
  providerId: string;
  memberKey: string;
  model: string;
  generation: string;
  expiresAt: number;
  /** Written before M receives the grant; only committed routes accept usage. */
  createdAt?: number;
  committedAt?: number;
  revokedAt?: number;
  /** Exact server membership incarnation, never compared with a local clock. */
  memberJoinedAt?: string;
  /** A prepared executor can account for admitted tasks, but its own ID has no task history. */
  standbyOnly?: true;
  standbyLimit?: number | null;
  linkedShareAgentNet?: true;
}

export interface ProviderShareMemberGeneration {
  ownerScope: string;
  ownerDeviceId: string;
  shareId: string;
  memberId: string;
  joinedAt: string;
  present: boolean;
  pendingCleanup: boolean;
  /** Retryable local/legacy relay scopes, saved before runHost may remove its index. */
  cleanupScopes?: Array<{ controller: string; relay?: string }>;
}

export type ProviderShareDirectTaskIdentity = Pick<ProviderShareDirectReceiptRoute,
  'ownerScope' | 'ownerDeviceId' | 'shareId' | 'memberId' | 'guestDeviceId' | 'sessionId'>;

/**
 * Durable native-session whereabouts, NOT an execution grant. O must issue a new
 * short-lived delegation and M must validate it before this location can be used.
 * generation is only a compare-and-clear fence against late fallback/renewal notices.
 */
export interface ProviderShareDirectTaskLocation extends Omit<ProviderShareDirectReceiptRoute,
  'expiresAt' | 'createdAt' | 'committedAt' | 'revokedAt'> {
  committedAt: number;
}

/** O keeps every M that may retain this guest's history until deletion is acknowledged. */
export interface ProviderShareDirectCleanupTarget {
  ownerScope: string;
  shareId: string;
  memberId: string;
  guestDeviceId: string;
  executorDeviceId: string;
  /** Monotonic for this guest/executor; an old forget cannot erase a newer grant. */
  cleanupEpoch: number;
  pendingId?: string;
  cleaned?: boolean;
}

export interface ProviderShareDirectReceipt {
  shareId: string;
  memberId: string;
  guestDeviceId: string;
  sessionId: string;
  generation: string;
  agentKind: string;
  usageId: string;
  samples: readonly GuestUsageSample[];
}

export type ProviderShareUsageRange = '7d' | 'month' | 'all';

export interface ProviderShareModelUsage extends Counters {
  kind: string;
  providerId: string | null;
  /** 在哪台组内电脑运行；null = 没区分电脑。 */
  memberKey: string | null;
  model: string;
}

export interface ProviderShareMemberUsage {
  shareId: string;
  memberId: string;
  lastUsedAt: number | null;
  models: ProviderShareModelUsage[];
}

/** 一个受邀者按天的用量：每天按(Agent、供应商、模型、组内电脑)分行。 */
export interface ProviderShareMemberDailyUsage {
  shareId: string;
  memberId: string;
  lastUsedAt: number | null;
  days: Array<ProviderShareModelUsage & { day: string }>;
}

export interface ProviderShareUsageHistoryOptions {
  /**
   * 最多展开多少条按电脑拆分后的明细。按日期从新到旧遍历原始行，
   * 防止一个长期账本在生成回包前膨胀成数百万条中间对象。
   */
  maxRows?: number;
  /** 仅展开仍在当前分享里的成员；JSON 编码的 [shareId, memberId]。 */
  memberKeys?: ReadonlySet<string>;
}

/** 账本用的本地日期(YYYY-MM-DD)。 */
export function providerUsageLocalDay(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const localDay = providerUsageLocalDay;

/** 时间段的起始日期(含)；all 返回 null。 */
export function providerShareUsageRangeStart(range: ProviderShareUsageRange, now = Date.now()): string | null {
  if (range === 'all') return null;
  const date = new Date(now);
  if (range === 'month') return localDay(new Date(date.getFullYear(), date.getMonth(), 1).getTime());
  return localDay(new Date(date.getFullYear(), date.getMonth(), date.getDate() - 6).getTime());
}

const isCount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function emptyCounters(): Counters {
  return { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 };
}

function addCounters(target: Counters, source: Counters): void {
  for (const key of COUNTERS) target[key] += source[key];
}

/** 读盘时校验 `byMember`；超出容量时保留前面的分布，其余算没区分电脑，合计不受影响。 */
function parseByMember(value: unknown): Record<string, Counters> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, Counters> = Object.create(null);
  for (const [key, counters] of entries.slice(0, MAX_MEMBERS_PER_ROW)) {
    if (!MEMBER_KEY.test(key) || !counters || typeof counters !== 'object') return undefined;
    const record = counters as Record<string, unknown>;
    if (!COUNTERS.every((field) => isCount(record[field]))) return undefined;
    out[key] = Object.fromEntries(COUNTERS.map((field) => [field, record[field] as number])) as Counters;
  }
  return out;
}

/**
 * 一行按组内电脑拆开：各台的部分，加上合计比各台之和多出来、记为没区分电脑(null)的部分。各台之和不超过合计
 * (降级期间旧版本只加合计；防止损坏的文件让某台超过合计)。没有用量的部分不返回。
 */
function splitByMember(row: ProviderShareUsageRow): Array<[string | null, Counters]> {
  const parts: Array<[string | null, Counters]> = [];
  const rest: Counters = Object.fromEntries(COUNTERS.map((field) => [field, row[field]])) as Counters;
  for (const [key, counters] of Object.entries(row.byMember ?? {})) {
    const capped = Object.fromEntries(
      COUNTERS.map((field) => [field, Math.min(counters[field], rest[field])]),
    ) as Counters;
    for (const field of COUNTERS) rest[field] -= capped[field];
    parts.push([key, capped]);
  }
  parts.push([null, rest]);
  // 金额相减会留下浮点零头：只有轮次、token 或像样的金额才算有用量。
  return parts.filter(([, counters]) =>
    COUNTERS.some((field) => (field === 'sdkCostUsd' ? counters[field] > 1e-9 : counters[field] > 0)));
}

function parseRow(value: unknown): ProviderShareUsageRow | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const valid = typeof row.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.day)
    && typeof row.shareId === 'string' && typeof row.memberId === 'string'
    && typeof row.kind === 'string' && typeof row.model === 'string'
    && (row.providerId === null || typeof row.providerId === 'string')
    && [...COUNTERS, 'lastAt'].every((key) => isCount(row[key]));
  if (!valid) return null;
  const byMember = parseByMember(row.byMember);
  const { byMember: storedByMember, ...rest } = row as unknown as ProviderShareUsageRow;
  // 先丢掉文件里的原始值，再写回经过校验的版本；旧行没有该字段。
  void storedByMember;
  return byMember ? { ...rest, byMember } : rest;
}

function parseDirectReceiptRoute(value: unknown): ProviderShareDirectReceiptRoute | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const route = value as Record<string, unknown>;
  const bounded = (key: string, max: number) => typeof route[key] === 'string'
    && (route[key] as string).length > 0 && (route[key] as string).length <= max;
  if (!bounded('ownerScope', 512) || !bounded('ownerDeviceId', 128)
    || !bounded('shareId', 128) || !bounded('memberId', 128)
    || !bounded('guestDeviceId', 128) || !bounded('sessionId', 128)
    || !bounded('executorDeviceId', 128) || !bounded('executorProviderId', 256)
    || !bounded('agentKind', 64) || !bounded('providerId', 256) || !bounded('model', 512)
    || typeof route.memberKey !== 'string' || !MEMBER_KEY.test(route.memberKey)
    || typeof route.generation !== 'string' || !/^[0-9a-f-]{36}$/.test(route.generation)
    || !Number.isSafeInteger(route.expiresAt) || (route.expiresAt as number) <= 0
    || (route.createdAt !== undefined && (!Number.isSafeInteger(route.createdAt)
      || (route.createdAt as number) <= 0))
    || (route.committedAt !== undefined && (!Number.isSafeInteger(route.committedAt)
      || (route.committedAt as number) <= 0))
    || (route.revokedAt !== undefined && (!Number.isSafeInteger(route.revokedAt)
      || (route.revokedAt as number) <= 0))
    || (route.standbyLimit !== null && route.standbyLimit !== undefined && (!Number.isInteger(route.standbyLimit)
      || Number(route.standbyLimit) < 1 || Number(route.standbyLimit) > 16))
    || (route.standbyOnly === true && route.standbyLimit === undefined)
    || (route.memberJoinedAt !== undefined && !bounded('memberJoinedAt', 128))) return null;
  return {
    ownerScope: route.ownerScope as string, ownerDeviceId: route.ownerDeviceId as string,
    shareId: route.shareId as string, memberId: route.memberId as string,
    guestDeviceId: route.guestDeviceId as string, sessionId: route.sessionId as string,
    executorDeviceId: route.executorDeviceId as string, executorProviderId: route.executorProviderId as string,
    agentKind: route.agentKind as string, providerId: route.providerId as string,
    memberKey: route.memberKey as string, model: route.model as string,
    generation: route.generation as string, expiresAt: route.expiresAt as number,
    ...(route.createdAt !== undefined ? { createdAt: route.createdAt as number } : {}),
    ...(route.committedAt !== undefined ? { committedAt: route.committedAt as number } : {}),
    ...(route.revokedAt !== undefined ? { revokedAt: route.revokedAt as number } : {}),
    ...(route.memberJoinedAt !== undefined ? { memberJoinedAt: route.memberJoinedAt as string } : {}),
    ...(route.standbyOnly === true ? { standbyOnly: true as const } : {}),
    ...(route.standbyLimit === null || typeof route.standbyLimit === 'number' ? { standbyLimit: route.standbyLimit } : {}),
    ...(route.linkedShareAgentNet === true ? { linkedShareAgentNet: true as const } : {}),
  };
}

const memberGenerationKey = (member: Pick<ProviderShareMemberGeneration,
  'ownerScope' | 'ownerDeviceId' | 'shareId' | 'memberId'>) => JSON.stringify([
  member.ownerScope, member.ownerDeviceId, member.shareId, member.memberId,
]);

function parseMemberGeneration(value: unknown): ProviderShareMemberGeneration | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const bounded = (key: string, max: number) => typeof row[key] === 'string'
    && (row[key] as string).length > 0 && (row[key] as string).length <= max;
  if (!bounded('ownerScope', 512) || !bounded('ownerDeviceId', 128) || !bounded('shareId', 128)
    || !bounded('memberId', 128) || !bounded('joinedAt', 128)
    || typeof row.present !== 'boolean' || typeof row.pendingCleanup !== 'boolean') return null;
  const scopes: NonNullable<ProviderShareMemberGeneration['cleanupScopes']> = [];
  if (row.cleanupScopes !== undefined) {
    if (!Array.isArray(row.cleanupScopes)) return null;
    for (const scope of row.cleanupScopes) {
      if (!scope || typeof scope.controller !== 'string' || !scope.controller || scope.controller.length > 2048
        || (scope.relay !== undefined && (typeof scope.relay !== 'string' || !scope.relay || scope.relay.length > 2048))) return null;
      scopes.push({ controller: scope.controller, ...(scope.relay ? { relay: scope.relay } : {}) });
    }
  }
  return { ownerScope: row.ownerScope as string, ownerDeviceId: row.ownerDeviceId as string,
    shareId: row.shareId as string, memberId: row.memberId as string, joinedAt: row.joinedAt as string,
    present: row.present, pendingCleanup: row.pendingCleanup,
    ...(scopes.length ? { cleanupScopes: scopes } : {}) };
}

const directReceiptRouteKey = (route: ProviderShareDirectReceiptRoute) => JSON.stringify([
  route.ownerScope, route.ownerDeviceId, route.shareId, route.memberId, route.guestDeviceId,
  route.sessionId, route.executorDeviceId, route.executorProviderId,
  route.agentKind, route.providerId, route.memberKey,
  route.model, route.generation,
]);

const directTaskLocationKey = (task: ProviderShareDirectTaskIdentity) => JSON.stringify([
  task.ownerScope, task.ownerDeviceId, task.shareId, task.memberId, task.guestDeviceId, task.sessionId,
]);

function parseDirectTaskLocation(value: unknown): ProviderShareDirectTaskLocation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // Reuse the bounded identity parser without keeping a lease or revocation state.
  const route = parseDirectReceiptRoute({ ...value, expiresAt: 1, createdAt: undefined, revokedAt: undefined });
  if (!route || route.committedAt === undefined) return null;
  const { expiresAt, createdAt, revokedAt, ...location } = route;
  void expiresAt; void createdAt; void revokedAt;
  return { ...location, committedAt: route.committedAt };
}

const directCleanupKey = (target: ProviderShareDirectCleanupTarget) => JSON.stringify([
  target.ownerScope, target.shareId, target.memberId, target.guestDeviceId, target.executorDeviceId,
]);

function parseDirectCleanupTarget(value: unknown): ProviderShareDirectCleanupTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const valid = (key: string, max: number) => typeof row[key] === 'string'
    && (row[key] as string).length > 0 && (row[key] as string).length <= max;
  if (!valid('ownerScope', 512) || !valid('shareId', 128) || !valid('memberId', 128)
    || !valid('guestDeviceId', 128) || !valid('executorDeviceId', 128)
    || (row.cleanupEpoch !== undefined && (!Number.isSafeInteger(row.cleanupEpoch)
      || (row.cleanupEpoch as number) < 0))
    || (row.cleaned !== undefined && typeof row.cleaned !== 'boolean')
    || (row.pendingId !== undefined && (typeof row.pendingId !== 'string'
      || !/^[0-9a-f-]{36}$/.test(row.pendingId)))) return null;
  return { ownerScope: row.ownerScope as string, shareId: row.shareId as string,
    memberId: row.memberId as string, guestDeviceId: row.guestDeviceId as string,
    executorDeviceId: row.executorDeviceId as string, cleanupEpoch: row.cleanupEpoch as number ?? 0,
    ...(row.cleaned === true ? { cleaned: true } : {}),
    ...(typeof row.pendingId === 'string' ? { pendingId: row.pendingId } : {}) };
}

export interface ProviderShareUsageStoreOptions {
  now?: () => number;
  /** Base entry count at/above which hot writes use the atomic delta overlay (default 64). */
  deltaMinBaseEntries?: number;
  /** Max entries accumulated in the delta overlay before compacting into the base snapshot. */
  maxDeltaEntries?: number;
  /** Max UTF-8 bytes of the delta overlay before compacting into the base snapshot. */
  maxDeltaBytes?: number;
}

interface DeltaState {
  rowsSet: Map<string, ProviderShareUsageRow>;
  rowsDel: Set<string>;
  standbySet: Map<string, StandbyUsageTotal>;
  standbyDel: Set<string>;
  recentUsageIdsSet: Map<string, number>;
  routesSet: Map<string, ProviderShareDirectReceiptRoute>;
  routesDel: Set<string>;
  cleanupTargetsSet: Map<string, ProviderShareDirectCleanupTarget>;
  cleanupTargetsDel: Set<string>;
  locationsSet: Map<string, ProviderShareDirectTaskLocation>;
  locationsDel: Set<string>;
  memberGenerationsSet: Map<string, ProviderShareMemberGeneration>;
  memberGenerationsDel: Set<string>;
  incompleteThroughDaySet?: string | null;
}

interface DeltaPatch {
  rowsSet?: ReadonlyArray<readonly [string, ProviderShareUsageRow]>;
  rowsDel?: readonly string[];
  standbySet?: ReadonlyArray<readonly [string, StandbyUsageTotal]>;
  standbyDel?: readonly string[];
  recentUsageIdsSet?: ReadonlyArray<readonly [string, number]>;
  routesSet?: ReadonlyArray<readonly [string, ProviderShareDirectReceiptRoute]>;
  routesDel?: readonly string[];
  cleanupTargetsSet?: ReadonlyArray<readonly [string, ProviderShareDirectCleanupTarget]>;
  locationsSet?: ReadonlyArray<readonly [string, ProviderShareDirectTaskLocation]>;
  locationsDel?: readonly string[];
  memberGenerationsSet?: ReadonlyArray<readonly [string, ProviderShareMemberGeneration]>;
}

interface CleanupMutation {
  changed: boolean;
  cleanupTargetsSet: Array<[string, ProviderShareDirectCleanupTarget]>;
  locationsDel: string[];
  routesSet: Array<[string, ProviderShareDirectReceiptRoute]>;
}

function emptyDeltaState(): DeltaState {
  return {
    rowsSet: new Map(),
    rowsDel: new Set(),
    standbySet: new Map(),
    standbyDel: new Set(),
    recentUsageIdsSet: new Map(),
    routesSet: new Map(),
    routesDel: new Set(),
    cleanupTargetsSet: new Map(),
    cleanupTargetsDel: new Set(),
    locationsSet: new Map(),
    locationsDel: new Set(),
    memberGenerationsSet: new Map(),
    memberGenerationsDel: new Set(),
  };
}

function cloneDeltaState(source: DeltaState): DeltaState {
  return {
    rowsSet: new Map(source.rowsSet),
    rowsDel: new Set(source.rowsDel),
    standbySet: new Map(source.standbySet),
    standbyDel: new Set(source.standbyDel),
    recentUsageIdsSet: new Map(source.recentUsageIdsSet),
    routesSet: new Map(source.routesSet),
    routesDel: new Set(source.routesDel),
    cleanupTargetsSet: new Map(source.cleanupTargetsSet),
    cleanupTargetsDel: new Set(source.cleanupTargetsDel),
    locationsSet: new Map(source.locationsSet),
    locationsDel: new Set(source.locationsDel),
    memberGenerationsSet: new Map(source.memberGenerationsSet),
    memberGenerationsDel: new Set(source.memberGenerationsDel),
    incompleteThroughDaySet: source.incompleteThroughDaySet,
  };
}

function deltaEntryCount(state: DeltaState): number {
  return state.rowsSet.size + state.rowsDel.size
    + state.standbySet.size + state.standbyDel.size
    + state.recentUsageIdsSet.size
    + state.routesSet.size + state.routesDel.size
    + state.cleanupTargetsSet.size + state.cleanupTargetsDel.size
    + state.locationsSet.size + state.locationsDel.size
    + state.memberGenerationsSet.size + state.memberGenerationsDel.size
    + (state.incompleteThroughDaySet !== undefined ? 1 : 0);
}

function parseCalendarDay(day: unknown): string | null {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [year, month, date] = day.split('-').map(Number);
  return localDay(new Date(year!, month! - 1, date!).getTime()) === day ? day : null;
}

function parseStandbyTotal(raw: unknown): StandbyUsageTotal | null {
  const row = raw as StandbyUsageTotal;
  return row && typeof row === 'object' && !Array.isArray(row)
    && /^[a-f0-9]{64}$/.test(row.id) && Number.isSafeInteger(row.sequence) && row.sequence > 0
    && /^\d{4}-\d{2}-\d{2}$/.test(row.day) && row.totals && COUNTERS.every(key => isCount(row.totals[key])) ? row : null;
}

function parseUsageIdEntry(raw: unknown): [string, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2 || typeof raw[0] !== 'string'
    || !UUID_RE.test(raw[0]) || !Number.isSafeInteger(raw[1]) || raw[1] < 0) return null;
  return [raw[0], raw[1] as number];
}

function parseDeltaSection<T>(
  rawSection: unknown,
  field: string,
  parse: (raw: unknown) => T | null,
  keyOfValue: (value: T) => string,
): { set: Map<string, T>; del: Set<string> } {
  const set = new Map<string, T>();
  const del = new Set<string>();
  if (rawSection === undefined) return { set, del };
  if (!rawSection || typeof rawSection !== 'object' || Array.isArray(rawSection)) {
    throw new Error(`Invalid provider share usage delta: ${field}`);
  }
  const obj = rawSection as Record<string, unknown>;
  if (obj.set !== undefined) {
    if (!Array.isArray(obj.set)) throw new Error(`Invalid provider share usage delta: ${field}.set`);
    for (const raw of obj.set) {
      const value = parse(raw);
      if (!value) throw new Error(`Invalid provider share usage delta: ${field}.set`);
      const key = keyOfValue(value);
      if (set.has(key)) throw new Error(`Duplicate provider share usage delta entry: ${field}.set`);
      set.set(key, value);
    }
  }
  if (obj.del !== undefined) {
    if (!Array.isArray(obj.del)) throw new Error(`Invalid provider share usage delta: ${field}.del`);
    for (const rawKey of obj.del) {
      if (typeof rawKey !== 'string' || !rawKey || del.has(rawKey) || set.has(rawKey)) {
        throw new Error(`Invalid provider share usage delta: ${field}.del`);
      }
      del.add(rawKey);
    }
  }
  return { set, del };
}

function serializeDelta(anchorId: string, state: DeltaState): Record<string, unknown> {
  const out: Record<string, unknown> = { version: DELTA_FILE_VERSION, baseSnapshotId: anchorId };
  const section = <T>(setMap: Map<string, T>, delSet: Set<string>) => {
    if (!setMap.size && !delSet.size) return undefined;
    return {
      ...(setMap.size ? { set: [...setMap.values()] } : {}),
      ...(delSet.size ? { del: [...delSet] } : {}),
    };
  };
  const rowsSec = section(state.rowsSet, state.rowsDel);
  if (rowsSec) out.rows = rowsSec;
  const standbySec = section(state.standbySet, state.standbyDel);
  if (standbySec) out.standbyTotals = standbySec;
  if (state.recentUsageIdsSet.size) out.recentUsageIds = [...state.recentUsageIdsSet];
  const routesSec = section(state.routesSet, state.routesDel);
  if (routesSec) out.directReceiptRoutes = routesSec;
  const targetsSec = section(state.cleanupTargetsSet, state.cleanupTargetsDel);
  if (targetsSec) out.directCleanupTargets = targetsSec;
  const locationsSec = section(state.locationsSet, state.locationsDel);
  if (locationsSec) out.directTaskLocations = locationsSec;
  const membersSec = section(state.memberGenerationsSet, state.memberGenerationsDel);
  if (membersSec) out.memberGenerations = membersSec;
  if (state.incompleteThroughDaySet !== undefined) out.incompleteThroughDay = state.incompleteThroughDaySet;
  return out;
}

export function createProviderShareUsageStore(filePath: string, options: ProviderShareUsageStoreOptions = {}) {
  const now = options.now ?? Date.now;
  const deltaMinBaseEntries = options.deltaMinBaseEntries ?? DEFAULT_DELTA_MIN_BASE_ENTRIES;
  const maxDeltaEntries = options.maxDeltaEntries ?? DEFAULT_MAX_DELTA_ENTRIES;
  const maxDeltaBytes = options.maxDeltaBytes ?? DEFAULT_MAX_DELTA_BYTES;
  const deltaPath = `${filePath}.delta.json`;
  let rows: Map<string, ProviderShareUsageRow> | null = null;
  const standbyTotals = new Map<string, StandbyUsageTotal>();
  const recentUsageIds = new Map<string, number>();
  const directReceiptRoutes = new Map<string, ProviderShareDirectReceiptRoute>();
  const directTaskLocations = new Map<string, ProviderShareDirectTaskLocation>();
  const memberGenerations = new Map<string, ProviderShareMemberGeneration>();
  const directCleanupTargets = new Map<string, ProviderShareDirectCleanupTarget>();
  let cleanupPersistenceFailed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Missing data on/before this local date can affect a rolling snapshot until it ages out.
  let incompleteThroughDay: string | null = null;
  let writing: Promise<void> = Promise.resolve();
  // Usage is authoritative in memory. Checkpoints are best effort until an explicit flush;
  // route publication, revocation and cleanup continue to require atomic replacement.
  let dirty = false;
  const dirtyRowKeys = new Set<string>();
  const dirtyStandbyKeys = new Set<string>();
  const dirtyRouteDelKeys = new Set<string>();
  const dirtyLocationDelKeys = new Set<string>();
  const dirtyUsageIds = new Map<string, number>();
  let dirtyIncomplete = false;
  let migrationNeedsBaseCompaction = false;
  // Base snapshot anchor + incremental atomic delta overlay avoid re-serializing multi-MB
  // historical rows & task locations on every direct route grant/commit/revoke.
  let baseSnapshotId: string | null = null;
  let deltaState: DeltaState = emptyDeltaState();
  let hadDeltaOnDisk = false;
  let staleDeltaOnDisk = false;
  let lastPrunedDay: string | null = null;
  const activeTmpFiles = new Set<string>();
  let staleTmpCleanupPromise: Promise<number> | null = null;

  const keyOf = (row: Pick<ProviderShareUsageRow, 'day' | 'shareId' | 'memberId' | 'kind' | 'providerId' | 'model'>) =>
    JSON.stringify([row.day, row.shareId, row.memberId, row.kind, row.providerId, row.model]);

  const isDirectReceiptRouteExpired = (route: ProviderShareDirectReceiptRoute, at: number): boolean =>
    route.expiresAt + DIRECT_RECEIPT_GRACE_MS <= at;

  function pruneExpiredDirectReceiptRoutes(at: number): boolean {
    let pruned = false;
    for (const [key, route] of directReceiptRoutes) {
      if (isDirectReceiptRouteExpired(route, at)) {
        directReceiptRoutes.delete(key);
        dirtyRouteDelKeys.add(key);
        pruned = true;
      }
    }
    return pruned;
  }

  function ensureStaleTmpCleaned(): Promise<number> {
    staleTmpCleanupPromise ??= cleanupStaleTmpFiles(filePath, { activeTmpFiles }).catch(() => 0);
    return staleTmpCleanupPromise;
  }

  function hasDelta(): boolean {
    return hadDeltaOnDisk || deltaEntryCount(deltaState) > 0;
  }

  function resolveIncompleteDay(day: unknown, current: string | null): { next: string | null; changed: boolean; needsPersist: boolean } {
    const today = localDay(now());
    const parsedDay = parseCalendarDay(day);
    const through = parsedDay && parsedDay <= today ? parsedDay : today;
    if (!current || through > current) {
      return { next: through, changed: true, needsPersist: through !== day };
    }
    return { next: current, changed: false, needsPersist: false };
  }

  let loadingPromise: Promise<Map<string, ProviderShareUsageRow>> | null = null;

  async function readOptionalFileAsync(targetPath: string): Promise<string | null> {
    try {
      return await fsp.readFile(targetPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('Provider share usage ledger is unavailable', { cause: error });
    }
  }

  function readOptionalFileSync(targetPath: string): string | null {
    try {
      return fs.readFileSync(targetPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('Provider share usage ledger is unavailable', { cause: error });
    }
  }

  function publishLoadedLedger(baseRawText: string | null, deltaRawText: string | null): Map<string, ProviderShareUsageRow> {
    if (rows) return rows;
    // Publish no cache until the entire safety ledger (base + matching delta) has been
    // read and checked. A transient read error must remain retryable, never become a new baseline.
    if (baseRawText === null) {
      // An orphan delta without its base snapshot indicates missing base state; fail closed.
      if (deltaRawText !== null) throw new Error('Provider share usage ledger is unavailable');
      rows = new Map();
      return rows;
    }
    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(baseRawText);
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || (value as Record<string, unknown>).version !== FILE_VERSION
        || !Array.isArray((value as Record<string, unknown>).rows)) {
        throw new Error('Invalid provider share usage ledger');
      }
      parsed = value as Record<string, unknown>;
    } catch (error) {
      throw new Error('Provider share usage ledger is unavailable', { cause: error });
    }
    let loadedBaseSnapshotId: string | null = null;
    if (parsed.snapshotId !== undefined) {
      if (typeof parsed.snapshotId !== 'string' || !UUID_RE.test(parsed.snapshotId)) {
        throw new Error('Invalid provider share usage ledger: snapshotId');
      }
      loadedBaseSnapshotId = parsed.snapshotId;
    }
    const loadedRows = new Map<string, ProviderShareUsageRow>();
    const readSafetyMap = <T>(field: string, parse: (raw: unknown) => T | null,
      keyOfValue: (value: T) => string): Map<string, T> => {
      const values = parsed[field];
      // Optional fields were absent in earlier valid v1 files. Present but
      // malformed fields/entries are unreadable safety state, not empty state.
      if (values === undefined) return new Map();
      if (!Array.isArray(values)) throw new Error(`Invalid provider share usage ledger: ${field}`);
      const result = new Map<string, T>();
      for (const raw of values) {
        const value = parse(raw);
        if (!value) throw new Error(`Invalid provider share usage ledger: ${field}`);
        const key = keyOfValue(value);
        if (result.has(key)) throw new Error(`Duplicate provider share usage ledger entry: ${field}`);
        result.set(key, value);
      }
      return result;
    };
    const loadedStandby = readSafetyMap<StandbyUsageTotal>('standbyTotals', parseStandbyTotal, row => row.id);
    const loadedMembers = readSafetyMap('memberGenerations', parseMemberGeneration, memberGenerationKey);
    const loadedUsageIds = readSafetyMap<[string, number]>('recentUsageIds', parseUsageIdEntry, (entry) => entry[0]);
    const loadedRoutes = readSafetyMap('directReceiptRoutes', parseDirectReceiptRoute, directReceiptRouteKey);
    const loadedTargets = readSafetyMap('directCleanupTargets', parseDirectCleanupTarget, directCleanupKey);
    const loadedLocations = readSafetyMap('directTaskLocations', parseDirectTaskLocation, directTaskLocationKey);
    // Read oversized valid images in full. Admission limits reject new entries;
    // slicing here could discard a pending forget or the only old M destination.
    const legacyRoutes = [...loadedRoutes.values()];
    for (const source of [...legacyRoutes, ...loadedLocations.values()]) {
      const target = parseDirectCleanupTarget(source)!;
      const key = directCleanupKey(target);
      if (!loadedTargets.has(key)) loadedTargets.set(key, target);
    }
    const migrateLocations = parsed.directTaskLocations === undefined;
    let migratedLegacyLocations = false;
    if (migrateLocations) {
      for (const route of legacyRoutes) {
        if (route.committedAt === undefined || route.revokedAt !== undefined) continue;
        const location = parseDirectTaskLocation(route)!;
        const key = directTaskLocationKey(location);
        const previous = loadedLocations.get(key);
        if (!previous || previous.committedAt <= location.committedAt) {
          loadedLocations.set(key, location);
          migratedLegacyLocations = true;
        }
      }
    }
    let loadedIncompleteThroughDay: string | null = null;
    let shouldPersistIncomplete = false;
    for (const raw of parsed.rows as unknown[]) {
      const row = parseRow(raw);
      if (row) loadedRows.set(keyOf(row), row);
      else {
        const resolved = resolveIncompleteDay((raw as { day?: unknown } | null)?.day, loadedIncompleteThroughDay);
        if (resolved.changed) {
          loadedIncompleteThroughDay = resolved.next;
          shouldPersistIncomplete = true;
        }
      }
    }
    if (parsed.incompleteThroughDay !== undefined) {
      const resolved = resolveIncompleteDay(parsed.incompleteThroughDay, loadedIncompleteThroughDay);
      if (resolved.changed) {
        loadedIncompleteThroughDay = resolved.next;
        if (resolved.needsPersist) shouldPersistIncomplete = true;
      }
    } else if (parsed.incomplete === true) {
      const resolved = resolveIncompleteDay(undefined, loadedIncompleteThroughDay);
      if (resolved.changed) {
        loadedIncompleteThroughDay = resolved.next;
        shouldPersistIncomplete = true;
      }
    }

    // Apply matching atomic delta overlay (if present) before publishing state.
    let loadedDelta = emptyDeltaState();
    let loadedHasDelta = false;
    let loadedStaleDelta = false;
    if (deltaRawText !== null) {
      let deltaObj: Record<string, unknown>;
      try {
        const parsedDelta: unknown = JSON.parse(deltaRawText);
        if (!parsedDelta || typeof parsedDelta !== 'object' || Array.isArray(parsedDelta)) {
          throw new Error('Invalid provider share usage delta');
        }
        deltaObj = parsedDelta as Record<string, unknown>;
      } catch (error) {
        throw new Error('Provider share usage ledger is unavailable', { cause: error });
      }
      if (deltaObj.version !== DELTA_FILE_VERSION
        || typeof deltaObj.baseSnapshotId !== 'string' || !UUID_RE.test(deltaObj.baseSnapshotId)) {
        throw new Error('Invalid provider share usage delta: header');
      }
      if (loadedBaseSnapshotId === null) {
        // Base has no `snapshotId` (old-format v1 rewrite by a client that ignores `.delta.json`),
        // while a delta sidecar is still present on disk. The causal order between the old-format
        // base rewrite and the sidecar is ambiguous (the sidecar may contain newer route
        // revocations, cleanup fences, or usage updates); fail closed rather than discarding it.
        throw new Error('Provider share usage ledger is unavailable');
      }
      if (deltaObj.baseSnapshotId === loadedBaseSnapshotId) {
        const rowsDelta = parseDeltaSection(deltaObj.rows, 'rows', parseRow, keyOf);
        const standbyDelta = parseDeltaSection(deltaObj.standbyTotals, 'standbyTotals', parseStandbyTotal, row => row.id);
        const routesDelta = parseDeltaSection(deltaObj.directReceiptRoutes, 'directReceiptRoutes', parseDirectReceiptRoute, directReceiptRouteKey);
        const targetsDelta = parseDeltaSection(deltaObj.directCleanupTargets, 'directCleanupTargets', parseDirectCleanupTarget, directCleanupKey);
        const locationsDelta = parseDeltaSection(deltaObj.directTaskLocations, 'directTaskLocations', parseDirectTaskLocation, directTaskLocationKey);
        const membersDelta = parseDeltaSection(deltaObj.memberGenerations, 'memberGenerations', parseMemberGeneration, memberGenerationKey);
        const usageIdsDelta = new Map<string, number>();
        if (deltaObj.recentUsageIds !== undefined) {
          if (!Array.isArray(deltaObj.recentUsageIds)) {
            throw new Error('Invalid provider share usage delta: recentUsageIds');
          }
          for (const raw of deltaObj.recentUsageIds) {
            const entry = parseUsageIdEntry(raw);
            if (!entry || usageIdsDelta.has(entry[0])) {
              throw new Error('Invalid provider share usage delta: recentUsageIds');
            }
            usageIdsDelta.set(entry[0], entry[1]);
          }
        }
        let deltaIncomplete: string | null | undefined;
        if (deltaObj.incompleteThroughDay !== undefined) {
          if (deltaObj.incompleteThroughDay === null) {
            deltaIncomplete = null;
          } else {
            const validDay = parseCalendarDay(deltaObj.incompleteThroughDay);
            if (!validDay) throw new Error('Invalid provider share usage delta: incompleteThroughDay');
            deltaIncomplete = validDay;
          }
        }
        const applySection = <T>(target: Map<string, T>, section: { set: Map<string, T>; del: Set<string> }) => {
          for (const key of section.del) target.delete(key);
          for (const [key, value] of section.set) target.set(key, value);
        };
        applySection(loadedRows, rowsDelta);
        applySection(loadedStandby, standbyDelta);
        applySection(loadedRoutes, routesDelta);
        applySection(loadedTargets, targetsDelta);
        applySection(loadedLocations, locationsDelta);
        applySection(loadedMembers, membersDelta);
        for (const [id, at] of usageIdsDelta) loadedUsageIds.set(id, [id, at]);
        if (deltaIncomplete !== undefined) loadedIncompleteThroughDay = deltaIncomplete;
        loadedDelta = {
          rowsSet: rowsDelta.set,
          rowsDel: rowsDelta.del,
          standbySet: standbyDelta.set,
          standbyDel: standbyDelta.del,
          recentUsageIdsSet: usageIdsDelta,
          routesSet: routesDelta.set,
          routesDel: routesDelta.del,
          cleanupTargetsSet: targetsDelta.set,
          cleanupTargetsDel: targetsDelta.del,
          locationsSet: locationsDelta.set,
          locationsDel: locationsDelta.del,
          memberGenerationsSet: membersDelta.set,
          memberGenerationsDel: membersDelta.del,
          incompleteThroughDaySet: deltaIncomplete,
        };
        loadedHasDelta = true;
      } else {
        // Base carries a different valid `snapshotId` stamped by a delta-aware full compaction
        // (which merged the prior delta before atomically replacing `filePath` and crashed before
        // unlinking `deltaPath`). Ignore the superseded sidecar and remove it on next flush.
        loadedStaleDelta = true;
      }
    }

    const loadedLocationDelKeys: string[] = [];
    for (const [key, location] of loadedLocations) {
      const cleanup = loadedTargets.get(directCleanupKey({ ...location, cleanupEpoch: 0 }));
      if (cleanup?.pendingId || cleanup?.cleaned) {
        loadedLocations.delete(key);
        loadedLocationDelKeys.push(key);
      }
    }
    const loadNow = now();
    const loadedRouteDelKeys: string[] = [];
    // All parsing/migration succeeded; publish the complete snapshot together.
    for (const [key, row] of loadedStandby) standbyTotals.set(key, row);
    for (const [key, member] of loadedMembers) memberGenerations.set(key, member);
    for (const [key, entry] of loadedUsageIds) recentUsageIds.set(key, entry[1]);
    for (const [key, route] of loadedRoutes) {
      if (isDirectReceiptRouteExpired(route, loadNow)) loadedRouteDelKeys.push(key);
      else directReceiptRoutes.set(key, route);
    }
    for (const key of loadedRouteDelKeys) dirtyRouteDelKeys.add(key);
    for (const key of loadedLocationDelKeys) dirtyLocationDelKeys.add(key);
    for (const [key, target] of loadedTargets) directCleanupTargets.set(key, target);
    for (const [key, location] of loadedLocations) directTaskLocations.set(key, location);
    incompleteThroughDay = loadedIncompleteThroughDay;
    baseSnapshotId = loadedBaseSnapshotId;
    deltaState = loadedDelta;
    hadDeltaOnDisk = loadedHasDelta;
    staleDeltaOnDisk = loadedStaleDelta;
    migrationNeedsBaseCompaction = migratedLegacyLocations;
    rows = loadedRows;
    // Explicit emptiness prevents a cleared location from being remigrated.
    if (migrateLocations || shouldPersistIncomplete) {
      if (shouldPersistIncomplete) dirtyIncomplete = true;
      scheduleFlush();
    }
    return rows;
  }

  function loadAsync(): Promise<Map<string, ProviderShareUsageRow>> {
    if (rows) return Promise.resolve(rows);
    loadingPromise ??= (async () => {
      const [baseRawText, deltaRawText] = await Promise.all([
        readOptionalFileAsync(filePath),
        readOptionalFileAsync(deltaPath),
      ]);
      return publishLoadedLedger(baseRawText, deltaRawText);
    })().finally(() => {
      loadingPromise = null;
    });
    return loadingPromise;
  }

  function load(): Map<string, ProviderShareUsageRow> {
    if (rows) return rows;
    const baseRawText = readOptionalFileSync(filePath);
    const deltaRawText = readOptionalFileSync(deltaPath);
    return publishLoadedLedger(baseRawText, deltaRawText);
  }

  function prune(map: Map<string, ProviderShareUsageRow>): { deletedRows: string[]; deletedStandby: string[] } {
    const deletedRows: string[] = [];
    const deletedStandby: string[] = [];
    const cutoff = localDay(now() - RETAIN_DAYS * 86_400_000);
    for (const [key, row] of standbyTotals) {
      if (row.day < cutoff) {
        standbyTotals.delete(key);
        deletedStandby.push(key);
      }
    }
    for (const [key, row] of map) {
      if (row.day < cutoff) {
        map.delete(key);
        deletedRows.push(key);
      }
    }
    if (map.size > MAX_ROWS) {
      const oldest = [...map.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt);
      for (const [key] of oldest.slice(0, map.size - MAX_ROWS)) {
        map.delete(key);
        deletedRows.push(key);
      }
    }
    lastPrunedDay = localDay(now());
    return { deletedRows, deletedStandby };
  }

  function applyPatchToDelta(
    target: DeltaState,
    patch: DeltaPatch,
    map: Map<string, ProviderShareUsageRow>,
    flushedRowKeys: ReadonlySet<string>,
    flushedStandbyKeys: ReadonlySet<string>,
    flushedRouteDelKeys: ReadonlySet<string>,
    flushedLocationDelKeys: ReadonlySet<string>,
    flushedUsageIds: ReadonlyMap<string, number>,
    incompleteChanged: boolean,
  ): void {
    const setEntry = <T>(setMap: Map<string, T>, delSet: Set<string>, key: string, value: T) => {
      delSet.delete(key);
      setMap.set(key, value);
    };
    const delEntry = <T>(setMap: Map<string, T>, delSet: Set<string>, key: string) => {
      setMap.delete(key);
      delSet.add(key);
    };
    for (const key of flushedRowKeys) {
      const row = map.get(key);
      if (row) setEntry(target.rowsSet, target.rowsDel, key, structuredClone(row));
      else delEntry(target.rowsSet, target.rowsDel, key);
    }
    for (const key of flushedStandbyKeys) {
      const total = standbyTotals.get(key);
      if (total) setEntry(target.standbySet, target.standbyDel, key, total);
      else delEntry(target.standbySet, target.standbyDel, key);
    }
    for (const key of flushedRouteDelKeys) {
      if (!directReceiptRoutes.has(key)) delEntry(target.routesSet, target.routesDel, key);
    }
    for (const key of flushedLocationDelKeys) {
      if (!directTaskLocations.has(key)) delEntry(target.locationsSet, target.locationsDel, key);
    }
    for (const [id, at] of flushedUsageIds) target.recentUsageIdsSet.set(id, at);
    if (patch.rowsDel) for (const key of patch.rowsDel) delEntry(target.rowsSet, target.rowsDel, key);
    // Derive post-prune truth from `map` / `standbyTotals` so a row or standby watermark
    // just evicted by `prune()` is never resurrected into the delta file.
    if (patch.rowsSet) {
      for (const [key] of patch.rowsSet) {
        const current = map.get(key);
        if (current) setEntry(target.rowsSet, target.rowsDel, key, structuredClone(current));
        else delEntry(target.rowsSet, target.rowsDel, key);
      }
    }
    if (patch.standbyDel) for (const key of patch.standbyDel) delEntry(target.standbySet, target.standbyDel, key);
    if (patch.standbySet) {
      for (const [key] of patch.standbySet) {
        const current = standbyTotals.get(key);
        if (current) setEntry(target.standbySet, target.standbyDel, key, current);
        else delEntry(target.standbySet, target.standbyDel, key);
      }
    }
    if (patch.recentUsageIdsSet) for (const [id, at] of patch.recentUsageIdsSet) target.recentUsageIdsSet.set(id, at);
    if (patch.routesDel) for (const key of patch.routesDel) delEntry(target.routesSet, target.routesDel, key);
    if (patch.routesSet) for (const [key, route] of patch.routesSet) setEntry(target.routesSet, target.routesDel, key, route);
    if (patch.cleanupTargetsSet) {
      for (const [key, item] of patch.cleanupTargetsSet) setEntry(target.cleanupTargetsSet, target.cleanupTargetsDel, key, item);
    }
    if (patch.locationsDel) for (const key of patch.locationsDel) delEntry(target.locationsSet, target.locationsDel, key);
    if (patch.locationsSet) for (const [key, loc] of patch.locationsSet) setEntry(target.locationsSet, target.locationsDel, key, loc);
    if (patch.memberGenerationsSet) {
      for (const [key, member] of patch.memberGenerationsSet) {
        setEntry(target.memberGenerationsSet, target.memberGenerationsDel, key, member);
      }
    }
    if (incompleteChanged) target.incompleteThroughDaySet = incompleteThroughDay;
    const usageCutoff = now() - USAGE_RETRY_DEDUP_MS;
    for (const [id, at] of target.recentUsageIdsSet) {
      if (at < usageCutoff) target.recentUsageIdsSet.delete(id);
    }
    // Keep a tombstone in `routesDel` when an overlay route expires so an older
    // unrevoked copy in the base snapshot can never be resurrected if the clock moves back.
    const currentNow = now();
    for (const [key, route] of [...target.routesSet]) {
      if (isDirectReceiptRouteExpired(route, currentNow)) {
        delEntry(target.routesSet, target.routesDel, key);
      }
    }
  }

  async function writeChanges(
    patch: DeltaPatch = {},
    writeOptions: {
      commit?: { route: ProviderShareDirectReceiptRoute; location?: ProviderShareDirectTaskLocation };
      forceBase?: boolean;
    } = {},
  ): Promise<void> {
    const map = await loadAsync();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const currentNow = now();
    const today = localDay(currentNow);
    let incompleteCleared = false;
    if (incompleteThroughDay && incompleteThroughDay < providerShareUsageRangeStart('7d', currentNow)!) {
      incompleteThroughDay = null;
      incompleteCleared = true;
    }
    for (const [id, at] of recentUsageIds) if (at < currentNow - USAGE_RETRY_DEDUP_MS) recentUsageIds.delete(id);
    const prunedRoutes = pruneExpiredDirectReceiptRoutes(currentNow);
    const { deletedRows, deletedStandby } = (writeOptions.forceBase || lastPrunedDay !== today || map.size > MAX_ROWS)
      ? prune(map)
      : { deletedRows: [] as string[], deletedStandby: [] as string[] };
    for (const key of deletedRows) dirtyRowKeys.add(key);
    for (const key of deletedStandby) dirtyStandbyKeys.add(key);
    const hadPruned = deletedRows.length > 0 || deletedStandby.length > 0 || prunedRoutes;

    // Snapshot and clear pending dirty usage tracking BEFORE awaiting disk I/O so
    // synchronous record() calls arriving mid-write accumulate into the NEXT batch.
    const hadDirty = dirty;
    const flushedRowKeys = new Set(dirtyRowKeys);
    const flushedStandbyKeys = new Set(dirtyStandbyKeys);
    const flushedRouteDelKeys = new Set(dirtyRouteDelKeys);
    const flushedLocationDelKeys = new Set(dirtyLocationDelKeys);
    const flushedUsageIds = new Map(dirtyUsageIds);
    const flushedIncomplete = dirtyIncomplete;
    dirty = false;
    dirtyRowKeys.clear();
    dirtyStandbyKeys.clear();
    dirtyRouteDelKeys.clear();
    dirtyLocationDelKeys.clear();
    dirtyUsageIds.clear();
    dirtyIncomplete = false;

    const baseScale = map.size + directTaskLocations.size + directCleanupTargets.size
      + standbyTotals.size + memberGenerations.size;
    let candidateDelta: DeltaState | null = null;
    let deltaBody: string | null = null;
    const canTryDelta = !writeOptions.forceBase
      && !cleanupPersistenceFailed
      && !migrationNeedsBaseCompaction
      && baseSnapshotId !== null
      && baseScale >= deltaMinBaseEntries;
    if (canTryDelta) {
      const nextDelta = cloneDeltaState(deltaState);
      applyPatchToDelta(
        nextDelta,
        patch,
        map,
        flushedRowKeys,
        flushedStandbyKeys,
        flushedRouteDelKeys,
        flushedLocationDelKeys,
        flushedUsageIds,
        flushedIncomplete || incompleteCleared,
      );
      if (deltaEntryCount(nextDelta) <= maxDeltaEntries) {
        const serialized = JSON.stringify(serializeDelta(baseSnapshotId!, nextDelta));
        if (Buffer.byteLength(serialized, 'utf8') <= maxDeltaBytes) {
          candidateDelta = nextDelta;
          deltaBody = serialized;
        }
      }
    }

    try {
      if (candidateDelta && deltaBody !== null) {
        await writeAtomicJsonFile(deltaPath, deltaBody, { mode: 0o600, activeTmpFiles });
        deltaState = candidateDelta;
        hadDeltaOnDisk = true;
        staleDeltaOnDisk = false;
        cleanupPersistenceFailed = false;
        void ensureStaleTmpCleaned();
        return;
      }

      // Base snapshot compaction: ensure full prune ran before publishing base image.
      if (lastPrunedDay !== today || map.size > MAX_ROWS) prune(map);
      // Synchronous lookups and receipts can see a commit only after the atomic replacement succeeds.
      const commit = writeOptions.commit;
      const receiptRoutes = commit
        ? new Map(directReceiptRoutes).set(directReceiptRouteKey(commit.route), commit.route) : directReceiptRoutes;
      const taskLocations = commit?.location
        ? new Map(directTaskLocations).set(directTaskLocationKey(commit.location), commit.location) : directTaskLocations;
      const nextSnapshotId = randomUUID();
      const body = JSON.stringify({
        version: FILE_VERSION,
        snapshotId: nextSnapshotId,
        rows: [...map.values()],
        recentUsageIds: [...recentUsageIds],
        directReceiptRoutes: [...receiptRoutes.values()],
        directCleanupTargets: [...directCleanupTargets.values()],
        standbyTotals: [...standbyTotals.values()],
        directTaskLocations: [...taskLocations.values()],
        memberGenerations: [...memberGenerations.values()],
        ...(incompleteThroughDay ? { incomplete: true, incompleteThroughDay } : {}),
      });
      await writeAtomicJsonFile(filePath, body, { mode: 0o600, activeTmpFiles });
      baseSnapshotId = nextSnapshotId;
      deltaState = emptyDeltaState();
      cleanupPersistenceFailed = false;
      migrationNeedsBaseCompaction = false;
      if (hadDeltaOnDisk || staleDeltaOnDisk) {
        await fsp.rm(deltaPath, { force: true }).catch(() => undefined);
        hadDeltaOnDisk = false;
        staleDeltaOnDisk = false;
      }
      void ensureStaleTmpCleaned();
    } catch (error) {
      // Restore unflushed dirty keys/IDs (including pruned tombstones) without clobbering
      // concurrent updates, and retry checkpoint so pruned records never reappear on restart.
      for (const key of flushedRowKeys) dirtyRowKeys.add(key);
      for (const key of flushedStandbyKeys) dirtyStandbyKeys.add(key);
      for (const key of flushedRouteDelKeys) dirtyRouteDelKeys.add(key);
      for (const key of flushedLocationDelKeys) dirtyLocationDelKeys.add(key);
      for (const [id, at] of flushedUsageIds) if (!dirtyUsageIds.has(id)) dirtyUsageIds.set(id, at);
      if (flushedIncomplete || incompleteCleared) dirtyIncomplete = true;
      if (hadDirty || hadPruned || incompleteCleared || dirty) scheduleFlush();
      throw error;
    }
  }

  function scheduleFlush(): void {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      writing = writing.then(() => dirty ? writeChanges() : undefined).catch(() => undefined);
    }, FLUSH_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
  }

  /** Include mutation AND rollback in the write queue, so another write cannot
   * persist a failed commit's tentative route/location before rollback runs. */
  function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const pending = writing.then(operation);
    writing = pending.then(() => undefined, () => undefined);
    return pending;
  }

  function clearDirectTaskLocation(task: ProviderShareDirectTaskIdentity, expectedGeneration: string): Promise<boolean> {
    return serializeMutation(async () => {
      await loadAsync();
      const key = directTaskLocationKey(task);
      const previous = directTaskLocations.get(key);
      if (!previous || previous.generation !== expectedGeneration) return false;
      directTaskLocations.delete(key);
      try { await writeChanges({ locationsDel: [key] }); }
      catch (error) { directTaskLocations.set(key, previous); throw error; }
      return true;
    });
  }

  function findDirectTaskLocation(task: ProviderShareDirectTaskIdentity): ProviderShareDirectTaskLocation | null {
    load();
    if (!memberGenerationReady(task)) return null;
    const location = directTaskLocations.get(directTaskLocationKey(task));
    return location ? { ...location } : null;
  }

  function memberGenerationReady(member: Pick<ProviderShareMemberGeneration,
    'ownerScope' | 'ownerDeviceId' | 'shareId' | 'memberId'>, joinedAt?: string): boolean {
    load();
    const saved = memberGenerations.get(memberGenerationKey(member));
    // Older files have no membership baseline. First authoritative snapshot adopts
    // it; it cannot reconstruct a deletion that predates this feature's first observation.
    if (!saved) return joinedAt === undefined;
    if (!saved.present || saved.pendingCleanup || (joinedAt !== undefined && saved.joinedAt !== joinedAt)) return false;
    for (const target of directCleanupTargets.values()) {
      if (target.ownerScope === member.ownerScope && target.shareId === member.shareId
        && target.memberId === member.memberId && target.pendingId) return false;
    }
    return true;
  }

  function markDirectCleanup(ownerScope: string, match: (target: ProviderShareDirectCleanupTarget) => boolean): CleanupMutation {
    let changed = false;
    const matched = new Set<string>();
    const cleanupTargetsSet: Array<[string, ProviderShareDirectCleanupTarget]> = [];
    const locationsDel: string[] = [];
    const routesSet: Array<[string, ProviderShareDirectReceiptRoute]> = [];
    for (const [key, target] of directCleanupTargets) {
      if (target.ownerScope !== ownerScope || !match(target)) continue;
      matched.add(key);
      if (target.pendingId || target.cleaned) continue;
      const updated = { ...target, pendingId: randomUUID() };
      directCleanupTargets.set(key, updated);
      cleanupTargetsSet.push([key, updated]);
      changed = true;
    }
    for (const [key, location] of directTaskLocations) {
      if (!matched.has(directCleanupKey({ ...location, cleanupEpoch: 0 }))) continue;
      directTaskLocations.delete(key);
      locationsDel.push(key);
      changed = true;
    }
    for (const [key, route] of directReceiptRoutes) {
      if (route.revokedAt !== undefined || !matched.has(directCleanupKey({ ...route, cleanupEpoch: 0 }))) continue;
      const updated = { ...route, revokedAt: now() };
      directReceiptRoutes.set(key, updated);
      routesSet.push([key, updated]);
      changed = true;
    }
    return { changed, cleanupTargetsSet, locationsDel, routesSet };
  }

  return {
    /** Asynchronously warm base + matching delta into memory off the main thread. */
    preload(): Promise<void> {
      return loadAsync().then(() => undefined);
    },
    /** Same member/provider only, today's local calendar date plus six preceding dates. */
    memberTokenSnapshot(shareIds: ReadonlySet<string>, providerId: string, memberId: string, at = now()) {
      const start = providerShareUsageRangeStart('7d', at)!;
      const end = localDay(at);
      const date = new Date(at);
      const totals = new Map<string, number>();
      let loaded: Map<string, ProviderShareUsageRow>;
      try { loaded = load(); }
      catch {
        // Usage remains unavailable, and unreadable cleanup/authorization state
        // must never be replaced with an empty ledger just to recover metering.
        return { available: false, windowStart: start, windowEnd: end,
          nextWindowAt: new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime(), models: [] };
      }
      for (const row of loaded.values()) {
        if (!shareIds.has(row.shareId) || row.memberId !== memberId || row.providerId !== providerId
          || row.day < start || row.day > end) continue;
        totals.set(row.model, (totals.get(row.model) ?? 0) + row.inputTokens + row.outputTokens);
      }
      return { available: !incompleteThroughDay || incompleteThroughDay < start, windowStart: start, windowEnd: end,
        nextWindowAt: new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime(),
        models: [...totals].map(([model, tokens]) => ({ model, tokens })) };
    },
    memberGenerationReady,
    /** Persist every observed member, including relay-only members, before admission.
     * Removal/reapproval is equality of server joinedAt, not client clock ordering. */
    async reconcileMemberGenerations(ownerScope: string, ownerDeviceId: string,
      shares: readonly { shareId: string; members: readonly { memberId: string; joinedAt: string }[] }[]): Promise<ProviderShareMemberGeneration[]> {
      return serializeMutation(async () => {
        await loadAsync();
        const next = new Map<string, ProviderShareMemberGeneration>();
        for (const share of shares) for (const member of share.members) {
          const parsed = parseMemberGeneration({ ownerScope, ownerDeviceId, shareId: share.shareId,
            memberId: member.memberId, joinedAt: member.joinedAt, present: true, pendingCleanup: false });
          if (!parsed) throw new Error('Invalid provider share membership generation');
          next.set(memberGenerationKey(parsed), parsed);
        }
        const added = [...next.keys()].filter((key) => !memberGenerations.has(key)).length;
        if (added > 0 && memberGenerations.size + added > MAX_DIRECT_TASK_LOCATIONS) {
          throw new Error('Provider share membership ledger is full');
        }
        let changed = false;
        const memberGenerationsSet: Array<[string, ProviderShareMemberGeneration]> = [];
        const cleanupTargetsSet: Array<[string, ProviderShareDirectCleanupTarget]> = [];
        const locationsDel: string[] = [];
        const routesSet: Array<[string, ProviderShareDirectReceiptRoute]> = [];
        for (const [key, previous] of memberGenerations) {
          if (previous.ownerScope !== ownerScope || previous.ownerDeviceId !== ownerDeviceId) continue;
          const incoming = next.get(key);
          if ((!incoming && previous.present) || (incoming && (!previous.present || previous.joinedAt !== incoming.joinedAt))) {
            const updated = { ...previous, ...(incoming ? { joinedAt: incoming.joinedAt } : {}),
              present: !!incoming, pendingCleanup: true };
            memberGenerations.set(key, updated);
            memberGenerationsSet.push([key, updated]);
            const cleanup = markDirectCleanup(ownerScope, (target) => target.shareId === previous.shareId && target.memberId === previous.memberId);
            cleanupTargetsSet.push(...cleanup.cleanupTargetsSet);
            locationsDel.push(...cleanup.locationsDel);
            routesSet.push(...cleanup.routesSet);
            changed = true;
          }
          next.delete(key);
        }
        for (const [key, member] of next) {
          memberGenerations.set(key, member);
          memberGenerationsSet.push([key, member]);
          changed = true;
        }
        if (changed || cleanupPersistenceFailed) {
          try {
            await writeChanges(
              { memberGenerationsSet, cleanupTargetsSet, locationsDel, routesSet },
              { forceBase: cleanupPersistenceFailed },
            );
          } catch (error) { cleanupPersistenceFailed = true; throw error; }
        }
        return this.listPendingMemberCleanup(ownerScope, ownerDeviceId);
      });
    },
    listPendingMemberCleanup(ownerScope: string, ownerDeviceId: string): ProviderShareMemberGeneration[] {
      load();
      return [...memberGenerations.values()].filter((member) => member.ownerScope === ownerScope
        && member.ownerDeviceId === ownerDeviceId && member.pendingCleanup)
        .map((member) => ({ ...member, ...(member.cleanupScopes ? { cleanupScopes: member.cleanupScopes.map((scope) => ({ ...scope })) } : {}) }));
    },
    async rememberMemberCleanupScopes(member: ProviderShareMemberGeneration,
      scopes: NonNullable<ProviderShareMemberGeneration['cleanupScopes']>): Promise<void> {
      return serializeMutation(async () => {
        await loadAsync();
        const key = memberGenerationKey(member);
        const current = memberGenerations.get(key);
        if (!current?.pendingCleanup || current.joinedAt !== member.joinedAt || current.present !== member.present) {
          throw new Error('Provider share membership changed during cleanup');
        }
        const combined = [...new Map([...(current.cleanupScopes ?? []), ...scopes].map((scope) =>
          [JSON.stringify([scope.controller, scope.relay]), scope])).values()];
        const updated = parseMemberGeneration({ ...current, cleanupScopes: combined });
        if (!updated) throw new Error('Invalid provider share cleanup scope');
        memberGenerations.set(key, updated);
        try {
          await writeChanges({ memberGenerationsSet: [[key, updated]] }, { forceBase: cleanupPersistenceFailed });
        } catch (error) { cleanupPersistenceFailed = true; throw error; }
      });
    },
    async acknowledgeMemberCleanup(member: ProviderShareMemberGeneration): Promise<void> {
      return serializeMutation(async () => {
        await loadAsync();
        const key = memberGenerationKey(member);
        const current = memberGenerations.get(key);
        if (!current?.pendingCleanup || current.joinedAt !== member.joinedAt || current.present !== member.present) return;
        const updated = { ...current, pendingCleanup: false, cleanupScopes: undefined };
        memberGenerations.set(key, updated);
        try { await writeChanges({ memberGenerationsSet: [[key, updated]] }); }
        catch (error) { memberGenerations.set(key, current); throw error; }
      });
    },
    /** Exact scoped lookup; returning a location never authorizes resume/fork/image access. */
    getDirectTaskLocation(ownerScope: string, ownerDeviceId: string, shareId: string,
      memberId: string, guestDeviceId: string, sessionId: string): ProviderShareDirectTaskLocation | null {
      return findDirectTaskLocation({ ownerScope, ownerDeviceId, shareId, memberId, guestDeviceId, sessionId });
    },
    /** Object-identity form of getDirectTaskLocation for callers already holding the complete scope. */
    findDirectTaskLocation,
    /** Explicit task removal; stale generations cannot erase a newer assignment. */
    clearDirectTaskLocation,
    /** Call after accepting a move to the legacy relay path, not when merely revoking a lease. */
    markDirectTaskRelayed: clearDirectTaskLocation,
    /** Mark deleted members durably before attempting O→M cleanup. Repeats keep the same pending ID. */
    async enqueueDirectCleanup(ownerScope: string,
      match: (target: ProviderShareDirectCleanupTarget) => boolean): Promise<void> {
      return serializeMutation(async () => {
        await loadAsync();
        const cleanup = markDirectCleanup(ownerScope, match);
        if (cleanup.changed || cleanupPersistenceFailed) {
          try {
            await writeChanges(
              {
                cleanupTargetsSet: cleanup.cleanupTargetsSet,
                locationsDel: cleanup.locationsDel,
                routesSet: cleanup.routesSet,
              },
              { forceBase: cleanupPersistenceFailed },
            );
          } catch (error) { cleanupPersistenceFailed = true; throw error; }
        }
      });
    },
    pendingDirectCleanupFor(ownerScope: string, target: Pick<ProviderShareDirectCleanupTarget,
      'shareId' | 'memberId' | 'guestDeviceId' | 'executorDeviceId'>):
      (ProviderShareDirectCleanupTarget & { pendingId: string }) | null {
      load();
      const row = directCleanupTargets.get(directCleanupKey({ ...target, ownerScope, cleanupEpoch: 0 }));
      return row?.pendingId ? { ...row, pendingId: row.pendingId } : null;
    },
    listPendingDirectCleanup(ownerScope: string, limit = 32, offset = 0): ProviderShareDirectCleanupTarget[] {
      load();
      const pending = [...directCleanupTargets.values()]
        .filter((target) => target.ownerScope === ownerScope && target.pendingId);
      return Array.from({ length: Math.min(pending.length, Math.max(0, Math.min(32, limit))) }, (_, index) =>
        ({ ...pending[(offset + index) % pending.length]! }));
    },
    async acknowledgeDirectCleanup(target: ProviderShareDirectCleanupTarget): Promise<void> {
      return serializeMutation(async () => {
        await loadAsync();
        const key = directCleanupKey(target);
        const current = directCleanupTargets.get(key);
        if (!current?.pendingId || current.pendingId !== target.pendingId) return;
        const updated = { ...current, pendingId: undefined, cleaned: true };
        directCleanupTargets.set(key, updated);
        try { await writeChanges({ cleanupTargetsSet: [[key, updated]] }); }
        catch (error) {
          if (directCleanupTargets.get(key) === updated) directCleanupTargets.set(key, current);
          throw error;
        }
      });
    },
    /** Active assignments only; delayed receipt acceptance uses the independent grace window. */
    listActiveDirectReceiptRoutes(ownerScope: string): ProviderShareDirectReceiptRoute[] {
      load();
      return [...directReceiptRoutes.values()]
        .filter((route) => route.ownerScope === ownerScope && route.expiresAt > now()
          && route.revokedAt === undefined)
        .map((route) => ({ ...route }));
    },
    async markDirectReceiptRouteRevoked(input: ProviderShareDirectReceiptRoute): Promise<void> {
      return serializeMutation(async () => {
        await loadAsync();
        const route = directReceiptRoutes.get(directReceiptRouteKey(input));
        if (!route || route.revokedAt !== undefined) return;
        const key = directReceiptRouteKey(route);
        const updated = { ...route, revokedAt: now() };
        directReceiptRoutes.set(key, updated);
        try { await writeChanges({ routesSet: [[key, updated]] }); }
        catch (error) {
          if (directReceiptRoutes.get(key) === updated) directReceiptRoutes.set(key, route);
          throw error;
        }
      });
    },
    async registerDirectReceiptRoute(input: ProviderShareDirectReceiptRoute): Promise<number> {
      return serializeMutation(async () => {
        const route = parseDirectReceiptRoute(input);
        if (!route || route.expiresAt <= now()) throw new Error('Invalid direct receipt route');
        await loadAsync();
        if (!memberGenerationReady(route, route.memberJoinedAt)) throw new Error('Provider share member cleanup is pending');
        if (!route.standbyOnly && !directTaskLocations.has(directTaskLocationKey(route)) && directTaskLocations.size >= MAX_DIRECT_TASK_LOCATIONS) {
          throw new Error('Direct task location ledger is full');
        }
        pruneExpiredDirectReceiptRoutes(now());
        const key = directReceiptRouteKey(route);
        if (directReceiptRoutes.get(key)?.revokedAt !== undefined) {
          throw new Error('Direct receipt route was revoked');
        }
        if (!directReceiptRoutes.has(key) && directReceiptRoutes.size >= MAX_DIRECT_RECEIPT_ROUTES) {
          throw new Error('Direct receipt route ledger is full');
        }
        const cleanupTarget = parseDirectCleanupTarget(route)!;
        const cleanupKey = directCleanupKey(cleanupTarget);
        const previousTarget = directCleanupTargets.get(cleanupKey);
        if (!previousTarget && directCleanupTargets.size >= MAX_DIRECT_CLEANUP_TARGETS) {
          throw new Error('Direct guest cleanup ledger is full');
        }
        if (previousTarget?.pendingId) throw new Error('Direct guest cleanup is still pending');
        if (cleanupPersistenceFailed) await writeChanges({}, { forceBase: true });
        const previousRoute = directReceiptRoutes.get(key);
        const cleanupEpoch = (previousTarget?.cleanupEpoch ?? 0) + 1;
        const nextRoute = { ...route, createdAt: previousRoute?.createdAt ?? now(), committedAt: previousRoute?.committedAt };
        const nextTarget = { ...cleanupTarget, cleanupEpoch };
        directReceiptRoutes.set(key, nextRoute);
        directCleanupTargets.set(cleanupKey, nextTarget);
        try {
          await writeChanges({
            routesSet: [[key, nextRoute]],
            cleanupTargetsSet: [[cleanupKey, nextTarget]],
          });
        } catch (error) {
          if (directReceiptRoutes.get(key) === nextRoute) {
            if (previousRoute) directReceiptRoutes.set(key, previousRoute);
            else directReceiptRoutes.delete(key);
          }
          if (directCleanupTargets.get(cleanupKey) === nextTarget) {
            if (previousTarget) directCleanupTargets.set(cleanupKey, previousTarget);
            else directCleanupTargets.delete(cleanupKey);
          }
          throw error;
        }
        return cleanupEpoch;
      });
    },
    async commitDirectReceiptRoute(input: ProviderShareDirectReceiptRoute): Promise<void> {
      return serializeMutation(async () => {
        await loadAsync();
        const key = directReceiptRouteKey(input);
        const route = directReceiptRoutes.get(key);
        if (!route || route.revokedAt !== undefined || route.expiresAt <= now()) {
          throw new Error('Direct receipt route cannot be committed');
        }
        if (!memberGenerationReady(route, route.memberJoinedAt)) throw new Error('Provider share member cleanup is pending');
        // Retried commits cannot overwrite a newer model, or resurrect a location
        // explicitly cleared when G moved to the relay path.
        if (route.committedAt !== undefined) return;
        const locationKey = directTaskLocationKey(route);
        const previousLocation = directTaskLocations.get(locationKey);
        if (!route.standbyOnly && !previousLocation && directTaskLocations.size >= MAX_DIRECT_TASK_LOCATIONS) {
          throw new Error('Direct task location ledger is full');
        }
        const updated = { ...route, committedAt: now() };
        const location = updated.standbyOnly ? undefined : parseDirectTaskLocation(updated)!;
        await writeChanges(
          {
            routesSet: [[key, updated]],
            ...(location ? { locationsSet: [[locationKey, location]] } : {}),
          },
          { commit: { route: updated, location } },
        );
        directReceiptRoutes.set(key, updated);
        if (location) directTaskLocations.set(locationKey, location);
      });
    },
    async recordDirectReceipt(ownerScope: string, ownerDeviceId: string, executorDeviceId: string,
      receipt: ProviderShareDirectReceipt): Promise<boolean> {
      await loadAsync();
      // Accepted replays need no new mutation or write. New receipts wait for transactions
      // including rollback, so a failed standby import cannot erase acknowledged counters.
      if (!recentUsageIds.has(receipt.usageId)) await writing;
      let route: ProviderShareDirectReceiptRoute | undefined;
      for (const saved of directReceiptRoutes.values()) {
        if (saved.ownerScope === ownerScope
          && saved.ownerDeviceId === ownerDeviceId && saved.executorDeviceId === executorDeviceId
          && saved.shareId === receipt.shareId && saved.memberId === receipt.memberId
          && saved.guestDeviceId === receipt.guestDeviceId && saved.sessionId === receipt.sessionId
          && saved.generation === receipt.generation
          && saved.agentKind === receipt.agentKind
          && saved.committedAt !== undefined
          && saved.expiresAt + DIRECT_RECEIPT_GRACE_MS > now()) {
          route = saved;
          break;
        }
      }
      if (!route || !UUID_RE.test(receipt.usageId)
        || receipt.samples.length === 0 || receipt.samples.length > 64
        || receipt.samples.some((sample) => !sample.model || sample.model.length > 512
          || COUNTERS.some((field) => !isCount(sample[field]) || sample[field] > 1e15))) {
        throw new Error('REMOTE_AGENT_INVALID');
      }
      const recorded = this.recordOnce(receipt.usageId, route.shareId, route.memberId, {
        kind: route.agentKind, providerId: route.providerId, memberKey: route.memberKey,
        samples: receipt.samples,
      });
      return recorded;
    },
    /** Cumulative cloud counters and their watermarks commit in the same ledger image. */
    importStandbyTotal(shareId: string, total: StandbyUsageTotal): Promise<void> {
      return serializeMutation(async () => {
        const map = await loadAsync();
        const cutoff = localDay(now() - RETAIN_DAYS * 86_400_000);
        if (total.day < cutoff) return;
        if (!/^[a-f0-9]{64}$/.test(total.id) || !Number.isSafeInteger(total.sequence) || total.sequence < 1
          || !total.totals || COUNTERS.some(field => !isCount(total.totals[field]))) throw new Error('Invalid standby usage');
        const old = standbyTotals.get(total.id);
        if (old && old.sequence >= total.sequence) return;
        if (old && COUNTERS.some(field => old.totals[field] > total.totals[field])) throw new Error('Standby usage decreased');
        const identity = { day: total.day, shareId, memberId: total.memberId, kind: total.kind, providerId: total.providerId, model: total.model };
        const key = keyOf(identity);
        const previous = map.get(key);
        const row = structuredClone(previous ?? { ...identity, ...emptyCounters(), lastAt: now() });
        const delta = Object.fromEntries(COUNTERS.map(field => [field, total.totals[field] - (old?.totals[field] ?? 0)])) as Counters;
        addCounters(row, delta);
        if (total.memberKey && MEMBER_KEY.test(total.memberKey)) {
          row.byMember ??= {};
          if (row.byMember[total.memberKey]) addCounters(row.byMember[total.memberKey], delta);
          else if (Object.keys(row.byMember).length < MAX_MEMBERS_PER_ROW) row.byMember[total.memberKey] = { ...delta };
        }
        row.lastAt = Math.max(row.lastAt, Date.parse(total.day));
        const clonedTotal = structuredClone(total);
        map.set(key, row);
        standbyTotals.set(total.id, clonedTotal);
        try { await writeChanges({ rowsSet: [[key, row]], standbySet: [[total.id, clonedTotal]] }); }
        catch (error) {
          if (previous) map.set(key, previous); else map.delete(key);
          if (old) standbyTotals.set(total.id, old); else standbyTotals.delete(total.id);
          throw error;
        }
      });
    },
    /** Idempotent in memory; counters and IDs survive restart after the next checkpoint. */
    recordOnce(usageId: string, shareId: string, memberId: string,
      usage: { kind: string; providerId: string | null; memberKey: string; samples: readonly GuestUsageSample[] }): boolean {
      load();
      if (recentUsageIds.has(usageId)) return false;
      const at = now();
      for (const [id, recordedAt] of recentUsageIds) if (recordedAt < at - USAGE_RETRY_DEDUP_MS) recentUsageIds.delete(id);
      // Never evict an ID that M can still retry: reject new receipts until
      // space returns, rather than silently counting a replay twice.
      if (recentUsageIds.size >= MAX_RECENT_USAGE_IDS) throw new Error('REMOTE_AGENT_BUSY');
      this.record(shareId, memberId, usage);
      recentUsageIds.set(usageId, at);
      dirtyUsageIds.set(usageId, at);
      return true;
    },
    /** memberKey：这一轮在哪台组内电脑运行(本机为 `local`)。 */
    record(
      shareId: string,
      memberId: string,
      usage: { kind: string; providerId: string | null; memberKey: string; samples: readonly GuestUsageSample[] },
    ): void {
      const map = load();
      const at = now();
      const day = localDay(at);
      const memberKey = MEMBER_KEY.test(usage.memberKey) ? usage.memberKey : null;
      for (const sample of usage.samples) {
        const identity = { day, shareId, memberId, kind: usage.kind, providerId: usage.providerId, model: sample.model };
        const key = keyOf(identity);
        const row = map.get(key) ?? { ...identity, ...emptyCounters(), lastAt: at };
        const counters: Counters = {
          turns: sample.turns,
          inputTokens: sample.inputTokens,
          outputTokens: sample.outputTokens,
          cacheReadTokens: sample.cacheReadTokens,
          cacheCreateTokens: sample.cacheCreateTokens,
          sdkCostUsd: sample.sdkCostUsd,
        };
        addCounters(row, counters);
        if (memberKey) {
          row.byMember ??= Object.create(null) as Record<string, Counters>;
          const member = row.byMember[memberKey];
          if (member) addCounters(member, counters);
          else if (Object.keys(row.byMember).length < MAX_MEMBERS_PER_ROW) {
            row.byMember[memberKey] = { ...counters };
          }
          // 已有电脑继续累计；容量满时新电脑只加行合计，查询按没区分电脑返回，不挤掉已存的分布。
        }
        row.lastAt = at;
        map.set(key, row);
        dirtyRowKeys.add(key);
      }
      scheduleFlush();
    },

    /**
     * 按受邀者汇总(只含 shareIds 里的分享)，每人按(Agent、供应商、模型、组内电脑)分行；合计比各台之和多出来的
     * 部分记为没区分电脑。最近使用时间不受时间段限制。
     */
    query(shareIds: ReadonlySet<string>, range: ProviderShareUsageRange): ProviderShareMemberUsage[] {
      const start = providerShareUsageRangeStart(range, now());
      const members = new Map<string, ProviderShareMemberUsage>();
      for (const row of load().values()) {
        if (!shareIds.has(row.shareId)) continue;
        const memberKey = JSON.stringify([row.shareId, row.memberId]);
        const member = members.get(memberKey) ?? { shareId: row.shareId, memberId: row.memberId, lastUsedAt: null, models: [] };
        members.set(memberKey, member);
        member.lastUsedAt = Math.max(member.lastUsedAt ?? 0, row.lastAt);
        if (start && row.day < start) continue;
        for (const [key, counters] of splitByMember(row)) {
          const model = member.models.find(
            (item) => item.model === row.model && item.kind === row.kind && item.providerId === row.providerId
              && item.memberKey === key,
          );
          if (model) addCounters(model, counters);
          else member.models.push({ kind: row.kind, providerId: row.providerId, memberKey: key, model: row.model, ...counters });
        }
      }
      for (const member of members.values()) member.models.sort((a, b) => b.turns - a.turns || a.model.localeCompare(b.model));
      return [...members.values()];
    },

    /**
     * 按受邀者、按天的明细(只含 shareIds 里的分享)：「用量」块在界面上按时间段、组内电脑筛选。
     * 每天按(Agent、供应商、模型、组内电脑)分行，组内电脑的拆法与 query 相同；新的日子在前。
     */
    history(shareIds: ReadonlySet<string>, options: ProviderShareUsageHistoryOptions = {}): ProviderShareMemberDailyUsage[] {
      const members = new Map<string, ProviderShareMemberDailyUsage>();
      const maxRows = options.maxRows === undefined
        ? Number.POSITIVE_INFINITY
        : Number.isFinite(options.maxRows) ? Math.max(0, Math.floor(options.maxRows)) : 0;
      let expandedRows = 0;
      const sourceRows = [...load().values()]
        .filter((row) => shareIds.has(row.shareId)
          && (!options.memberKeys || options.memberKeys.has(JSON.stringify([row.shareId, row.memberId]))))
        .sort((a, b) => b.day.localeCompare(a.day) || b.lastAt - a.lastAt);
      const lastUsedAt = new Map<string, number>();
      for (const row of sourceRows) {
        const key = JSON.stringify([row.shareId, row.memberId]);
        lastUsedAt.set(key, Math.max(lastUsedAt.get(key) ?? 0, row.lastAt));
      }
      for (const row of sourceRows) {
        if (expandedRows >= maxRows) break;
        const memberKey = JSON.stringify([row.shareId, row.memberId]);
        const member = members.get(memberKey) ?? {
          shareId: row.shareId,
          memberId: row.memberId,
          lastUsedAt: lastUsedAt.get(memberKey) ?? null,
          days: [],
        };
        members.set(memberKey, member);
        const parts = splitByMember(row);
        for (const [key, counters] of parts) {
          if (expandedRows >= maxRows) break;
          member.days.push({ day: row.day, kind: row.kind, providerId: row.providerId, memberKey: key, model: row.model, ...counters });
          expandedRows++;
        }
      }
      // 保留只有较早记录、因预算未展开到的成员，供管理页显示其最近使用时间。
      for (const [memberKey, latest] of lastUsedAt) {
        if (members.has(memberKey)) continue;
        const [shareId, memberId] = JSON.parse(memberKey) as [string, string];
        members.set(memberKey, { shareId, memberId, lastUsedAt: latest, days: [] });
      }
      for (const member of members.values()) {
        member.days.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.turns - a.turns));
      }
      return [...members.values()];
    },

    async flush(): Promise<void> {
      await loadAsync();
      // The returned operation rejects on disk failure; the queue remains usable for retry.
      await serializeMutation(async () => {
        if (dirty || hasDelta() || cleanupPersistenceFailed || staleDeltaOnDisk
          || migrationNeedsBaseCompaction || dirtyRouteDelKeys.size > 0 || dirtyLocationDelKeys.size > 0) {
          await writeChanges({}, { forceBase: true });
        }
      });
      await ensureStaleTmpCleaned();
    },
  };
}

export type ProviderShareUsageStore = ReturnType<typeof createProviderShareUsageStore>;

let store: ProviderShareUsageStore | null = null;

export function installProviderShareUsageStore(userDataDir: string): ProviderShareUsageStore {
  if (!store) {
    store = createProviderShareUsageStore(path.join(userDataDir, 'remote-agent', 'provider-share-usage.json'));
    // Preload base + matching delta sidecar asynchronously off the main thread at startup.
    void store.preload().catch(() => undefined);
  }
  return store;
}

export function getProviderShareUsageStore(): ProviderShareUsageStore | null {
  return store;
}

/** Await after producers stop, before the normal quit/owner-disposal path closes storage. */
export async function flushProviderShareUsageStore(): Promise<void> {
  await store?.flush();
}
