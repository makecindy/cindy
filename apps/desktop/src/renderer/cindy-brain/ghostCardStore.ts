import {
  parseRemoteResourceChangedPayload,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
} from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { withRemoteCardMedia } from './remoteCardMedia';
import { GHOST_CARD_SPAWN_SEP, ghostCardRootCallId } from '../../shared/ghost';
import { extractIpcError } from '../../shared/ipcError';
import { isGhostCardPendingLocking, type GhostCardPendingView } from '@cindy/maker-shared/ghost-card-action';

export type GhostCardEntry =
  | {
      status: 'ready';
      ghostId: string;
      sessionId?: string | null;
      html: string;
      animatedHtml?: string;
      height: number;
      updatedAt?: number;
      state?: 'working' | 'done' | null;
      remote?: GhostRemoteCardSource;
    }
  | { status: 'loading' }
  | { status: 'missing' };

export interface GhostRemoteCardSource {
  deviceId: string;
  sessionId: string;
  revision: string;
  externalLinks: boolean;
  mailUpload?: boolean;
  pending?: GhostCardPendingView | null;
}

export interface GhostLiveCard {
  callId: string;
  sessionId?: string | null;
  ghostId: string;
  logicalGhostId?: string;
  toolUseId: string | null;
  startupToolName?: string;
  receivedAt: number;
}

export interface GhostCardSnapshot {
  version: number;
  byCallId: ReadonlyMap<string, GhostCardEntry>;
  liveCards: readonly GhostLiveCard[];
}

const log = createLogger('ghost-card-store');
const LIVE_CARD_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_CARDS = 512;
export const MAX_REMOTE_CACHE_BYTES = 8 * 1024 * 1024;
export const MAX_REMOTE_CACHE_CARDS = 128;
export const WORKING_CARD_PROTECT_TTL_MS = 30 * 60 * 1000;
export const MAX_EVICTED_REMOTE_SPAWN_REFS = 1024;
export const MAX_REMOTE_RESTORE_CONCURRENCY = 6;
const MAX_OVERFLOWED_REMOTE_SPAWN_SESSIONS = 4096;
const MAX_REMOTE_SPAWN_DISCOVERY_PAGES = 25;
const REMOTE_SPAWN_DISCOVERY_PAGE_SIZE = 200;

const byCallId = new Map<string, GhostCardEntry>();
let liveCards: GhostLiveCard[] = [];
let version = 0;
let snapshot: GhostCardSnapshot = { version, byCallId, liveCards };
type PendingPush = { callId: string; pending: GhostCardPendingView | null };
const listeners = new Set<(push?: PendingPush) => void>();
let subscribed = false;
let unsubscribePendingOwner: (() => void) | undefined;
let unsubscribePendingHost: (() => void) | undefined;
let pendingRecoveryFailure: string | undefined;
const loadedSessions = new Set<string>();
const localPending = new Map<string, GhostCardPendingView>();
const localReportSeq = new Map<string, number>();
const pendingSnapshotReads = new Set<Set<string>>();

const localViews = new Map<string, number>();
const viewedIds = new Map<string, Set<string>>();
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const cacheSizes = new Map<string, number>();
const remoteCacheSizes = new Map<string, number>();
const historyEntries = new WeakSet<GhostCardEntry>();
const verifyAfter = new WeakMap<GhostCardEntry, number>();
const encoder = new TextEncoder();
let cacheBytes = 0;
let remoteCacheBytes = 0;
let trimScheduled = false;
let trimPending = false;

function deleteCachedCardSize(callId: string): void {
  const localOrTotal = cacheSizes.get(callId);
  if (localOrTotal !== undefined) {
    cacheBytes -= localOrTotal;
    cacheSizes.delete(callId);
  }
  const remoteSize = remoteCacheSizes.get(callId);
  if (remoteSize !== undefined) {
    remoteCacheBytes -= remoteSize;
    remoteCacheSizes.delete(callId);
  }
}

function setReady(callId: string, entry: Extract<GhostCardEntry, { status: 'ready' }>, historical = false): void {
  const previous = byCallId.get(callId);
  const oldSize = cacheSizes.get(callId) ?? 0;
  const bytes = previous?.status === 'ready' && previous.html === entry.html && previous.animatedHtml === entry.animatedHtml
    ? oldSize : encoder.encode(entry.html).length + (entry.animatedHtml ? encoder.encode(entry.animatedHtml).length : 0);
  cacheBytes += bytes - oldSize;
  cacheSizes.delete(callId);
  cacheSizes.set(callId, bytes);
  const oldRemoteSize = remoteCacheSizes.get(callId) ?? 0;
  if (entry.remote) {
    remoteCacheBytes += bytes - oldRemoteSize;
    remoteCacheSizes.delete(callId);
    remoteCacheSizes.set(callId, bytes);
  } else if (oldRemoteSize > 0 || remoteCacheSizes.has(callId)) {
    remoteCacheBytes -= oldRemoteSize;
    remoteCacheSizes.delete(callId);
  }
  if (historical || (previous?.status === 'ready' && historyEntries.has(previous) && previous.html === entry.html))
    historyEntries.add(entry);
  byCallId.set(callId, entry);
  scheduleTrim();
}

function localOverBudget(): boolean {
  return (cacheBytes - remoteCacheBytes) > MAX_CACHE_BYTES
    || (cacheSizes.size - remoteCacheSizes.size) > MAX_CACHE_CARDS;
}

function remoteOverBudget(): boolean {
  return remoteCacheBytes > MAX_REMOTE_CACHE_BYTES || remoteCacheSizes.size > MAX_REMOTE_CACHE_CARDS;
}

function isViewedByCallId(id: string): boolean {
  const root = ghostCardRootCallId(id);
  for (const ids of viewedIds.values()) if (ids.has(id) || ids.has(root)) return true;
  return false;
}

function workingProtectionUntil(
  entry: Extract<GhostCardEntry, { status: 'ready' }>,
): number {
  if (entry.state !== 'working') return 0;
  return (entry.updatedAt ?? 0) + WORKING_CARD_PROTECT_TTL_MS;
}

function localCardProtectionUntil(
  id: string,
  entry: Extract<GhostCardEntry, { status: 'ready' }>,
  now: number,
): number {
  if (entry.remote) return Infinity;
  if (entry.sessionId && localViews.has(entry.sessionId)) return Infinity;
  if (isViewedByCallId(id)) return Infinity;
  if (isGhostCardPendingLocking(localPending.get(id))) return Infinity;
  const workingUntil = workingProtectionUntil(entry);
  return workingUntil > now ? workingUntil : 0;
}

