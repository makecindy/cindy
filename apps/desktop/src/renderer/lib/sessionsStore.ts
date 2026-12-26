import type { CreationPreview } from '@/features/device-link/remoteProjectsStore';
import { isOrdinaryTaskListSession } from '../../shared/sessionSource';
import { applySessionRebalancePreferencePatch } from '@/features/provider-group/sessionRebalanceCache';
import { emitTaskTagCatalog } from '@/features/task-tags/taskTagEvents';
import { clearWorkerTeamDraftMemory, workerTeamDraftScope } from '@/features/cc-agent/workerTeamDraftMemory';
import { normalizeTaskTags, reconcileTaskTags } from '@cindy/maker-shared';
import { reconcileSessionListIdentity } from './reconcileSessionIdentity';
import {
  clearSilentTurnArchivePending,
  markSilentTurnArchivePending,
} from './silencedSessionDoneStore';

import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import type { ListStatusFilter } from '@/lib/sessionService';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import {
  DEFAULT_DRAFT_SESSION_TITLE,
  isDefaultDraftSessionTitle,
} from '@cindy/maker-shared/session-title';

import {
  onAutoTitlePreview,
  onAutoTitlePreviewCleared,
  onPatch,
  onRefresh,
} from '@/lib/sessionsBus';
import {
  getDataOwnerGeneration,
  isDataOwnerIdCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';

const DEFAULT_LIMIT = 1000;
const log = createLogger('sessionsStore');
const startupPerfLog = createLogger('perf/startup');
const initialFetchLogged = new Set<ListStatusFilter>();

let titleIndex: Map<string, string> | null = null;

class SessionBucketCache extends Map<ListStatusFilter, Session[]> {
  override set(filter: ListStatusFilter, sessions: Session[]): this {
    titleIndex = null;
    return super.set(filter, sessions);
  }
  setPreservingTitleIndex(filter: ListStatusFilter, sessions: Session[]): this {
    return super.set(filter, sessions);
  }
  override delete(filter: ListStatusFilter): boolean {
    titleIndex = null;
    return super.delete(filter);
  }
  override clear(): void {
    titleIndex = null;
    super.clear();
  }
}

const cache = new SessionBucketCache();
interface FilterRequest {
  startedAt: number;
  pinSummaryRevisionAtStart: number;
  spendRevisionAtStart: number;
  titleRevisionAtStart: number;
  statusRevisionAtStart: number;
  statusRowRevisionAtStart: number;
  fromNotification: boolean;
  promise: Promise<void>;
  resolve: (replacement?: PromiseLike<void>) => void;
  reject: (reason: unknown) => void;
}
const inflight = new Map<ListStatusFilter, FilterRequest>();
const hookSubscriberCounts = new Map<ListStatusFilter, number>();
const hookManagedFilters = new Set<ListStatusFilter>();
const lastNotificationRefreshCompletedAt = new Map<ListStatusFilter, number>();
const consecutiveNotificationRefreshes = new Map<ListStatusFilter, number>();
const trailingRefreshTimers = new Map<ListStatusFilter, ReturnType<typeof setTimeout>>();
type WorkspacePatch = Partial<Pick<Session, 'workingDir' | 'projectDir' | 'workspaceKind'>>;
const workspacePatchesByRequest = new WeakMap<FilterRequest, Map<string, WorkspacePatch>>();
const createdSessionsByRequest = new WeakMap<FilterRequest, Map<string, Session>>();
const hiddenSessionIds = new Set<string>();

function recordWorkspacePatch(id: string, patch: WorkspacePatch): void {
  const { workingDir, projectDir, workspaceKind } = patch;
  if (workingDir === undefined && projectDir === undefined && workspaceKind === undefined) return;
  for (const request of inflight.values()) {
    let pending = workspacePatchesByRequest.get(request);
    if (!pending) {
      pending = new Map();
      workspacePatchesByRequest.set(request, pending);
    }
    pending.set(id, {
      ...pending.get(id),
      ...(workingDir !== undefined ? { workingDir } : {}),
      ...(projectDir !== undefined ? { projectDir } : {}),
      ...(workspaceKind !== undefined ? { workspaceKind } : {}),
    });
  }
}

function applyPendingWorkspacePatches(rows: Session[], request: FilterRequest): Session[] {
  const pending = workspacePatchesByRequest.get(request);
  if (!pending) return rows;
  return rows.map((row) => {
    const patch = pending.get(row.id);
    return patch ? mergeSession(row, patch) : row;
  });
}

function recordCreatedSession(session: Session): void {
  for (const [filter, request] of inflight) {
    if (filter === 'archived') continue;
    const created = createdSessionsByRequest.get(request) ?? new Map<string, Session>();
    created.set(session.id, session);
    createdSessionsByRequest.set(request, created);
  }
}

function patchCreatedSession(id: string, patch: Partial<Session>): void {
  for (const request of inflight.values()) {
    const created = createdSessionsByRequest.get(request);
    const session = created?.get(id);
    if (session) created?.set(id, mergeSession(session, patch));
  }
}

function restoreCreatedSessions(
  rows: Session[],
  request: FilterRequest,
  filter: ListStatusFilter,
): Session[] {
  const created = createdSessionsByRequest.get(request);
  if (!created?.size) return rows;
  const listed = new Set(rows.map((row) => row.id));
  const missing = [...created.values()]
    .reverse()
    .map((session) => sessionsStore.findById(session.id) ?? applyAutoTitlePreviews([session])[0])
    .filter((session) => !listed.has(session.id) && belongsInFilter(session.status, filter));
  return missing.length ? [...missing, ...rows] : rows;
}

function withoutHiddenSessions(list: Session[]): Session[] {
  if (hiddenSessionIds.size === 0) return list;
  const next = list.filter((session) => !hiddenSessionIds.has(session.id));
  return next.length === list.length ? list : next;
}
interface SessionSpendOverride {
  revision: number;
  totalCostUsd?: number;
  totalCostUsdIsApproximate?: boolean;
  totalMoney?: NonNullable<Session['totalMoney']>;
}

function sameMoney(
  a: Session['totalMoney'],
  b: Session['totalMoney'],
): boolean {
  if (!a || !b) return a === b;
  return (
    a.amount === b.amount &&
    a.currency === b.currency &&
    a.approximate === b.approximate &&
    a.kind === b.kind
  );
}

const sessionSpendOverrides = new Map<string, SessionSpendOverride>();
let sessionSpendRevision = 0;
type StoreChange = 'updated' | 'reset';

const subs = new Set<(change: StoreChange) => void>();
type SessionPatchListener = (id: string, patch: Partial<Session>, row: Session | null) => void;
const patchSubs = new Set<SessionPatchListener>();

function notify(change: StoreChange = 'updated'): void {
  subs.forEach((fn) => fn(change));
}

function normalizeUpdatedAtValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return undefined;
}

function sanitizeSessionPatch(patch: Partial<Session>): Partial<Session> {
  if (!Object.prototype.hasOwnProperty.call(patch, 'updatedAt')) return patch;
  const raw = (patch as Record<string, unknown>).updatedAt;
  if (typeof raw === 'string') return patch;
  const normalized = normalizeUpdatedAtValue(raw);
  const next = { ...patch };
  if (normalized !== undefined) next.updatedAt = normalized;
  else delete next.updatedAt;
  return next;
}

function mergeSession(prev: Session, rawPatch: Partial<Session>): Session {
  const patch = sanitizeSessionPatch(rawPatch);
  const next: Session = { ...prev, ...patch };
  if (patch._count) {
    next._count = { ...prev._count, ...patch._count };
  }
  return next;
}

function mergeSessionPatch(
  prev: Partial<Session>,
  rawPatch: Partial<Session>,
): Partial<Session> {
  const patch = sanitizeSessionPatch(rawPatch);
  const next = { ...prev, ...patch };
  if (patch._count) {
    next._count = { ...prev._count, ...patch._count };
  }
  return next;
}