function remoteCardProtectionUntil(
  id: string,
  entry: Extract<GhostCardEntry, { status: 'ready' }>,
  now: number,
): number {
  if (!entry.remote) return Infinity;
  if (remoteViews.has(remoteSessionKey(entry.remote.deviceId, entry.remote.sessionId))) return Infinity;
  if (isViewedByCallId(id)) return Infinity;
  if (remoteReads.has(`${entry.remote.deviceId}\n${id}`)) return Infinity;
  let until = workingProtectionUntil(entry);
  if (isGhostCardPendingLocking(entry.remote.pending)) {
    until = Math.max(until, (entry.updatedAt ?? 0) + WORKING_CARD_PROTECT_TTL_MS);
  }
  return until > now ? until : 0;
}

function scheduleTrim(): void {
  if (!localOverBudget() && !remoteOverBudget()) return;
  if (trimScheduled) {
    trimPending = true;
    return;
  }
  trimScheduled = true;
  queueMicrotask(() => { void trimHistory(); });
}

function markOverflowedRemoteSpawnSession(deviceId: string, sessionId: string): void {
  const key = remoteSessionKey(deviceId, sessionId);
  remoteOverflowedSpawnSessions.delete(key);
  remoteOverflowedSpawnSessions.add(key);
  while (remoteOverflowedSpawnSessions.size > MAX_OVERFLOWED_REMOTE_SPAWN_SESSIONS) {
    const oldest = remoteOverflowedSpawnSessions.keys().next().value;
    if (oldest === undefined) break;
    remoteOverflowedSpawnSessions.delete(oldest);
    remoteEvictedSpawnGlobalOverflow = true;
  }
}

function needsRemoteSpawnDiscovery(deviceId: string, sessionId: string): boolean {
  return remoteEvictedSpawnGlobalOverflow || remoteOverflowedSpawnSessions.has(remoteSessionKey(deviceId, sessionId));
}

function rememberEvictedRemoteSpawn(callId: string, deviceId: string, sessionId: string): void {
  remoteEvictedSpawns.delete(callId);
  remoteEvictedSpawns.set(callId, { deviceId, sessionId });
  while (remoteEvictedSpawns.size > MAX_EVICTED_REMOTE_SPAWN_REFS) {
    const oldest = remoteEvictedSpawns.keys().next().value;
    if (oldest === undefined) break;
    const evicted = remoteEvictedSpawns.get(oldest);
    remoteEvictedSpawns.delete(oldest);
    if (evicted) markOverflowedRemoteSpawnSession(evicted.deviceId, evicted.sessionId);
  }
}

async function trimHistory(): Promise<void> {
  let changed = false;
  let earliestRetry = Infinity;
  trimPending = false;
  clearTimeout(retryTimer);
  try {
    for (const id of [...cacheSizes.keys()]) {
      if (!localOverBudget()) break;
      const entry = byCallId.get(id);
      if (entry?.status !== 'ready' || entry.remote) continue;
      const now = Date.now();
      const protectedUntil = localCardProtectionUntil(id, entry, now);
      if (protectedUntil > now) {
        if (Number.isFinite(protectedUntil)) earliestRetry = Math.min(earliestRetry, protectedUntil);
        continue;
      }
      if (!historyEntries.has(entry)) {
        const retryAt = verifyAfter.get(entry) ?? 0;
        if (retryAt > now) {
          earliestRetry = Math.min(earliestRetry, retryAt);
          continue;
        }
        const saved = await window.electronAPI?.ghosts?.getCard?.(id).catch(() => null);
        if (!saved?.card || saved.card.html !== entry.html || saved.card.ghostId !== entry.ghostId) {
          const next = Date.now() + 60_000;
          verifyAfter.set(entry, next);
          earliestRetry = Math.min(earliestRetry, next);
          continue;
        }
        if (byCallId.get(id) !== entry || localCardProtectionUntil(id, entry, Date.now()) > Date.now()) continue;
      }
      if (entry.sessionId) loadedSessions.delete(entry.sessionId);
      deleteCachedCardSize(id);
      byCallId.delete(id);
      changed = true;
    }

    if (remoteOverBudget()) {
      const now = Date.now();
      for (const id of [...remoteCacheSizes.keys()]) {
        if (!remoteOverBudget()) break;
        const entry = byCallId.get(id);
        if (entry?.status !== 'ready' || !entry.remote) continue;
        const protectedUntil = remoteCardProtectionUntil(id, entry, now);
        if (protectedUntil > now) {
          if (Number.isFinite(protectedUntil)) earliestRetry = Math.min(earliestRetry, protectedUntil);
          continue;
        }
        if (id.includes(GHOST_CARD_SPAWN_SEP)) {
          rememberEvictedRemoteSpawn(id, entry.remote.deviceId, entry.remote.sessionId);
        }
        deleteCachedCardSize(id);
        byCallId.delete(id);
        remoteAttempted.delete(id);
        remoteRetryAt.delete(id);
        remoteUnread.delete(id);
        changed = true;
      }
    }
  } finally {
    trimScheduled = false;
    const rerun = trimPending;
    trimPending = false;
    if (rerun && (localOverBudget() || remoteOverBudget())) {
      scheduleTrim();
    } else if ((localOverBudget() || remoteOverBudget()) && Number.isFinite(earliestRetry)) {
      retryTimer = setTimeout(scheduleTrim, Math.max(0, earliestRetry - Date.now()));
    }
    if (changed) bump();
  }
}

export function retainLocalCardSession(sessionId: string): () => void {
  localViews.set(sessionId, (localViews.get(sessionId) ?? 0) + 1);
  if (!viewedIds.has(sessionId)) viewedIds.set(sessionId, new Set());
  ensureSessionCards(sessionId);
  return () => {
    const count = (localViews.get(sessionId) ?? 1) - 1;
    if (count) localViews.set(sessionId, count);
    else {
      localViews.delete(sessionId);
      viewedIds.delete(sessionId);
    }
    scheduleTrim();
  };
}

function bump(pendingPush?: PendingPush): void {
  version += 1;
  snapshot = { version, byCallId, liveCards };
  for (const cb of [...listeners]) cb(pendingPush);
}

function sweepLive(now: number): void {
  const fresh = liveCards.filter((c) => now - c.receivedAt < LIVE_CARD_TTL_MS);
  if (fresh.length !== liveCards.length) liveCards = fresh;
}

export function ingestCardPush(payload: {
  callId: string;
  sessionId?: string | null;
  ghostId: string;
  logicalGhostId?: string;
  toolUseId: string | null;
  startupToolName?: string;
  html: string;
  animatedHtml?: string | null;
  height: number;
  state?: 'working' | 'done' | null;
  turnCard?: boolean;
  updatedAt?: number;
}): void {
  const now = Date.now();
  sweepLive(now);
  const previous = byCallId.get(payload.callId);
  setReady(payload.callId, {
    status: 'ready',
    ghostId: payload.ghostId,
    sessionId: payload.sessionId ?? (previous?.status === 'ready' ? previous.sessionId : undefined),
    html: payload.html,
    ...(payload.animatedHtml ? { animatedHtml: payload.animatedHtml } : {}),
    height: payload.height,
    updatedAt: payload.updatedAt ?? now,
    ...(payload.state ? { state: payload.state } : {}),
  });
  if (payload.turnCard) {
    bump();
    return;
  }
  if (payload.callId.includes(GHOST_CARD_SPAWN_SEP)) {
    bump();
    return;
  }
  const existing = liveCards.findIndex((c) => c.callId === payload.callId);
  if (existing >= 0) {
    liveCards = liveCards.map((c, i) =>
      i === existing ? { ...c, ...(payload.sessionId !== undefined ? { sessionId: payload.sessionId } : {}), receivedAt: now } : c,
    );
  } else {
    liveCards = [
      ...liveCards,
      {
        callId: payload.callId,
        sessionId: payload.sessionId,
        ghostId: payload.ghostId,
        ...(payload.logicalGhostId !== undefined ? { logicalGhostId: payload.logicalGhostId } : {}),
        toolUseId: payload.toolUseId,
        ...(payload.startupToolName ? { startupToolName: payload.startupToolName } : {}),
        receivedAt: now,
      },
    ];
  }
  bump();
}

export function ensureSessionCards(sessionId: string): void {
  if (!sessionId || loadedSessions.has(sessionId)) return;
  loadedSessions.add(sessionId);
  ensureSubscribed();
  const api = (window as unknown as {
    electronAPI?: {
      ghosts?: {
        listCardsBySession?: (id: string) => Promise<{
          cards: Array<{ callId: string; ghostId: string; html: string; height: number; updatedAt?: number }>;
        }>;
      };
    };
  }).electronAPI;
  if (!api?.ghosts?.listCardsBySession) return;
  void api.ghosts
    .listCardsBySession(sessionId)
    .then(({ cards }) => {
      let changed = false;
      for (const c of cards) {
        const cur = byCallId.get(c.callId);
        if (cur?.status === 'ready') {
          if (!cur.sessionId) { setReady(c.callId, { ...cur, sessionId }); changed = true; }
          continue;
        }
        setReady(c.callId, { status: 'ready', sessionId, ghostId: c.ghostId, html: c.html, height: c.height, updatedAt: c.updatedAt }, true);
        changed = true;
      }
      if (changed) bump();
    })
    .catch(() => {
      loadedSessions.delete(sessionId);
    });
}

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  const api = (window as unknown as {
    electronAPI?: { ghosts?: { onCardUpdated?: (cb: (p: never) => void) => () => void } };
  }).electronAPI;
  api?.ghosts?.onCardUpdated?.((payload) => ingestCardPush(payload as Parameters<typeof ingestCardPush>[0]));
  window.electronAPI?.ghosts?.onCardPending?.((payload) => {
    ingestCardPending(payload.callId, payload.pending);
  });
  unsubscribePendingHost = observePendingRecovery();
  unsubscribePendingOwner = subscribeDataOwnerGeneration(() => {
    pendingSnapshotReads.clear();
    pendingRecoveryFailure = undefined;
    remoteSpawnDiscoveryFailure = undefined;
    localPending.clear();
    localReportSeq.clear();
    remoteRetryAt.clear();
    remoteAttempted.clear();
    remoteUnread.clear();
    remoteEvictedSpawns.clear();
    remoteOverflowedSpawnSessions.clear();
    remoteEvictedSpawnGlobalOverflow = false;
    remoteSpawnDiscoveries.clear();
    remoteSpawnsDiscovered.clear();
    clearRemoteRestoreQueues();
    scheduleTrim();
    void refreshGhostCardPending();
    bump();
  });
  void refreshGhostCardPending();
}

function observePendingRecovery(): (() => void) | undefined {
  const host = window.electronAPI?.hostClientMode ? window.electronAPI.hostConnection : undefined;
  if (host?.client !== 'desktop') return undefined;
  let recovery: number | undefined;
  let connected: number | undefined;
  let needed = false;
  let reading: { connection: number } | undefined;
  return host.onStateChanged((state) => {
    if (recovery !== undefined && state.recovery !== recovery) {
      needed = true;
      reading = undefined;
    }
    recovery = state.recovery;
    if (state.status !== 'connected') {
      if (connected !== undefined) pendingSnapshotReads.clear();
      reading = undefined;
      return;
    }
    if (connected !== undefined && connected !== state.connection) pendingSnapshotReads.clear();
    connected = state.connection;
    if (!needed || reading?.connection === state.connection) return;
    const attempt = { connection: state.connection };
    reading = attempt;
    void recoverGhostCardPending().then((recovered) => {
      if (reading !== attempt) return;
      reading = undefined;
      if (recovered) needed = false;
    });
  });
}

function recoveryErrorCode(error: unknown): string | null {
  const code = extractIpcError(error)?.code;
  if (code === 'CONNECTION_CANCELLED' || code === 'OWNER_CHANGED') return null;
  if (error instanceof Error || error instanceof DOMException) {
    if (error.name === 'AbortError' || /^Error invoking remote method '[^']*': AbortError:/.test(error.message)) return null;
  }
  return code ?? 'UNKNOWN';
}

function notePendingRecovery(failure: { phase: 'read' | 'validate' | 'apply'; code: string } | null): void {
  const next = failure ? `${failure.phase}:${failure.code}` : undefined;
  if (next === pendingRecoveryFailure) return;
  pendingRecoveryFailure = next;
  if (failure) log.warn('card pending recovery failed', failure);
  else log.info('card pending recovery restored');
}