const autoTitlePreviews = new Map<string, string>();

function applyAutoTitlePreviews(list: Session[]): Session[] {
  if (autoTitlePreviews.size === 0) return list;
  let changed = false;
  const next = list.map((session) => {
    const preview = autoTitlePreviews.get(session.id);
    if (!preview) return session;
    if (!isDefaultDraftSessionTitle(session.title)) {
      autoTitlePreviews.delete(session.id);
      return session;
    }
    if (session.title === preview) return session;
    changed = true;
    return mergeSession(session, { title: preview });
  });
  return changed ? next : list;
}

interface SessionTitleOverride {
  revision: number;
  title: string;
}

const sessionTitleOverrides = new Map<string, SessionTitleOverride>();
let sessionTitleRevision = 0;

interface SessionPinSummaryOverride {
  pinnedAt?: { revision: number; value: Session['pinnedAt'] };
  summary?: { revision: number; value: string | null };
}

const sessionPinSummaryOverrides = new Map<string, SessionPinSummaryOverride>();
let sessionPinSummaryRevision = 0;

interface SessionStatusOverride {
  revision: number;
  rowRevision: number;
  patch: Partial<Session>;
  session: Session | null;
}

const sessionStatusOverrides = new Map<string, SessionStatusOverride>();
let sessionStatusRevision = 0;
let sessionStatusRowRevision = 0;

function filterStatusOverridePatch(
  sessionId: string,
  patch: Partial<Session>,
  afterPinSummaryRevision: number,
): Partial<Session> {
  const pinSummaryOverride = sessionPinSummaryOverrides.get(sessionId);
  if (!pinSummaryOverride) return patch;
  const next = { ...patch };
  const pending = pendingStatusTransitions.get(sessionId);
  const hasPendingPin = pending && !pending.hasSucceeded && 'pinnedAt' in pending.rollbackPatch;
  if (
    next.pinnedAt !== undefined &&
    pinSummaryOverride.pinnedAt &&
    pinSummaryOverride.pinnedAt.revision <= afterPinSummaryRevision &&
    !hasPendingPin
  ) {
    delete next.pinnedAt;
  }
  if (
    next.summary !== undefined &&
    pinSummaryOverride.summary &&
    pinSummaryOverride.summary.revision <= afterPinSummaryRevision
  ) {
    delete next.summary;
  }
  return next;
}

export interface SessionStatusTransitionToken {
  sessionId: string;
  token: number;
}

interface StatusBucketSnapshot {
  tailBefore: Session | null;
  evictedByOptimisticInsert: Session | null;
}

interface PendingStatusTransition {
  tokens: Set<number>;
  optimisticStatus: Session['status'];
  optimisticRevision: number;
  hasSucceeded: boolean;
  rollbackPatch: Partial<Session>;
  sourceSession: Session | null;
  concurrentAuthoritativePatch: Partial<Session>;
  titleRevisionAtStart: number;
  spendRevisionAtStart: number;
  buckets: Map<ListStatusFilter, StatusBucketSnapshot>;
  vacatedFullBuckets: Set<ListStatusFilter>;
}

const pendingStatusTransitions = new Map<string, PendingStatusTransition>();
const pendingStatusTransitionWaiters = new Map<string, Set<() => void>>();
let statusTransitionToken = 0;
let statusTransitionGeneration = 0;

function clearPendingStatusTransition(
  sessionId: string,
  pending: PendingStatusTransition,
): void {
  if (pendingStatusTransitions.get(sessionId) !== pending) return;
  pendingStatusTransitions.delete(sessionId);
  const waiters = pendingStatusTransitionWaiters.get(sessionId);
  pendingStatusTransitionWaiters.delete(sessionId);
  waiters?.forEach((resolve) => resolve());
}

const NOTIFICATION_REFRESH_COALESCE_MAX_AGE_MS = 2_000;
const NOTIFICATION_REFRESH_COOLDOWN_MS = 400;

const trailingFilterRefreshes = new Map<ListStatusFilter, (() => boolean) | undefined>();

function cancelTrailingRefreshTimer(filter: ListStatusFilter): void {
  const timer = trailingRefreshTimers.get(filter);
  if (timer !== undefined) {
    clearTimeout(timer);
    trailingRefreshTimers.delete(filter);
  }
}

function clearAllTrailingRefreshTimers(): void {
  for (const timer of trailingRefreshTimers.values()) {
    clearTimeout(timer);
  }
  trailingRefreshTimers.clear();
}

function isUnobservedHookBucket(filter: ListStatusFilter): boolean {
  return hookManagedFilters.has(filter) && (hookSubscriberCounts.get(filter) ?? 0) === 0;
}

function evictUnobservedHookBucket(filter: ListStatusFilter): boolean {
  if (!isUnobservedHookBucket(filter) || inflight.has(filter)) return false;
  cancelTrailingRefreshTimer(filter);
  trailingFilterRefreshes.delete(filter);
  lastNotificationRefreshCompletedAt.delete(filter);
  consecutiveNotificationRefreshes.delete(filter);
  cache.delete(filter);
  return true;
}

function markTrailingFilterRefresh(filter: ListStatusFilter, isCurrent?: () => boolean): void {
  const keepUnconditional = trailingFilterRefreshes.has(filter) && !trailingFilterRefreshes.get(filter);
  trailingFilterRefreshes.set(filter, keepUnconditional ? undefined : isCurrent);
}

function doesPatchChangeSession(prev: Session, patch: Partial<Session>): boolean {
  const prevRec = prev as unknown as Record<string, unknown>;
  const patchRec = patch as unknown as Record<string, unknown>;
  for (const key in patchRec) {
    if (!Object.prototype.hasOwnProperty.call(patchRec, key)) continue;
    const nextVal = patchRec[key];
    if (key === '_count' && nextVal && typeof nextVal === 'object') {
      const prevCount = prev._count as Record<string, unknown> | undefined;
      const nextCount = nextVal as Record<string, unknown>;
      if (!prevCount) return true;
      for (const countKey in nextCount) {
        if (!Object.prototype.hasOwnProperty.call(nextCount, countKey)) continue;
        if (!Object.is(prevCount[countKey], nextCount[countKey])) return true;
      }
      continue;
    }
    if (key === 'totalMoney') {
      if (!sameMoney(prev.totalMoney, nextVal as Session['totalMoney'])) return true;
      continue;
    }
    if (!Object.is(prevRec[key], nextVal)) return true;
  }
  return false;
}

const MAX_SESSION_STATUS_OVERRIDES = 256;

function capSessionStatusOverrides(): void {
  if (sessionStatusOverrides.size <= MAX_SESSION_STATUS_OVERRIDES) return;
  for (const id of sessionStatusOverrides.keys()) {
    if (sessionStatusOverrides.size <= MAX_SESSION_STATUS_OVERRIDES) break;
    if (pendingStatusTransitions.has(id)) continue;
    sessionStatusOverrides.delete(id);
  }
}

function pruneConvergedStatusOverrides(
  filter: ListStatusFilter,
  rawFetched: readonly Session[],
  revisions: FetchStartRevisions,
): void {
  if (sessionStatusOverrides.size === 0) return;
  let minStatusRev = revisions.statusRevisionAtStart;
  let minStatusRowRev = revisions.statusRowRevisionAtStart;
  for (const request of inflight.values()) {
    if (request.statusRevisionAtStart < minStatusRev) minStatusRev = request.statusRevisionAtStart;
    if (request.statusRowRevisionAtStart < minStatusRowRev) minStatusRowRev = request.statusRowRevisionAtStart;
  }
  let fetchedById: Map<string, Session> | null = null;
  for (const [id, override] of sessionStatusOverrides) {
    if (pendingStatusTransitions.has(id)) continue;
    if (override.revision > minStatusRev || override.rowRevision > minStatusRowRev) continue;
    const expectedStatus = override.patch.status;
    if (!expectedStatus) continue;
    if (!fetchedById) {
      fetchedById = new Map<string, Session>();
      for (let i = 0; i < rawFetched.length; i += 1) {
        const row = rawFetched[i];
        fetchedById.set(row.id, row);
      }
    }
    const fetchedRow = fetchedById.get(id);
    if (expectedStatus === 'deleted') {
      if (!fetchedRow) sessionStatusOverrides.delete(id);
    } else if (belongsInFilter(expectedStatus, filter) && fetchedRow?.status === expectedStatus) {
      sessionStatusOverrides.delete(id);
    }
  }
}