async function recoverGhostCardPending(): Promise<boolean> {
  const ghosts = window.electronAPI?.ghosts;
  const owner = getDataOwnerGeneration();
  pendingSnapshotReads.clear();
  if (!ghosts?.getCardPendingSnapshot) return false;
  const before = new Map(localPending);
  const pushed = new Set<string>();
  pendingSnapshotReads.add(pushed);
  let phase: 'read' | 'validate' | 'apply' = 'read';
  const isCurrent = () => pendingSnapshotReads.has(pushed) && isDataOwnerGenerationCurrent(owner);
  try {
    const views = await ghosts.getCardPendingSnapshot();
    if (!isCurrent()) return false;
    phase = 'validate';
    if (!views || typeof views !== 'object' || Array.isArray(views)) {
      notePendingRecovery({ phase, code: 'INVALID_SNAPSHOT' });
      return false;
    }
    phase = 'apply';
    let changed = false;
    for (const [callId, view] of Object.entries(views)) {
      if (!pushed.has(callId) && storeCardPending(callId, view, pushed)) changed = true;
    }
    for (const [callId, view] of before) {
      if (!isGhostCardPendingLocking(view) || pushed.has(callId) || Object.hasOwn(views, callId)
        || localPending.get(callId)?.clickId !== view.clickId) continue;
      if (storeCardPending(callId, null, pushed)) changed = true;
    }
    if (changed) bump();
    if (isCurrent()) notePendingRecovery(null);
    return true;
  } catch (error) {
    const code = isCurrent() ? recoveryErrorCode(error) : null;
    if (code) notePendingRecovery({ phase, code });
    return false;
  } finally {
    pendingSnapshotReads.delete(pushed);
  }
}

export async function refreshGhostCardPending(
  targetCallId?: string,
  onTargetView?: (view: GhostCardPendingView | undefined) => void,
): Promise<boolean> {
  const ghosts = window.electronAPI?.ghosts;
  if (!ghosts?.getCardPendingSnapshot || (targetCallId !== undefined && !ghosts.onCardPending)) return false;
  const owner = getDataOwnerGeneration();
  const superseded = new Set<string>();
  pendingSnapshotReads.add(superseded);
  try {
    const views = await ghosts.getCardPendingSnapshot();
    if (!pendingSnapshotReads.has(superseded) || !isDataOwnerGenerationCurrent(owner) || !views) return false;
    if (targetCallId !== undefined) {
      const view = views[targetCallId];
      onTargetView?.(view);
      if (!view?.label || !isGhostCardPendingLocking(view)) return false;
      if (!superseded.has(targetCallId) && storeCardPending(targetCallId, view, superseded)) bump();
      return true;
    }
    let changed = false;
    for (const [callId, view] of Object.entries(views)) {
      if (!superseded.has(callId) && storeCardPending(callId, view, superseded)) changed = true;
    }
    if (changed) bump();
    return changed;
  } catch {
    return false;
  } finally {
    pendingSnapshotReads.delete(superseded);
  }
}

export function ingestCardPending(callId: string, pending: GhostCardPendingView | null): void {
  if (storeCardPending(callId, pending)) bump({ callId, pending });
}

function storeCardPending(callId: string, pending: GhostCardPendingView | null, sourceRead?: Set<string>): boolean {
  for (const read of pendingSnapshotReads) {
    if (read === sourceRead) break;
    read.add(callId);
  }
  const wasLocking = isGhostCardPendingLocking(localPending.get(callId));
  if (!pending) {
    const deleted = localPending.delete(callId);
    if (wasLocking) scheduleTrim();
    return deleted;
  }
  if (localPending.get(callId)?.clickId !== pending.clickId)
    localReportSeq.set(callId, (localReportSeq.get(callId) ?? 0) + 1);
  localPending.set(callId, pending);
  if (wasLocking && !isGhostCardPendingLocking(pending)) scheduleTrim();
  return true;
}

export function getGhostCardPending(callId: string): GhostCardPendingView | null | undefined {
  const entry = byCallId.get(callId);
  if (entry?.status === 'ready' && entry.remote) return entry.remote.pending;
  return localPending.get(callId) ?? null;
}

export function getGhostCardReportSeq(callId: string): number | undefined {
  const entry = byCallId.get(callId);
  if (entry?.status === 'ready' && entry.remote) return undefined;
  if (!window.electronAPI?.ghosts?.onCardPending) return undefined;
  return localReportSeq.get(callId) ?? 0;
}