function pruneSettledOverrides(): void {
  capSessionStatusOverrides();
  let minTitleRev = sessionTitleRevision;
  let minSpendRev = sessionSpendRevision;
  let minPinSummaryRev = sessionPinSummaryRevision;
  for (const request of inflight.values()) {
    if (request.titleRevisionAtStart < minTitleRev) minTitleRev = request.titleRevisionAtStart;
    if (request.spendRevisionAtStart < minSpendRev) minSpendRev = request.spendRevisionAtStart;
    if (request.pinSummaryRevisionAtStart < minPinSummaryRev) minPinSummaryRev = request.pinSummaryRevisionAtStart;
  }
  for (const pending of pendingStatusTransitions.values()) {
    if (pending.titleRevisionAtStart < minTitleRev) minTitleRev = pending.titleRevisionAtStart;
    if (pending.spendRevisionAtStart < minSpendRev) minSpendRev = pending.spendRevisionAtStart;
  }
  if (sessionTitleOverrides.size > 0) {
    for (const [id, override] of sessionTitleOverrides) {
      if (override.revision <= minTitleRev) sessionTitleOverrides.delete(id);
    }
  }
  if (sessionSpendOverrides.size > 0) {
    for (const [id, override] of sessionSpendOverrides) {
      if (override.revision <= minSpendRev) sessionSpendOverrides.delete(id);
    }
  }
  if (sessionPinSummaryOverrides.size > 0) {
    for (const [id, override] of sessionPinSummaryOverrides) {
      if (sessionStatusOverrides.has(id)) continue;
      const pinnedSettled = !override.pinnedAt || override.pinnedAt.revision <= minPinSummaryRev;
      const summarySettled = !override.summary || override.summary.revision <= minPinSummaryRev;
      if (pinnedSettled && summarySettled) {
        sessionPinSummaryOverrides.delete(id);
      }
    }
  }
}

function belongsInFilter(status: Session['status'], filter: ListStatusFilter): boolean {
  if (status === 'deleted') return false;
  return filter === 'all' || filter === status;
}

function updatedAtMs(session: Session): number {
  const parsed = Date.parse(session.updatedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function statusPatchNeedsTargetBackfill(patch: Partial<Session>): boolean {
  if (patch.status === undefined || patch.status === 'deleted') return false;
  return typeof patch.updatedAt !== 'string' || !Number.isFinite(Date.parse(patch.updatedAt));
}

function upsertSessionByUpdatedAt(list: Session[], session: Session): Session[] {
  const withoutSession = list.filter((item) => item.id !== session.id);
  const timestamp = updatedAtMs(session);
  const earlierIndex = withoutSession.findIndex((item) => timestamp > updatedAtMs(item));
  const insertAt = earlierIndex === -1 ? withoutSession.length : earlierIndex;
  return [
    ...withoutSession.slice(0, insertAt),
    session,
    ...withoutSession.slice(insertAt),
  ].slice(0, DEFAULT_LIMIT);
}

function recordPendingStatusEviction(
  sessionId: string,
  filter: ListStatusFilter,
  before: Session[],
  after: Session[],
): void {
  const pending = pendingStatusTransitions.get(sessionId);
  const tailBefore = before.length >= DEFAULT_LIMIT ? (before[before.length - 1] ?? null) : null;
  if (!pending || !tailBefore || after.some((item) => item.id === tailBefore.id)) return;
  pending.buckets.set(filter, {
    tailBefore,
    evictedByOptimisticInsert: tailBefore,
  });
}

function restorePendingStatusEvictions(
  pending: PendingStatusTransition,
  finalStatus: Session['status'],
): void {
  let restoredTail = false;
  for (const [filter, snapshot] of pending.buckets) {
    if (belongsInFilter(finalStatus, filter)) continue;
    const evicted = snapshot.evictedByOptimisticInsert;
    const list = cache.get(filter);
    if (!evicted || !list || list.some((item) => item.id === evicted.id)) continue;
    cache.set(filter, upsertSessionByUpdatedAt(list, evicted));
    restoredTail = true;
  }
  if (restoredTail) notify();
}

function recordFullBucketVacancy(
  sessionId: string,
  filter: ListStatusFilter,
  before: Session[],
  after: Session[],
  pendingFallback?: PendingStatusTransition,
): boolean {
  if (after.length >= before.length) return false;
  let inheritsFullBucketVacancy = pendingFallback?.vacatedFullBuckets.has(filter) ?? false;
  if (!inheritsFullBucketVacancy) {
    for (const candidate of pendingStatusTransitions.values()) {
      if (!candidate.vacatedFullBuckets.has(filter)) continue;
      inheritsFullBucketVacancy = true;
      break;
    }
  }
  if (before.length < DEFAULT_LIMIT && !inheritsFullBucketVacancy) return false;
  const pending = pendingStatusTransitions.get(sessionId) ?? pendingFallback;
  if (pending) {
    pending.vacatedFullBuckets.add(filter);
    return false;
  }
  return true;
}

function requestPendingStatusVacancyBackfills(
  pending: PendingStatusTransition,
  finalStatus: Session['status'],
): void {
  for (const filter of pending.vacatedFullBuckets) {
    if (belongsInFilter(finalStatus, filter)) continue;
    const list = cache.get(filter);
    if (list && list.length >= DEFAULT_LIMIT) continue;
    requestFilterBackfill(filter);
  }
}

function applySessionStatusOverrides(
  list: Session[],
  filter: ListStatusFilter,
  afterRevision: number,
  afterRowRevision: number,
  afterPinSummaryRevision: number,
): Session[] {
  if (
    sessionStatusOverrides.size === 0 ||
    (sessionStatusRevision <= afterRevision &&
      sessionStatusRowRevision <= afterRowRevision &&
      pendingStatusTransitions.size === 0)
  ) {
    return list;
  }
  let next = list;
  let changed = false;
  for (const [sessionId, override] of sessionStatusOverrides) {
    if (
      override.revision <= afterRevision &&
      override.rowRevision <= afterRowRevision &&
      !pendingStatusTransitions.has(sessionId)
    ) {
      continue;
    }
    const status = override.patch.status;
    if (!status) continue;
    const idx = next.findIndex((session) => session.id === sessionId);
    if (!belongsInFilter(status, filter)) {
      if (idx === -1) continue;
      const before = next;
      next = [...before.slice(0, idx), ...before.slice(idx + 1)];
      if (recordFullBucketVacancy(sessionId, filter, before, next)) {
        requestFilterBackfill(filter);
      }
      changed = true;
      continue;
    }
    if (idx !== -1) {
      const before = next;
      const replayPatch = filterStatusOverridePatch(
        sessionId,
        override.patch,
        afterPinSummaryRevision,
      );
      next = upsertSessionByUpdatedAt(before, mergeSession(before[idx], replayPatch));
      recordPendingStatusEviction(sessionId, filter, before, next);
      changed = true;
      continue;
    }
    if (override.session) {
      const before = next;
      next = upsertSessionByUpdatedAt(before, override.session);
      recordPendingStatusEviction(sessionId, filter, before, next);
      changed = true;
    }
  }
  return changed ? next : list;
}

function applySessionTitleOverrides(list: Session[], afterRevision: number): Session[] {
  if (sessionTitleOverrides.size === 0 || sessionTitleRevision <= afterRevision) return list;
  let changed = false;
  const next = list.map((session) => {
    const override = sessionTitleOverrides.get(session.id);
    if (!override || override.revision <= afterRevision) return session;
    if (override.title === session.title) return session;
    changed = true;
    return mergeSession(session, { title: override.title });
  });
  return changed ? next : list;
}

function applySessionPinSummaryOverrides(list: Session[], afterRevision: number): Session[] {
  if (sessionPinSummaryOverrides.size === 0 || sessionPinSummaryRevision <= afterRevision) return list;
  let changed = false;
  const next = list.map((session) => {
    const override = sessionPinSummaryOverrides.get(session.id);
    if (!override) return session;
    const patch: Partial<Session> = {};
    if (
      override.pinnedAt &&
      override.pinnedAt.revision > afterRevision &&
      override.pinnedAt.value !== session.pinnedAt
    ) {
      patch.pinnedAt = override.pinnedAt.value;
    }
    if (
      override.summary &&
      override.summary.revision > afterRevision &&
      override.summary.value !== session.summary
    ) {
      patch.summary = override.summary.value;
    }
    if (Object.keys(patch).length === 0) return session;
    changed = true;
    return mergeSession(session, patch);
  });
  return changed ? next : list;
}

function applySessionSpendOverrides(list: Session[], afterRevision: number): Session[] {
  if (sessionSpendOverrides.size === 0 || sessionSpendRevision <= afterRevision) return list;
  let changed = false;
  const next = list.map((session) => {
    const override = sessionSpendOverrides.get(session.id);
    if (!override || override.revision <= afterRevision) return session;
    const patch: Partial<Session> = {};
    if (
      override.totalCostUsd !== undefined &&
      override.totalCostUsd !== session.totalCostUsd
    ) {
      patch.totalCostUsd = override.totalCostUsd;
    }
    if (override.totalCostUsdIsApproximate !== undefined && override.totalCostUsdIsApproximate !== session.totalCostUsdIsApproximate) {
      patch.totalCostUsdIsApproximate = override.totalCostUsdIsApproximate;
    }
    if (override.totalMoney && !sameMoney(override.totalMoney, session.totalMoney)) {
      patch.totalMoney = override.totalMoney;
    }
    if (Object.keys(patch).length === 0) return session;
    changed = true;
    return mergeSession(session, patch);
  });
  return changed ? next : list;
}

function applyOptimisticTitle(id: string, title: string): void {
  let touched = false;
  for (const [filter, list] of cache) {
    const idx = list.findIndex((s) => s.id === id);
    if (idx === -1) continue;
    if (list[idx].title === title) continue;
    const next = list.slice();
    next[idx] = mergeSession(list[idx], { title });
    cache.set(filter, next);
    touched = true;
  }
  if (touched) notify();
}

interface FetchStartRevisions {
  pinSummaryRevisionAtStart: number;
  spendRevisionAtStart: number;
  titleRevisionAtStart: number;
  statusRevisionAtStart: number;
  statusRowRevisionAtStart: number;
}

function captureFetchStartRevisions(): FetchStartRevisions {
  return {
    pinSummaryRevisionAtStart: sessionPinSummaryRevision,
    spendRevisionAtStart: sessionSpendRevision,
    titleRevisionAtStart: sessionTitleRevision,
    statusRevisionAtStart: sessionStatusRevision,
    statusRowRevisionAtStart: sessionStatusRowRevision,
  };
}

async function fetchFilter(
  filter: ListStatusFilter,
  revisions: FetchStartRevisions,
  opts?: { fresh?: boolean },
): Promise<{ raw: Session[]; result: Session[] }> {
  const {
    pinSummaryRevisionAtStart,
    spendRevisionAtStart,
    titleRevisionAtStart,
    statusRevisionAtStart,
    statusRowRevisionAtStart,
  } = revisions;
  const startedAt = performance.now();
  const sessions = await sessionService.list(
    DEFAULT_LIMIT,
    filter,
    opts?.fresh ? { fresh: true } : undefined,
  );
  const result = applyAutoTitlePreviews(
    applySessionTitleOverrides(
      applySessionSpendOverrides(
        applySessionPinSummaryOverrides(
          applySessionStatusOverrides(
            sessions,
            filter,
            statusRevisionAtStart,
            statusRowRevisionAtStart,
            pinSummaryRevisionAtStart,
          ),
          pinSummaryRevisionAtStart,
        ),
        spendRevisionAtStart,
      ),
      titleRevisionAtStart,
    ),
  );
  const fields = {
    event: 'renderer.sessions.initial-fetch.done',
    filter,
    rows: result.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    rendererUptimeMs: Math.round(performance.now()),
  };
  if (initialFetchLogged.has(filter)) startupPerfLog.debug(fields);
  else {
    initialFetchLogged.add(filter);
    startupPerfLog.info(fields);
  }
  return { raw: sessions, result };
}

function logBackgroundRefreshFailure(
  context: string,
  error: unknown,
  filter?: ListStatusFilter,
  isCurrent?: () => boolean,
): void {
  if (isCurrent && !isCurrent()) return;
  log.error(
    'background session list refresh failed',
    filter ? { filter, context } : { context },
    error,
  );
}

function runFilterBackfill(
  filter: ListStatusFilter,
  isCurrent?: () => boolean,
  fromNotification = false,
): Promise<void> | undefined {
  if (evictUnobservedHookBucket(filter)) return undefined;
  cancelTrailingRefreshTimer(filter);
  const backfill = sessionsStore.ensureByFilter(filter, {
    fresh: true,
    isCurrent,
    fromNotification,
    backfill: true,
  });
  void backfill.catch(() => undefined);
  return backfill;
}

function scheduleTrailingFilterRefresh(
  filter: ListStatusFilter,
  delayMs: number,
  isCurrent?: () => boolean,
): void {
  markTrailingFilterRefresh(filter, isCurrent);
  if (trailingRefreshTimers.has(filter)) return;
  const timer = setTimeout(() => {
    trailingRefreshTimers.delete(filter);
    if (!trailingFilterRefreshes.has(filter)) return;
    if (inflight.has(filter)) return;
    const queuedIsCurrent = trailingFilterRefreshes.get(filter);
    trailingFilterRefreshes.delete(filter);
    if (queuedIsCurrent && !queuedIsCurrent()) return;
    consecutiveNotificationRefreshes.set(filter, 1);
    void runFilterBackfill(filter, queuedIsCurrent, true);
  }, delayMs);
  trailingRefreshTimers.set(filter, timer);
}

function requestFilterBackfill(filter: ListStatusFilter, isCurrent?: () => boolean): void {
  if (evictUnobservedHookBucket(filter)) return;
  if (inflight.has(filter)) {
    markTrailingFilterRefresh(filter, isCurrent);
    return;
  }
  void runFilterBackfill(filter, isCurrent, false);
}

function runTrailingFilterBackfill(
  filter: ListStatusFilter,
  fromNotification: boolean,
): Promise<void> | undefined {
  if (!trailingFilterRefreshes.has(filter)) return undefined;
  if (evictUnobservedHookBucket(filter)) return undefined;
  const isCurrent = trailingFilterRefreshes.get(filter);
  if (isCurrent && !isCurrent()) {
    trailingFilterRefreshes.delete(filter);
    return undefined;
  }
  const consecutive = consecutiveNotificationRefreshes.get(filter) ?? 0;
  if (fromNotification && cache.has(filter) && consecutive >= 2) {
    scheduleTrailingFilterRefresh(filter, NOTIFICATION_REFRESH_COOLDOWN_MS, isCurrent);
    return undefined;
  }
  trailingFilterRefreshes.delete(filter);
  if (fromNotification) {
    consecutiveNotificationRefreshes.set(filter, consecutive + 1);
  }
  return runFilterBackfill(filter, isCurrent, fromNotification);
}

async function followBackfill(
  filter: ListStatusFilter,
  backfill: Promise<void>,
  firstError: unknown,
  isCurrent?: () => boolean,
): Promise<void> {
  await backfill;
  if (cache.has(filter) || (isCurrent && !isCurrent())) return;
  const next = inflight.get(filter);
  if (!next) throw firstError;
  await followBackfill(filter, next.promise, firstError, isCurrent);
}

function recordSessionPinSummaryOverrides(
  sessionId: string,
  patch: Pick<Partial<Session>, 'pinnedAt' | 'summary'>,
): void {
  const pinnedAt = patch.pinnedAt;
  const summary = patch.summary;
  if (pinnedAt === undefined && summary === undefined) return;
  const revision = ++sessionPinSummaryRevision;
  const previous = sessionPinSummaryOverrides.get(sessionId);
  const next: SessionPinSummaryOverride = { ...previous };
  if (pinnedAt !== undefined) next.pinnedAt = { revision, value: pinnedAt };
  if (summary !== undefined) next.summary = { revision, value: summary };
  sessionPinSummaryOverrides.set(sessionId, next);
}

function recordStatusOverride(
  sessionId: string,
  patch: Partial<Session>,
  session: Session | null,
): void {
  sessionStatusRevision += 1;
  sessionStatusOverrides.delete(sessionId);
  sessionStatusOverrides.set(sessionId, {
    revision: sessionStatusRevision,
    rowRevision: sessionStatusRowRevision,
    patch: { ...patch },
    session: patch.status === 'deleted' ? null : session,
  });
  capSessionStatusOverrides();
}

function mergeAuthoritativePatchIntoStatusOverride(
  sessionId: string,
  patch: Partial<Session>,
): void {
  const pending = pendingStatusTransitions.get(sessionId);
  if (pending) {
    pending.concurrentAuthoritativePatch = mergeSessionPatch(
      pending.concurrentAuthoritativePatch,
      patch,
    );
    if (pending.sourceSession) {
      pending.sourceSession = mergeSession(pending.sourceSession, patch);
    }
  }
  const override = sessionStatusOverrides.get(sessionId);
  if (!override) return;
  if (override.patch.status !== 'deleted') {
    sessionStatusRowRevision += 1;
    override.rowRevision = sessionStatusRowRevision;
    override.patch = mergeSessionPatch(override.patch, patch);
    if (override.session) {
      override.session = mergeSession(override.session, patch);
    }
  }
}

function applyAuthoritativeStatusSession(
  session: Session,
  pendingForBackfills?: PendingStatusTransition,
): void {
  recordStatusOverride(session.id, session, session);
  if (session.status === 'deleted') {
    autoTitlePreviews.delete(session.id);
    sessionTitleOverrides.delete(session.id);
    sessionSpendOverrides.delete(session.id);
    sessionPinSummaryOverrides.delete(session.id);
  } else {
    recordSessionPinSummaryOverrides(session.id, session);
  }
  let touched = false;
  const toBackfill = new Set<ListStatusFilter>();
  for (const [filter, list] of cache) {
    if (!belongsInFilter(session.status, filter)) {
      const next = list.filter((item) => item.id !== session.id);
      if (next.length === list.length) continue;
      cache.set(filter, next);
      if (
        recordFullBucketVacancy(
          session.id,
          filter,
          list,
          next,
          pendingForBackfills,
        )
      ) {
        toBackfill.add(filter);
      }
      touched = true;
      continue;
    }
    cache.set(filter, upsertSessionByUpdatedAt(list, session));
    touched = true;
  }
  if (touched) notify();
  patchSubs.forEach((fn) => fn(session.id, session, session));
  for (const filter of toBackfill) requestFilterBackfill(filter);
}

const creationPreviews = new Map<string, CreationPreview>();
let previewLists = new WeakMap<Session[], Session[]>();

export const sessionsStore = {
  setCreationPreview(preview: CreationPreview): void {
    if (creationPreviews.get(preview.row.id)?.row !== preview.row) previewLists = new WeakMap();
    creationPreviews.set(preview.row.id, preview);
    notify();
  },
  getCreationPreview(id?: string): CreationPreview | undefined {
    return id ? creationPreviews.get(id) : undefined;
  },
  clearCreationPreview(id: string): void {
    if (!creationPreviews.delete(id)) return;
    previewLists = new WeakMap();
    notify();
  },
  subscribePatches(fn: SessionPatchListener): () => void {
    patchSubs.add(fn);
    return () => { patchSubs.delete(fn); };
  },
  subscribe(fn: (change: StoreChange) => void): () => void {
    subs.add(fn);
    return () => {
      subs.delete(fn);
    };
  },

  retainFilter(filter: ListStatusFilter): () => void {
    hookManagedFilters.add(filter);
    hookSubscriberCounts.set(filter, (hookSubscriberCounts.get(filter) ?? 0) + 1);
    return () => {
      const next = (hookSubscriberCounts.get(filter) ?? 1) - 1;
      if (next <= 0) hookSubscriberCounts.delete(filter);
      else hookSubscriberCounts.set(filter, next);
    };
  },

  isAtLimit(filter: ListStatusFilter): boolean {
    return (cache.get(filter)?.length ?? 0) >= DEFAULT_LIMIT;
  },

  getByFilter(filter: ListStatusFilter): Session[] | null {
    const rows = cache.get(filter);
    if (!rows || filter === 'archived' || !creationPreviews.size) return rows ?? null;
    const previous = previewLists.get(rows);
    if (previous) return previous;
    const pending = [...creationPreviews.values()].reverse()
      .filter(preview => !rows.some(row => row.id === preview.row.id));
    const visible = pending.length ? [...pending.map(preview => preview.row), ...rows] : rows;
    previewLists.set(rows, visible);
    return visible;
  },

  getTitleById(id: string): string | null {
    if (!id) return null;
    if (!titleIndex) {
      titleIndex = new Map();
      for (const bucket of cache.values()) {
        for (const session of bucket) {
          if (session.title && !titleIndex.has(session.id)) titleIndex.set(session.id, session.title);
        }
      }
    }
    return titleIndex.get(id)?.trim() || null;
  },

  findById(id: string): Session | null {
    if (!id) return null;
    for (const bucket of cache.values()) {
      const hit = bucket.find((s) => s.id === id);
      if (hit) return hit;
    }
    return null;
  },

  async ensureByFilter(
    filter: ListStatusFilter,
    opts?: {
      fresh?: boolean;
      isCurrent?: () => boolean;
      fromNotification?: boolean;
      backfill?: boolean;
    },
  ): Promise<void> {
    if (!opts?.fresh && cache.has(filter)) return;
    let pending = inflight.get(filter);
    if (!pending) {
      let resolve!: FilterRequest['resolve'];
      let reject!: FilterRequest['reject'];
      const promise = new Promise<void>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
      });
      const revisions = captureFetchStartRevisions();
      const fromNotification = opts?.fromNotification === true;
      const request: FilterRequest = {
        startedAt: Date.now(),
        ...revisions,
        fromNotification,
        promise,
        resolve,
        reject,
      };
      pending = request;
      inflight.set(filter, request);
      void fetchFilter(filter, revisions, opts)
        .then(({ raw, result: fetched }) => {
          const data = withoutHiddenSessions(
            restoreCreatedSessions(applyPendingWorkspacePatches(fetched, request), request, filter),
          );
          if (inflight.get(filter) === request) {
            const current = !opts?.isCurrent || opts.isCurrent();
            let changed = false;
            if (current) {
              const reconciled = reconcileSessionListIdentity(cache.get(filter), data);
              changed = reconciled.changed;
              if (changed) cache.set(filter, reconciled.sessions);
            }
            inflight.delete(filter);
            if (fromNotification) {
              lastNotificationRefreshCompletedAt.set(filter, Date.now());
            }
            if (current) {
              pruneConvergedStatusOverrides(filter, raw, revisions);
            }
            pruneSettledOverrides();
            if (current && changed) notify();
            void runTrailingFilterBackfill(filter, fromNotification);
          }
          request.resolve();
        })
        .catch((e) => {
          let backfill: Promise<void> | undefined;
          if (inflight.get(filter) === request) {
            inflight.delete(filter);
            if (fromNotification) {
              lastNotificationRefreshCompletedAt.set(filter, Date.now());
            }
            pruneSettledOverrides();
            backfill = runTrailingFilterBackfill(filter, fromNotification);
            if (!backfill && opts?.backfill) {
              logBackgroundRefreshFailure(
                fromNotification ? 'change-notification' : 'backfill',
                e,
                filter,
                opts.isCurrent,
              );
            }
          }
          if (!backfill) {
            request.reject(e);
            return;
          }
          logBackgroundRefreshFailure('retrying-with-backfill', e, filter, opts?.isCurrent);
          request.resolve(followBackfill(filter, backfill, e, opts?.isCurrent));
        });
    }
    await pending.promise;
  },

  async forceRefresh(
    filter: ListStatusFilter,
    isCurrent?: () => boolean,
    opts?: { fromNotification?: boolean },
  ): Promise<Session[]> {
    if (!isCurrent) cache.delete(filter);
    cancelTrailingRefreshTimer(filter);
    const previous = inflight.get(filter);
    inflight.delete(filter);
    trailingFilterRefreshes.delete(filter);
    const fromNotification = opts?.fromNotification === true;
    if (fromNotification) {
      consecutiveNotificationRefreshes.set(filter, 1);
    } else {
      consecutiveNotificationRefreshes.delete(filter);
    }
    const replacement = this.ensureByFilter(filter, { fresh: true, isCurrent, fromNotification });
    previous?.resolve(replacement);
    await replacement;
    return cache.get(filter) ?? [];
  },

  refreshInBackground(
    filter: ListStatusFilter,
    context: string,
    isCurrent?: () => boolean,
  ): void {
    const owner = getDataOwnerGeneration();
    const keepCurrent = () =>
      isDataOwnerIdCurrent(owner) && (!isCurrent || isCurrent());
    void this.forceRefresh(filter, keepCurrent).catch((error: unknown) => {
      logBackgroundRefreshFailure(context, error, filter, keepCurrent);
    });
  },

  async forceRefreshAll(
    isCurrent?: () => boolean,
    options?: { exclude?: readonly ListStatusFilter[] },
  ): Promise<void> {
    const exclude = options?.exclude?.length ? new Set(options.exclude) : null;
    const filters: ListStatusFilter[] = [];
    for (const filter of new Set([...cache.keys(), ...inflight.keys()])) {
      if (exclude?.has(filter)) continue;
      if (evictUnobservedHookBucket(filter)) continue;
      filters.push(filter);
    }
    if (filters.length === 0) return;
    await Promise.all(filters.map((f) => this.forceRefresh(f, isCurrent)));
  },

  refreshAllAfterChange(
    isCurrent?: () => boolean,
    options?: { exclude?: readonly ListStatusFilter[] },
  ): void {
    const now = Date.now();
    const exclude = options?.exclude?.length ? new Set(options.exclude) : null;
    for (const filter of new Set([...cache.keys(), ...inflight.keys()])) {
      if (exclude?.has(filter)) continue;
      if (evictUnobservedHookBucket(filter)) continue;
      const pending = inflight.get(filter);
      if (pending && now - pending.startedAt < NOTIFICATION_REFRESH_COALESCE_MAX_AGE_MS) {
        markTrailingFilterRefresh(filter, isCurrent);
        continue;
      }
      if (!pending) {
        const lastCompletedAt = lastNotificationRefreshCompletedAt.get(filter);
        if (lastCompletedAt !== undefined) {
          const elapsed = now - lastCompletedAt;
          if (elapsed >= 0 && elapsed < NOTIFICATION_REFRESH_COOLDOWN_MS) {
            scheduleTrailingFilterRefresh(
              filter,
              NOTIFICATION_REFRESH_COOLDOWN_MS - elapsed,
              isCurrent,
            );
            continue;
          }
        }
      }
      void this.forceRefresh(filter, isCurrent, { fromNotification: true }).catch((error: unknown) => {
        logBackgroundRefreshFailure('change-notification', error, filter, isCurrent);
      });
    }
  },

  beginStatusTransition(
    id: string,
    patch: Partial<Session> & { status: Session['status'] },
  ): SessionStatusTransitionToken | null {
    if (!id) return null;
    statusTransitionToken += 1;
    const token = statusTransitionToken;
    const existing = pendingStatusTransitions.get(id);
    if (existing?.optimisticStatus === patch.status) {
      existing.tokens.add(token);
      return { sessionId: id, token };
    }
    const source = this.findById(id);
    const buckets = new Map<ListStatusFilter, StatusBucketSnapshot>();
    for (const [filter, list] of cache) {
      buckets.set(filter, {
        tailBefore: list.length >= DEFAULT_LIMIT ? (list[list.length - 1] ?? null) : null,
        evictedByOptimisticInsert: null,
      });
    }
    const rollbackPatch: Partial<Session> = {
      status:
        source?.status ??
        (patch.status === 'archived' ? 'active' : patch.status === 'active' ? 'archived' : 'active'),
      ...(patch.pinnedAt !== undefined ? { pinnedAt: source?.pinnedAt } : {}),
      ...(patch.archivedAt !== undefined ? { archivedAt: source?.archivedAt ?? null } : {}),
    };
    pendingStatusTransitions.set(id, {
      tokens: new Set([token]),
      optimisticStatus: patch.status,
      optimisticRevision: sessionStatusRevision + 1,
      hasSucceeded: false,
      rollbackPatch,
      sourceSession: source,
      concurrentAuthoritativePatch: {},
      titleRevisionAtStart: sessionTitleRevision,
      spendRevisionAtStart: sessionSpendRevision,
      buckets,
      vacatedFullBuckets: new Set(),
    });
    this.patchLocal(id, patch);
    for (const [filter, snapshot] of buckets) {
      const tail = snapshot.tailBefore;
      const current = cache.get(filter);
      if (tail && current && !current.some((item) => item.id === tail.id)) {
        snapshot.evictedByOptimisticInsert = tail;
      }
    }
    return { sessionId: id, token };
  },

  hasPendingStatusTransition(id: string): boolean {
    return Boolean(id) && pendingStatusTransitions.has(id);
  },

  async waitForStatusTransition(id: string): Promise<boolean> {
    if (!id) return false;
    const generation = statusTransitionGeneration;
    while (pendingStatusTransitions.has(id)) {
      await new Promise<void>((resolve) => {
        const waiters = pendingStatusTransitionWaiters.get(id) ?? new Set<() => void>();
        waiters.add(resolve);
        pendingStatusTransitionWaiters.set(id, waiters);
      });
      if (generation !== statusTransitionGeneration) return false;
    }
    return generation === statusTransitionGeneration;
  },

  async beginStatusTransitionWhenReady(
    id: string,
    patch: Partial<Session> & { status: Session['status'] },
    apply?: (
      begin: () => SessionStatusTransitionToken | null,
    ) => SessionStatusTransitionToken | null,
  ): Promise<SessionStatusTransitionToken | null> {
    if (!id) return null;
    const generation = statusTransitionGeneration;
    while (pendingStatusTransitions.has(id)) {
      await new Promise<void>((resolve) => {
        const waiters = pendingStatusTransitionWaiters.get(id) ?? new Set<() => void>();
        waiters.add(resolve);
        pendingStatusTransitionWaiters.set(id, waiters);
      });
      if (generation !== statusTransitionGeneration) return null;
    }
    if (generation !== statusTransitionGeneration) return null;
    const begin = () => this.beginStatusTransition(id, patch);
    return apply ? apply(begin) : begin();
  },

  completeStatusTransition(token: SessionStatusTransitionToken, persisted: Session): boolean {
    const pending = pendingStatusTransitions.get(token.sessionId);
    if (!pending || persisted.id !== token.sessionId || !pending.tokens.delete(token.token)) {
      return false;
    }
    const latestOverride = sessionStatusOverrides.get(token.sessionId);
    if (latestOverride?.patch.status !== persisted.status) {
      clearPendingStatusTransition(token.sessionId, pending);
      if (latestOverride?.patch.status) {
        restorePendingStatusEvictions(pending, latestOverride.patch.status);
        requestPendingStatusVacancyBackfills(pending, latestOverride.patch.status);
      }
      return false;
    }
    pending.hasSucceeded = true;
    if (pending.tokens.size === 0) clearPendingStatusTransition(token.sessionId, pending);
    const current = this.findById(token.sessionId);
    const authoritativeBase =
      current?.status === persisted.status && updatedAtMs(current) >= updatedAtMs(persisted)
        ? current
        : persisted;
    const authoritative = mergeSession(authoritativeBase, pending.concurrentAuthoritativePatch);
    const [withOverrides] = applyAutoTitlePreviews(
      applySessionTitleOverrides(
        applySessionSpendOverrides([authoritative], pending.spendRevisionAtStart),
        pending.titleRevisionAtStart,
      ),
    );
    applyAuthoritativeStatusSession(withOverrides ?? authoritative, pending);
    if (pending.tokens.size === 0) {
      requestPendingStatusVacancyBackfills(pending, persisted.status);
    }
    pruneSettledOverrides();
    return true;
  },

  rollbackStatusTransition(token: SessionStatusTransitionToken): boolean {
    const pending = pendingStatusTransitions.get(token.sessionId);
    if (!pending || !pending.tokens.delete(token.token)) return false;
    const latestOverride = sessionStatusOverrides.get(token.sessionId);
    if (latestOverride?.patch.status !== pending.optimisticStatus) {
      clearPendingStatusTransition(token.sessionId, pending);
      if (latestOverride?.patch.status) {
        restorePendingStatusEvictions(pending, latestOverride.patch.status);
        requestPendingStatusVacancyBackfills(pending, latestOverride.patch.status);
      }
      pruneSettledOverrides();
      return false;
    }
    if (pending.tokens.size > 0) return true;
    clearPendingStatusTransition(token.sessionId, pending);
    if (
      pending.hasSucceeded ||
      (latestOverride.revision !== pending.optimisticRevision &&
        latestOverride.patch.status === pending.optimisticStatus)
    ) {
      requestPendingStatusVacancyBackfills(pending, pending.optimisticStatus);
      pruneSettledOverrides();
      return true;
    }
    if (pending.sourceSession) {
      const [withOverrides] = applyAutoTitlePreviews(
        applySessionTitleOverrides(
          applySessionSpendOverrides(
            [mergeSession(pending.sourceSession, pending.rollbackPatch)],
            pending.spendRevisionAtStart,
          ),
          pending.titleRevisionAtStart,
        ),
      );
      applyAuthoritativeStatusSession(
        withOverrides ?? mergeSession(pending.sourceSession, pending.rollbackPatch),
        pending,
      );
    } else {
      this.patchLocal(token.sessionId, pending.rollbackPatch);
    }
    restorePendingStatusEvictions(
      pending,
      pending.rollbackPatch.status ?? pending.sourceSession?.status ?? 'active',
    );
    requestPendingStatusVacancyBackfills(
      pending,
      pending.rollbackPatch.status ?? pending.sourceSession?.status ?? 'active',
    );
    pruneSettledOverrides();
    return true;
  },

  patchLocal(id: string, rawPatch: Partial<Session>): void {
    if (!id || !rawPatch) return;
    const patch = sanitizeSessionPatch(rawPatch);
    if (typeof patch.hiddenAt === 'string' && patch.hiddenAt.length > 0) {
      hiddenSessionIds.add(id);
      const row = this.findById(id);
      let removed = false;
      for (const [filter, list] of cache) {
        const next = list.filter((session) => session.id !== id);
        if (next.length === list.length) continue;
        cache.set(filter, next);
        removed = true;
      }
      if (removed) notify();
      patchSubs.forEach((fn) => fn(id, patch, row ? mergeSession(row, patch) : null));
      if (removed) {
        const owner = getDataOwnerGeneration();
        const keepCurrent = () => isDataOwnerIdCurrent(owner);
        void this.forceRefreshAll(keepCurrent).catch((error: unknown) => {
          logBackgroundRefreshFailure('hide-session', error, undefined, keepCurrent);
        });
      }
      return;
    }
    if (patch.hiddenAt === null) hiddenSessionIds.delete(id);
    recordWorkspacePatch(id, patch);
    patchCreatedSession(id, patch);
    const pendingBeforePatch =
      patch.status !== undefined ? pendingStatusTransitions.get(id) : undefined;
    const sourceSession = patch.status !== undefined ? this.findById(id) : null;
    const migratedSession = sourceSession ? mergeSession(sourceSession, patch) : null;
    const needsTargetBackfill = statusPatchNeedsTargetBackfill(patch);
    const shouldTrackOverrides = inflight.size > 0 || pendingStatusTransitions.size > 0;
    if (patch.status !== undefined) {
      recordStatusOverride(id, patch, migratedSession);
    } else if (shouldTrackOverrides || sessionStatusOverrides.has(id)) {
      mergeAuthoritativePatchIntoStatusOverride(id, patch);
    }
    if (
      (shouldTrackOverrides || sessionStatusOverrides.has(id)) &&
      (patch.pinnedAt !== undefined || patch.summary !== undefined)
    ) {
      recordSessionPinSummaryOverrides(id, patch);
    }
    if (shouldTrackOverrides) {
      if (typeof patch.title === 'string') {
        sessionTitleRevision += 1;
        sessionTitleOverrides.set(id, { revision: sessionTitleRevision, title: patch.title });
      }
      if (patch.totalCostUsd !== undefined || patch.totalMoney !== undefined) {
        sessionSpendRevision += 1;
        const prev = sessionSpendOverrides.get(id);
        sessionSpendOverrides.set(id, {
          revision: sessionSpendRevision,
          totalCostUsdIsApproximate: patch.totalCostUsdIsApproximate ?? prev?.totalCostUsdIsApproximate,
          totalCostUsd: patch.totalCostUsd ?? prev?.totalCostUsd,
          totalMoney: patch.totalMoney ?? prev?.totalMoney,
        });
      }
    }
    if (typeof patch.title === 'string') {
      autoTitlePreviews.delete(id);
    }
    if (patch.status === 'deleted') {
      autoTitlePreviews.delete(id);
      sessionTitleOverrides.delete(id);
      sessionSpendOverrides.delete(id);
      sessionPinSummaryOverrides.delete(id);
    }
    let touched = false;
    const toBackfill = new Set<ListStatusFilter>();
    const preserveTitleIndex = patch.title === undefined;
    if (patch.status === undefined) {
      for (const [filter, list] of cache) {
        const idx = list.findIndex((session) => session.id === id);
        if (idx === -1) continue;
        const prev = list[idx];
        if (!doesPatchChangeSession(prev, patch)) continue;
        const next = list.slice();
        next[idx] = mergeSession(prev, patch);
        if (preserveTitleIndex) cache.setPreservingTitleIndex(filter, next);
        else cache.set(filter, next);
        touched = true;
      }
    } else {
      const loadedFilters = new Set<ListStatusFilter>([...cache.keys(), ...inflight.keys()]);
      for (const filter of loadedFilters) {
        const belongs = belongsInFilter(patch.status, filter);
        if (belongs && needsTargetBackfill) toBackfill.add(filter);
        const list = cache.get(filter);
        if (!list) {
          if (belongs && !migratedSession) toBackfill.add(filter);
          continue;
        }
        const idx = list.findIndex((session) => session.id === id);
        if (!belongs) {
          if (idx === -1) continue;
          const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
          cache.set(filter, next);
          if (recordFullBucketVacancy(id, filter, list, next)) {
            toBackfill.add(filter);
          }
          touched = true;
          continue;
        }
        if (idx !== -1) {
          const prev = list[idx];
          const merged = mergeSession(prev, patch);
          if (needsTargetBackfill) {
            const next = list.slice();
            next[idx] = merged;
            cache.set(filter, next);
          } else {
            cache.set(filter, upsertSessionByUpdatedAt(list, merged));
          }
          touched = true;
          continue;
        }
        if (migratedSession) {
          cache.set(filter, upsertSessionByUpdatedAt(list, migratedSession));
          touched = true;
        } else {
          toBackfill.add(filter);
        }
      }
    }
    if (touched) notify();
    const patchedRow = migratedSession ?? this.findById(id);
    patchSubs.forEach((fn) => fn(id, patch, patchedRow));
    if (
      pendingBeforePatch &&
      patch.status !== undefined &&
      patch.status !== pendingBeforePatch.optimisticStatus &&
      pendingStatusTransitions.get(id) === pendingBeforePatch
    ) {
      clearPendingStatusTransition(id, pendingBeforePatch);
      restorePendingStatusEvictions(pendingBeforePatch, patch.status);
      requestPendingStatusVacancyBackfills(pendingBeforePatch, patch.status);
      pruneSettledOverrides();
    }
    if (pendingStatusTransitions.has(id)) return;
    for (const filter of toBackfill) {
      requestFilterBackfill(filter);
    }
  },

  prependCreated(session: Session): void {
    if (!session?.id) return;
    if (!isOrdinaryTaskListSession(session)) return;
    if (hiddenSessionIds.has(session.id)) return;
    recordCreatedSession(session);
    const [withPreview] = applyAutoTitlePreviews([session]);
    let touched = false;
    for (const [k, list] of cache) {
      if (k === 'archived') continue;
      if (list.some((s) => s.id === session.id)) continue;
      cache.set(k, [withPreview, ...list]);
      touched = true;
    }
    if (touched) notify();
  },

  removeLocal(id: string): void {
    autoTitlePreviews.delete(id);
    sessionTitleOverrides.delete(id);
    sessionSpendOverrides.delete(id);
    sessionPinSummaryOverrides.delete(id);
    sessionStatusOverrides.delete(id);
    for (const request of inflight.values()) createdSessionsByRequest.get(request)?.delete(id);
    let touched = false;
    for (const [filter, list] of cache) {
      const next = list.filter((item) => item.id !== id);
      if (next.length === list.length) continue;
      cache.set(filter, next);
      touched = true;
    }
    if (touched) notify();
  },

  reset(): void {
    creationPreviews.clear();
    previewLists = new WeakMap();
    cache.clear();
    inflight.clear();
    clearAllTrailingRefreshTimers();
    lastNotificationRefreshCompletedAt.clear();
    consecutiveNotificationRefreshes.clear();
    for (const [filter, count] of hookSubscriberCounts) {
      if (count <= 0) hookSubscriberCounts.delete(filter);
    }
    for (const filter of hookManagedFilters) {
      if (!hookSubscriberCounts.has(filter)) hookManagedFilters.delete(filter);
    }
    sessionSpendOverrides.clear();
    autoTitlePreviews.clear();
    sessionTitleOverrides.clear();
    sessionPinSummaryOverrides.clear();
    sessionStatusOverrides.clear();
    hiddenSessionIds.clear();
    statusTransitionGeneration += 1;
    pendingStatusTransitions.clear();
    for (const waiters of pendingStatusTransitionWaiters.values()) {
      waiters.forEach((resolve) => resolve());
    }
    pendingStatusTransitionWaiters.clear();
    trailingFilterRefreshes.clear();
    initialFetchLogged.clear();
    notify('reset');
  },
};