export function subscribeGhostCards(cb: (push?: PendingPush) => void): () => void {
  ensureSubscribed();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getGhostCardSnapshot(): GhostCardSnapshot {
  return snapshot;
}

export function getGhostCardEntry(callId: string): GhostCardEntry | undefined {
  return byCallId.get(callId);
}

export function listSpawnCards(
  rootCallId: string,
): Array<{ callId: string; entry: Extract<GhostCardEntry, { status: 'ready' }> }> {
  const prefix = rootCallId + GHOST_CARD_SPAWN_SEP;
  const out: Array<{ callId: string; entry: Extract<GhostCardEntry, { status: 'ready' }> }> = [];
  for (const [callId, entry] of byCallId) {
    if (entry.status === 'ready' && callId.startsWith(prefix)) out.push({ callId, entry });
  }
  out.sort((a, b) => (a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0));
  return out;
}

export function ensureCard(callId: string, sessionId?: string): void {
  if (!callId) return;
  if (sessionId) viewedIds.get(sessionId)?.add(callId);
  const existing = byCallId.get(callId);
  if (existing) {
    if (existing.status === 'ready' && !existing.sessionId && sessionId)
      setReady(callId, { ...existing, sessionId });
    return;
  }
  ensureSubscribed();
  byCallId.set(callId, { status: 'loading' });
  const api = (window as unknown as {
    electronAPI?: {
      ghosts?: {
        getCard?: (id: string) => Promise<{
          card: { ghostId: string; html: string; height: number; updatedAt?: number } | null;
        }>;
      };
    };
  }).electronAPI;
  if (!api?.ghosts?.getCard) {
    byCallId.set(callId, { status: 'missing' });
    bump();
    return;
  }
  void api.ghosts
    .getCard(callId)
    .then(({ card }) => {
      const current = byCallId.get(callId);
      if (current && current.status === 'ready') return;
      if (card) setReady(callId, { status: 'ready', sessionId, ghostId: card.ghostId, html: card.html, height: card.height, updatedAt: card.updatedAt }, true);
      else byCallId.set(callId, { status: 'missing' });
      bump();
    })
    .catch(() => {
      if (byCallId.get(callId)?.status === 'ready') return;
      byCallId.set(callId, { status: 'missing' });
      bump();
    });
}

export function noteCardMeasuredHeight(callId: string, measured: number): void {
  const entry = byCallId.get(callId);
  if (!entry || entry.status !== 'ready' || entry.height === measured) return;
  setReady(callId, { ...entry, height: measured });
  bump();
}

const unsupportedRemoteHosts = new Set<string>();
const remoteRetryAt = new Map<string, number>();
const remoteAttempted = new Set<string>();
const remoteUnread = new Map<string, { deviceId: string; sessionId: string }>();
const remoteEvictedSpawns = new Map<string, { deviceId: string; sessionId: string }>();
const remoteOverflowedSpawnSessions = new Set<string>();
let remoteEvictedSpawnGlobalOverflow = false;
const remoteSpawnDiscoveries = new Map<string, symbol>();
const remoteSpawnsDiscovered = new Map<string, Set<string>>();
let remoteSpawnDiscoveryFailure: string | undefined;

function noteRemoteSpawnDiscovery(failure: { phase: 'list' | 'validate'; code: string } | null): void {
  const next = failure ? `${failure.phase}:${failure.code}` : undefined;
  if (next === remoteSpawnDiscoveryFailure) return;
  remoteSpawnDiscoveryFailure = next;
  if (failure) log.warn('remote spawn card discovery failed', failure);
  else log.info('remote spawn card discovery restored');
}
type RemoteRestoreEntry =
  | {
      kind: 'read';
      deviceId: string;
      sessionId: string;
      callId: string;
      owner: ReturnType<typeof getDataOwnerGeneration>;
      requireRetained: boolean;
    }
  | {
      kind: 'discover';
      deviceId: string;
      sessionId: string;
      rootCallId: string;
      owner: ReturnType<typeof getDataOwnerGeneration>;
      requireRetained: true;
    };
const remotePriorityQueues = new Map<string, Map<string, RemoteRestoreEntry>>();
const remoteRestoreQueues = new Map<string, Map<string, RemoteRestoreEntry>>();
const remoteRestoreInFlight = new Map<string, Set<symbol>>();
const REMOTE_RETRY_MS = 30_000;
const remoteReads = new Map<string, Promise<void>>();
let remoteSubscribed = false;
const remoteViews = new Map<string, number>();
const remoteDirty = new Set<string>();
const remoteSessionKey = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);
const remoteReadQueueKey = (callId: string) => `read\n${callId}`;
const remoteDiscoveryQueueKey = (sessionId: string, rootCallId: string) => `discover\n${sessionId}\n${rootCallId}`;

function clearRemoteRecoveryState(callId: string): void {
  remoteRetryAt.delete(callId);
  remoteUnread.delete(callId);
  remoteEvictedSpawns.delete(callId);
}

function markUnsupportedRemoteHost(deviceId: string): void {
  unsupportedRemoteHosts.add(deviceId);
  for (const [callId, source] of remoteUnread) {
    if (source.deviceId === deviceId) {
      remoteUnread.delete(callId);
      remoteRetryAt.delete(callId);
    }
  }
  for (const [callId, source] of remoteEvictedSpawns) {
    if (source.deviceId === deviceId) {
      remoteEvictedSpawns.delete(callId);
    }
  }
}

function preserveDroppedQueuedRemoteRead(
  entry: Extract<RemoteRestoreEntry, { kind: 'read' }>,
): boolean {
  let clearedLoading = false;
  if (byCallId.get(entry.callId)?.status === 'loading' && !remoteReads.has(`${entry.deviceId}\n${entry.callId}`)) {
    byCallId.delete(entry.callId);
    remoteAttempted.delete(entry.callId);
    clearedLoading = true;
  }
  if (
    entry.callId.includes(GHOST_CARD_SPAWN_SEP)
    && byCallId.get(entry.callId)?.status !== 'ready'
    && !unsupportedRemoteHosts.has(entry.deviceId)
  ) {
    rememberEvictedRemoteSpawn(entry.callId, entry.deviceId, entry.sessionId);
  }
  return clearedLoading;
}

function nextQueuedRemoteRead(deviceId: string): RemoteRestoreEntry | undefined {
  for (const queues of [remotePriorityQueues, remoteRestoreQueues]) {
    const queue = queues.get(deviceId);
    if (!queue) continue;
    const next = queue.entries().next().value;
    if (!next) {
      queues.delete(deviceId);
      continue;
    }
    const [queueKey, entry] = next;
    queue.delete(queueKey);
    if (queue.size === 0) queues.delete(deviceId);
    return entry;
  }
  return undefined;
}

function drainRemoteRestoreQueue(deviceId: string): void {
  let active = remoteRestoreInFlight.get(deviceId);
  let snapshotChanged = false;
  while ((active?.size ?? 0) < MAX_REMOTE_RESTORE_CONCURRENCY) {
    const entry = nextQueuedRemoteRead(deviceId);
    if (!entry) break;
    if (!isDataOwnerGenerationCurrent(entry.owner)) continue;
    if (unsupportedRemoteHosts.has(entry.deviceId)) {
      if (entry.kind === 'read' && byCallId.get(entry.callId)?.status === 'loading') {
        if (entry.callId.includes(GHOST_CARD_SPAWN_SEP)) {
          byCallId.delete(entry.callId);
          remoteAttempted.delete(entry.callId);
        } else {
          byCallId.set(entry.callId, { status: 'missing' });
        }
        snapshotChanged = true;
      }
      continue;
    }
    if (entry.requireRetained && !remoteViews.has(remoteSessionKey(entry.deviceId, entry.sessionId))) {
      if (entry.kind === 'read' && preserveDroppedQueuedRemoteRead(entry)) {
        snapshotChanged = true;
      }
      continue;
    }
    if (!active) {
      active = new Set();
      remoteRestoreInFlight.set(deviceId, active);
    }
    const token = Symbol();
    const bucket = active;
    bucket.add(token);
    const task = entry.kind === 'read'
      ? readRemoteCard(entry.deviceId, entry.sessionId, entry.callId)
      : discoverRemoteSpawnCards(entry.deviceId, entry.sessionId, entry.rootCallId);
    void task.finally(() => {
      bucket.delete(token);
      if (bucket.size === 0 && remoteRestoreInFlight.get(deviceId) === bucket) {
        remoteRestoreInFlight.delete(deviceId);
      }
      drainRemoteRestoreQueue(deviceId);
    });
  }
  if (snapshotChanged) bump();
}

function enqueueRemoteRead(
  deviceId: string,
  sessionId: string,
  callId: string,
  options: { priority?: boolean; requireRetained?: boolean } = {},
): void {
  const priority = options.priority ?? false;
  const requireRetained = options.requireRetained ?? true;
  if (unsupportedRemoteHosts.has(deviceId)) return;
  if (requireRetained && !remoteViews.has(remoteSessionKey(deviceId, sessionId))) return;
  const readKey = `${deviceId}\n${callId}`;
  if (remoteReads.has(readKey)) {
    remoteDirty.add(readKey);
    return;
  }
  const queueKey = remoteReadQueueKey(callId);
  const priorityQueue = remotePriorityQueues.get(deviceId);
  if (priority) {
    const normalQueue = remoteRestoreQueues.get(deviceId);
    if (normalQueue?.delete(queueKey) && normalQueue.size === 0) remoteRestoreQueues.delete(deviceId);
    let target = priorityQueue;
    if (!target) {
      target = new Map();
      remotePriorityQueues.set(deviceId, target);
    }
    if (!target.has(queueKey)) {
      target.set(queueKey, { kind: 'read', deviceId, sessionId, callId, owner: getDataOwnerGeneration(), requireRetained });
    }
  } else if (!priorityQueue?.has(queueKey)) {
    let target = remoteRestoreQueues.get(deviceId);
    if (!target) {
      target = new Map();
      remoteRestoreQueues.set(deviceId, target);
    }
    if (!target.has(queueKey)) {
      target.set(queueKey, { kind: 'read', deviceId, sessionId, callId, owner: getDataOwnerGeneration(), requireRetained });
    }
  }
  drainRemoteRestoreQueue(deviceId);
}

function enqueueRemoteSpawnDiscovery(deviceId: string, sessionId: string, rootCallId: string): void {
  if (rootCallId.includes(GHOST_CARD_SPAWN_SEP) || unsupportedRemoteHosts.has(deviceId)) return;
  if (!needsRemoteSpawnDiscovery(deviceId, sessionId)) return;
  if (!window.electronAPI?.deviceLink?.invoke) return;
  const sessionKey = remoteSessionKey(deviceId, sessionId);
  if (!remoteViews.has(sessionKey)) return;
  if (remoteSpawnsDiscovered.get(sessionKey)?.has(rootCallId)) return;
  const discoveryKey = `${sessionKey}\n${rootCallId}`;
  if (remoteSpawnDiscoveries.has(discoveryKey)) return;
  const queueKey = remoteDiscoveryQueueKey(sessionId, rootCallId);
  let target = remoteRestoreQueues.get(deviceId);
  if (!target) {
    target = new Map();
    remoteRestoreQueues.set(deviceId, target);
  }
  if (!target.has(queueKey)) {
    target.set(queueKey, {
      kind: 'discover',
      deviceId,
      sessionId,
      rootCallId,
      owner: getDataOwnerGeneration(),
      requireRetained: true,
    });
  }
  drainRemoteRestoreQueue(deviceId);
}

function clearRemoteRestoreQueues(): void {
  for (const queue of remotePriorityQueues.values()) {
    for (const entry of queue.values()) {
      if (
        entry.kind === 'read'
        && byCallId.get(entry.callId)?.status === 'loading'
        && !remoteReads.has(`${entry.deviceId}\n${entry.callId}`)
      ) {
        byCallId.delete(entry.callId);
        remoteAttempted.delete(entry.callId);
      }
    }
  }
  remotePriorityQueues.clear();
  remoteRestoreQueues.clear();
}

function dropRemoteRestoreQueueForSession(deviceId: string, sessionId: string): void {
  let clearedLoading = false;
  for (const queues of [remotePriorityQueues, remoteRestoreQueues]) {
    const queue = queues.get(deviceId);
    if (!queue) continue;
    for (const [queueKey, entry] of queue) {
      if (entry.sessionId !== sessionId) continue;
      queue.delete(queueKey);
      if (entry.kind === 'read' && preserveDroppedQueuedRemoteRead(entry)) {
        clearedLoading = true;
      }
    }
    if (queue.size === 0) queues.delete(deviceId);
  }
  if (clearedLoading) bump();
}

export function isRemoteCardSessionRetained(deviceId: string, sessionId: string): boolean {
  return remoteViews.has(remoteSessionKey(deviceId, sessionId));
}

export function retainRemoteCardSession(deviceId: string, sessionId: string): () => void {
  const key = remoteSessionKey(deviceId, sessionId);
  const count = remoteViews.get(key) ?? 0;
  remoteViews.set(key, count + 1);
  ensureRemoteSubscribed();
  if (!count) {
    for (const [callId, entry] of byCallId) {
      if (entry.status === 'ready' && entry.remote?.deviceId === deviceId && entry.remote.sessionId === sessionId)
        enqueueRemoteRead(deviceId, sessionId, callId);
    }
    for (const [callId, source] of remoteUnread) {
      if (source.deviceId === deviceId && source.sessionId === sessionId)
        enqueueRemoteRead(deviceId, sessionId, callId);
    }
    for (const [callId, source] of [...remoteEvictedSpawns]) {
      if (source.deviceId === deviceId && source.sessionId === sessionId && !remoteUnread.has(callId))
        enqueueRemoteRead(deviceId, sessionId, callId);
    }
  }
  return () => {
    const remaining = (remoteViews.get(key) ?? 1) - 1;
    if (remaining) remoteViews.set(key, remaining);
    else {
      remoteViews.delete(key);
      remoteSpawnsDiscovered.delete(key);
      dropRemoteRestoreQueueForSession(deviceId, sessionId);
    }
    scheduleTrim();
  };
}