export const __sessionsStoreTesting = {
  getOverrideCounts: () => ({
    status: sessionStatusOverrides.size,
    title: sessionTitleOverrides.size,
    spend: sessionSpendOverrides.size,
    pinSummary: sessionPinSummaryOverrides.size,
  }),
  getCooldownMs: () => NOTIFICATION_REFRESH_COOLDOWN_MS,
};

function refreshAfterNotification(options?: { exclude?: readonly ListStatusFilter[] }): void {
  const owner = getDataOwnerGeneration();
  sessionsStore.refreshAllAfterChange(() => isDataOwnerIdCurrent(owner), options);
}

function supersedeAfterDirectoryChange(): void {
  const owner = getDataOwnerGeneration();
  const isCurrent = () => isDataOwnerIdCurrent(owner);
  void sessionsStore.forceRefreshAll(isCurrent).catch((error: unknown) => {
    logBackgroundRefreshFailure('task-tags-changed', error, undefined, isCurrent);
  });
}

if (typeof window !== 'undefined') {
  onPatch((sessionId, patch) => sessionsStore.patchLocal(sessionId, patch));
  onRefresh(() => refreshAfterNotification());

  onAutoTitlePreview((sessionId, title) => {
    const current = sessionsStore.findById(sessionId);
    if (
      current &&
      !isDefaultDraftSessionTitle(current.title) &&
      current.title !== autoTitlePreviews.get(sessionId)
    ) {
      return;
    }
    autoTitlePreviews.set(sessionId, title);
    if (current) applyOptimisticTitle(sessionId, title);
  });

  onAutoTitlePreviewCleared((sessionId) => {
    const preview = autoTitlePreviews.get(sessionId);
    if (preview === undefined) return;
    autoTitlePreviews.delete(sessionId);
    const current = sessionsStore.findById(sessionId);
    if (current?.title !== preview) return;
    applyOptimisticTitle(sessionId, DEFAULT_DRAFT_SESSION_TITLE);
  });

  window.electronAPI?.onUsageSessionSpendChanged?.(
    ({ sessionId, totalMoney, totalCostUsd, totalCostUsdIsApproximate }, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      sessionsStore.patchLocal(sessionId, {
        ...(totalMoney ? { totalMoney } : {}),
        ...(typeof totalCostUsd === 'number' ? { totalCostUsd } : {}),
        ...(totalCostUsdIsApproximate !== undefined && { totalCostUsdIsApproximate }),
      });
    },
  );

  window.electronAPI?.localDb?.taskTags?.onChanged?.(({ tags }, ownerStamp) => {
    if (!isDataOwnerPushCurrent(ownerStamp)) return;
    const catalog = normalizeTaskTags(tags, 256);
    emitTaskTagCatalog(undefined, catalog);
    for (const [filter, rows] of cache)
      cache.set(
        filter,
        rows.map((row) => ({ ...row, tags: reconcileTaskTags(row.tags, catalog) })),
      );
    notify();
    supersedeAfterDirectoryChange();
    },
  );

  const sessionsPush = window.electronAPI?.localDb?.sessionsPush;
  if (sessionsPush) {
    sessionsPush.onPatched(({ sessionId, patch }, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      const multiboxWarnings = (patch as Partial<Session> & { worktreeMultiboxWarnings?: string[] })
        .worktreeMultiboxWarnings;
      if (multiboxWarnings?.length) toast.warning(multiboxWarnings.join('\n'));
      if (patch.status === 'archived' || patch.status === 'deleted') {
        clearSilentTurnArchivePending(sessionId);
        clearWorkerTeamDraftMemory(workerTeamDraftScope(getDataOwnerGeneration(), sessionId));
      }
      applySessionRebalancePreferencePatch(sessionId, patch);
      sessionsStore.patchLocal(sessionId, patch);
      if (patch.sideChatPromoted) refreshAfterNotification();
    });
    sessionsPush.onCreated((payload, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if (payload?.silentPendingArchive === true && typeof payload.sessionId === 'string') {
        markSilentTurnArchivePending(payload.sessionId, 30_000);
      }
      const includeArchived =
        payload?.includeArchived === true || payload?.session?.status === 'archived';
      refreshAfterNotification(includeArchived ? undefined : { exclude: ['archived'] });
    });
  }

  const scheduleApi = window.electronAPI?.maker?.schedule;
  if (scheduleApi) {
    scheduleApi.onEvent((event: unknown, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if (
        event &&
        typeof event === 'object' &&
        'type' in event &&
        event.type === 'session-bound'
      ) {
        refreshAfterNotification({ exclude: ['archived'] });
      }
    });
  }
}