async function discoverRemoteSpawnCards(deviceId: string, sessionId: string, rootCallId: string): Promise<void> {
  if (rootCallId.includes(GHOST_CARD_SPAWN_SEP) || unsupportedRemoteHosts.has(deviceId)) return;
  if (!needsRemoteSpawnDiscovery(deviceId, sessionId)) return;
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return;
  const sessionKey = remoteSessionKey(deviceId, sessionId);
  if (!remoteViews.has(sessionKey)) return;
  if (remoteSpawnsDiscovered.get(sessionKey)?.has(rootCallId)) return;
  const discoveryKey = `${sessionKey}\n${rootCallId}`;
  if (remoteSpawnDiscoveries.has(discoveryKey)) return;
  const owner = getDataOwnerGeneration();
  const prefix = rootCallId + GHOST_CARD_SPAWN_SEP;
  const token = Symbol();
  remoteSpawnDiscoveries.set(discoveryKey, token);
  try {
    const seenCursors = new Set<string>();
    const discovered = new Set<string>();
    let cursor: string | undefined;
    let completed = false;
    for (let page = 0; page < MAX_REMOTE_SPAWN_DISCOVERY_PAGES; page += 1) {
      const raw = await invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] },
        collectionId: 'plugin-results',
        query: JSON.stringify([sessionId, rootCallId]),
        ...(cursor ? { cursor } : {}),
        limit: REMOTE_SPAWN_DISCOVERY_PAGE_SIZE,
      }]);
      if (!isDataOwnerGenerationCurrent(owner) || !remoteViews.has(sessionKey)) return;
      const response = raw as {
        collectionId?: unknown;
        items?: Array<{ ref?: { collectionId?: unknown; kind?: unknown; id?: unknown } }>;
        nextCursor?: unknown;
      } | null;
      if (response?.collectionId !== 'plugin-results' || !Array.isArray(response.items)) {
        noteRemoteSpawnDiscovery({ phase: 'validate', code: 'INVALID_RESPONSE' });
        return;
      }
      for (const item of response.items.slice(0, REMOTE_SPAWN_DISCOVERY_PAGE_SIZE)) {
        if (item?.ref?.collectionId !== 'plugin-results' || item.ref.kind !== 'card' || typeof item.ref.id !== 'string') continue;
        let ids: unknown;
        try { ids = JSON.parse(item.ref.id); } catch { continue; }
        if (!Array.isArray(ids) || ids.length !== 2 || ids[0] !== sessionId) continue;
        const spawnCallId = ids[1];
        if (typeof spawnCallId !== 'string' || !spawnCallId.startsWith(prefix) || spawnCallId.length > 128) continue;
        if (discovered.has(spawnCallId)) continue;
        discovered.add(spawnCallId);
        if (byCallId.get(spawnCallId)?.status !== 'ready' && !remoteReads.has(`${deviceId}\n${spawnCallId}`)) {
          enqueueRemoteRead(deviceId, sessionId, spawnCallId);
        }
      }
      const nextCursor = typeof response.nextCursor === 'string' && response.nextCursor.length > 0 ? response.nextCursor : undefined;
      if (!nextCursor) {
        completed = true;
        break;
      }
      if (seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    if (completed && isDataOwnerGenerationCurrent(owner) && remoteViews.has(sessionKey)) {
      noteRemoteSpawnDiscovery(null);
      let roots = remoteSpawnsDiscovered.get(sessionKey);
      if (!roots) {
        roots = new Set();
        remoteSpawnsDiscovered.set(sessionKey, roots);
      }
      roots.add(rootCallId);
    }
  } catch (error) {
    const isCurrent = isDataOwnerGenerationCurrent(owner) && remoteViews.has(sessionKey);
    const code = isCurrent ? recoveryErrorCode(error) : null;
    if (code) noteRemoteSpawnDiscovery({ phase: 'list', code });
    return;
  } finally {
    if (remoteSpawnDiscoveries.get(discoveryKey) === token) remoteSpawnDiscoveries.delete(discoveryKey);
  }
}

function readRemoteCard(deviceId: string, sessionId: string, callId: string): Promise<void> {
  const key = `${deviceId}\n${callId}`;
  const running = remoteReads.get(key);
  if (running) { remoteDirty.add(key); return running; }
  const owner = getDataOwnerGeneration();
  const read = (async () => {
    let result: Awaited<ReturnType<typeof window.electronAPI.ghosts.getRemoteCard>> | null = null;
    try {
      result = await window.electronAPI.ghosts.getRemoteCard(deviceId, sessionId, callId);
    } catch {
      result = null;
    }
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const current = byCallId.get(callId);
    const card = result?.card;
    const isSpawn = callId.includes(GHOST_CARD_SPAWN_SEP);
    if (card) {
      clearRemoteRecoveryState(callId);
      const html = withRemoteCardMedia(card.html, deviceId);
      setReady(callId, {
        status: 'ready',
        ghostId: card.ghostId,
        sessionId,
        html,
        height: current?.status === 'ready' && current.html === html ? current.height : card.height,
        updatedAt: Date.now(),
        remote: { deviceId, sessionId, revision: card.revision, externalLinks: card.externalLinks, ...(card.mailUpload ? { mailUpload: true } : {}),
          ...(card.pending !== undefined ? { pending: card.pending } : {}) },
      });
      bump();
      if (!isSpawn) {
        if (remoteViews.has(remoteSessionKey(deviceId, sessionId))) {
          const spawnPrefix = callId + GHOST_CARD_SPAWN_SEP;
          for (const [spawnCallId, source] of [...remoteEvictedSpawns]) {
            if (
              source.deviceId === deviceId
              && source.sessionId === sessionId
              && spawnCallId.startsWith(spawnPrefix)
              && byCallId.get(spawnCallId)?.status !== 'ready'
              && !remoteReads.has(`${deviceId}\n${spawnCallId}`)
            ) {
              enqueueRemoteRead(deviceId, sessionId, spawnCallId);
            }
          }
        }
        enqueueRemoteSpawnDiscovery(deviceId, sessionId, callId);
      }
      return;
    }
    if (result?.unsupported) {
      markUnsupportedRemoteHost(deviceId);
      clearRemoteRecoveryState(callId);
    } else if (!result || result.failed) {
      if (isSpawn) {
        remoteRetryAt.delete(callId);
        remoteUnread.delete(callId);
        if (current?.status === 'ready') return;
        rememberEvictedRemoteSpawn(callId, deviceId, sessionId);
        if (current !== undefined) {
          deleteCachedCardSize(callId);
          byCallId.delete(callId);
          remoteAttempted.delete(callId);
          bump();
        }
        return;
      }
      remoteRetryAt.set(callId, Date.now() + REMOTE_RETRY_MS);
      remoteUnread.set(callId, { deviceId, sessionId });
    } else {
      clearRemoteRecoveryState(callId);
    }
    if (current?.status === 'ready' && (!result || result.failed)) return;
    if (isSpawn) {
      if (current !== undefined) {
        deleteCachedCardSize(callId);
        byCallId.delete(callId);
        remoteAttempted.delete(callId);
        bump();
      }
      return;
    }
    if (current?.status !== 'missing') {
      deleteCachedCardSize(callId);
      byCallId.set(callId, { status: 'missing' });
      bump();
    }
  })().finally(() => {
    remoteReads.delete(key);
    const changed = remoteDirty.delete(key);
    if (changed && isDataOwnerGenerationCurrent(owner) && remoteViews.has(remoteSessionKey(deviceId, sessionId)))
      enqueueRemoteRead(deviceId, sessionId, callId);
    else
      scheduleTrim();
  });
  remoteReads.set(key, read);
  return read;
}

function ensureRemoteSubscribed(): void {
  if (remoteSubscribed) return;
  const api = window.electronAPI?.deviceLink;
  if (!api?.onRemotePush) return;
  remoteSubscribed = true;
  api.onRemotePush((push, stamp) => {
    if (push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
    const changed = parseRemoteResourceChangedPayload(push.payload);
    if (changed?.collectionId !== 'plugin-results') return;
    for (const ref of changed.resourceRefs ?? []) {
      if (ref.kind !== 'card') continue;
      let ids: unknown;
      try { ids = JSON.parse(ref.id); } catch { continue; }
      if (!Array.isArray(ids) || ids.length !== 2 || typeof ids[0] !== 'string' || typeof ids[1] !== 'string') continue;
      const [sessionId, callId] = ids as [string, string];
      if (!callId || callId.length > 128) continue;
      if (!remoteViews.has(remoteSessionKey(push.deviceId, sessionId)) || unsupportedRemoteHosts.has(push.deviceId)) continue;
      const entry = byCallId.get(callId);
      const reading = remoteReads.has(`${push.deviceId}\n${callId}`);
      const known = entry?.status === 'ready' && entry.remote?.deviceId === push.deviceId && entry.remote.sessionId === sessionId;
      if (entry?.status === 'ready' && !known) continue;
      const isSpawn = callId.includes(GHOST_CARD_SPAWN_SEP);
      const rootCallId = isSpawn ? ghostCardRootCallId(callId) : '';
      if (isSpawn && !rootCallId) continue;
      const root = isSpawn ? byCallId.get(rootCallId) : undefined;
      const rootReadyForPush = root?.status === 'ready' && root.remote?.deviceId === push.deviceId && root.remote.sessionId === sessionId;
      if (isSpawn && root?.status === 'ready' && !rootReadyForPush) continue;
      const spawned = !entry && rootReadyForPush;
      const unread = remoteUnread.get(callId);
      const retried = unread?.deviceId === push.deviceId && unread.sessionId === sessionId;
      if (known || spawned || retried || reading) {
        enqueueRemoteRead(push.deviceId, sessionId, callId);
      } else if (!entry && isSpawn) {
        rememberEvictedRemoteSpawn(callId, push.deviceId, sessionId);
      }
    }
  });
}

export function ensureRemoteCard(deviceId: string, sessionId: string, callId: string, options: { force?: boolean } = {}): void {
  if (!callId || !deviceId || !sessionId) return;
  const entry = byCallId.get(callId);
  if (remoteReads.has(`${deviceId}\n${callId}`) || entry?.status === 'ready') return;
  if (!options.force && entry?.status === 'missing' && remoteAttempted.has(callId) && (remoteRetryAt.get(callId) ?? Infinity) > Date.now()) return;
  ensureSubscribed();
  ensureRemoteSubscribed();
  if (unsupportedRemoteHosts.has(deviceId)) {
    if (!callId.includes(GHOST_CARD_SPAWN_SEP) && entry?.status !== 'missing') {
      byCallId.set(callId, { status: 'missing' });
      bump();
    }
    return;
  }
  remoteRetryAt.delete(callId);
  remoteAttempted.add(callId);
  if (!entry) byCallId.set(callId, { status: 'loading' });
  enqueueRemoteRead(deviceId, sessionId, callId, { priority: true, requireRetained: false });
}

export function isUnloadedRemoteCard(callId: string): boolean {
  return remoteUnread.has(callId) && byCallId.get(callId)?.status !== 'ready';
}

export function refreshRemoteCard(callId: string): void {
  const entry = byCallId.get(callId);
  if (entry?.status === 'ready' && entry.remote)
    enqueueRemoteRead(entry.remote.deviceId, entry.remote.sessionId, callId, { priority: true, requireRetained: false });
}

export function __resetGhostCardStoreForTest(): void {
  byCallId.clear();
  cacheSizes.clear();
  remoteCacheSizes.clear();
  cacheBytes = 0;
  remoteCacheBytes = 0;
  trimScheduled = false;
  trimPending = false;
  localViews.clear();
  viewedIds.clear();
  clearTimeout(retryTimer);
  liveCards = [];
  version = 0;
  snapshot = { version, byCallId, liveCards };
  listeners.clear();
  subscribed = false;
  unsubscribePendingOwner?.();
  unsubscribePendingOwner = undefined;
  unsubscribePendingHost?.();
  unsubscribePendingHost = undefined;
  pendingRecoveryFailure = undefined;
  loadedSessions.clear();
  pendingSnapshotReads.clear();
  localPending.clear();
  localReportSeq.clear();
  unsupportedRemoteHosts.clear();
  remoteRetryAt.clear();
  remoteAttempted.clear();
  remoteUnread.clear();
  remoteEvictedSpawns.clear();
  remoteOverflowedSpawnSessions.clear();
  remoteEvictedSpawnGlobalOverflow = false;
  remoteSpawnDiscoveries.clear();
  remoteSpawnsDiscovered.clear();
  remoteSpawnDiscoveryFailure = undefined;
  remotePriorityQueues.clear();
  remoteRestoreQueues.clear();
  remoteRestoreInFlight.clear();
  remoteReads.clear();
  remoteSubscribed = false;
  remoteViews.clear();
  remoteDirty.clear();
}
