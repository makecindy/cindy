import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  CODEX_DEFAULT_LIMIT_BUCKET,
  UNSAFE_BUCKET_KEYS,
  codexLimitBucketKey,
  isCodexBucketStale,
  matchCodexBucketForModel,
  nextCodexBucketStaleAtMs,
} from '@cindy/maker-shared/codex-usage-buckets';

export {
  CODEX_DEFAULT_LIMIT_BUCKET,
  codexLimitBucketKey,
  isCodexBucketStale,
  matchCodexBucketForModel,
  nextCodexBucketStaleAtMs,
};

export interface RateLimitWindow {
  usedPercent: number;
  windowMinutes?: number | null;
  resetsAt?: number | null;
}

export interface CreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance?: string | null;
}

export interface RateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  credits?: CreditsSnapshot | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
  source?: 'openai-web' | 'codex-app-server' | string | null;
  updatedAt?: number | null;
  accountId?: string | null;
}

export type CodexQuotaSource = 'app-server' | 'openai-web';

interface CodexAccountUsageSlots {
  appServer: RateLimitSnapshot | null;
  appServerBuckets: Record<string, RateLimitSnapshot>;
  web: RateLimitSnapshot | null;
}

interface AccountUsageState {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  pendingReads: Set<{ retain: boolean }>;
  liveListeners: Set<() => void>;
  liveObservers: number;
  hasLiveObservation: boolean;
  liveQueued: Set<object>;
  slots: CodexAccountUsageSlots;
  latestBucketKey: string | null;
  generation: number;
  revision: number;
  subscribed: boolean;
  unsubscribe?: () => void;
}
const accountUsageStates = new Map<string, AccountUsageState>();
let accountUsageOwner = getDataOwnerGeneration();
function accountUsageState(providerId: string): AccountUsageState {
  const owner = getDataOwnerGeneration();
  if (owner !== accountUsageOwner) {
    for (const cached of accountUsageStates.values()) cached.unsubscribe?.();
    accountUsageStates.clear();
    accountUsageOwner = owner;
  }
  let state = accountUsageStates.get(providerId);
  if (!state) {
    state = { owner, pendingReads: new Set(), liveListeners: new Set(), liveObservers: 0,
      hasLiveObservation: false, liveQueued: new Set(), slots: { appServer: null, appServerBuckets: emptyBucketTable(), web: null },
      latestBucketKey: null, generation: 0, revision: 0, subscribed: false };
    accountUsageStates.set(providerId, state);
  }
  return state;
}

function resolveIncrementalBucketKey(incoming: RateLimitSnapshot, state: AccountUsageState): string {
  if (incoming.limitId) return codexLimitBucketKey(incoming);
  return state.latestBucketKey ?? codexLimitBucketKey(incoming);
}

function selectCodexSlot(
  quotaSource: CodexQuotaSource,
  modelId: string | null | undefined,
  state: AccountUsageState,
): RateLimitSnapshot | null {
  if (quotaSource === 'openai-web') return state.slots.web;
  const buckets = state.slots.appServerBuckets;
  if (Object.keys(buckets).length > 0) return matchCodexBucketForModel(buckets, modelId);
  return state.slots.appServer;
}

function readUsageApi(): {
  getAccount?: (agentKind: 'claude-code' | 'codex', providerId?: string) => Promise<unknown | null>;
  onCodexAccountChanged?: (cb: (payload: unknown) => void, providerId?: string) => () => void;
} | undefined {
  return (window as unknown as {
    electronAPI?: {
      maker?: {
        usage?: {
          getAccount?: (agentKind: 'claude-code' | 'codex', providerId?: string) => Promise<unknown | null>;
          onCodexAccountChanged?: (cb: (payload: unknown) => void, providerId?: string) => () => void;
        };
      };
    };
  }).electronAPI?.maker?.usage;
}

function isRateLimitSnapshot(value: unknown): value is RateLimitSnapshot {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeCodexBuckets(raw: Record<string, unknown>): Record<string, RateLimitSnapshot> {
  const out: Record<string, RateLimitSnapshot> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (UNSAFE_BUCKET_KEYS.has(key)) continue;
    if (isRateLimitSnapshot(value)) out[key] = value;
  }
  return out;
}


function emptyBucketTable(): Record<string, RateLimitSnapshot> {
  return Object.create(null) as Record<string, RateLimitSnapshot>;
}

function withCodexBucket(
  buckets: Record<string, RateLimitSnapshot>,
  key: string,
  incoming: RateLimitSnapshot,
): Record<string, RateLimitSnapshot> {
  const next = emptyBucketTable();
  for (const [existingKey, bucket] of Object.entries(buckets)) next[existingKey] = bucket;
  next[key] = mergeCodexAccountUsageSnapshot(buckets[key] ?? null, incoming);
  return next;
}

export function mergeCodexAccountUsageSnapshot(
  previous: RateLimitSnapshot | null,
  incoming: RateLimitSnapshot,
): RateLimitSnapshot {
  if (!previous || (previous.accountId && incoming.accountId && previous.accountId !== incoming.accountId)) return incoming;
  const keepPreviousWebFields =
    previous.source === 'openai-web'
    && incoming.source !== 'openai-web'
    && (isCodexZeroWindowFallback(incoming) || isCodexWindowlessFallback(incoming));
  const incomingHasPrimary = Object.prototype.hasOwnProperty.call(incoming, 'primary');
  const incomingHasSecondary = Object.prototype.hasOwnProperty.call(incoming, 'secondary');
  const keepPreviousWindows =
    keepPreviousWebFields
    || (
      hasCodexUsageWindow(previous)
      && isCodexWindowlessFallback(incoming)
      && (incomingHasPrimary === incomingHasSecondary)
    );
  const preserveMissingAppServerWindows =
    previous.source !== 'openai-web'
    && incoming.source !== 'openai-web'
    && !hasCodexRateLimitReached(incoming);

  const incomingCredits = incoming.credits;
  const previousCredits = previous.credits ?? null;
  let credits: CreditsSnapshot | null;
  if (keepPreviousWebFields) {
    credits = previousCredits;
  } else if (incomingCredits) {
    credits = {
      ...incomingCredits,
      balance: incomingCredits.balance ?? (
        incomingCredits.hasCredits ? previousCredits?.balance : undefined
      ),
    };
  } else {
    credits = previousCredits;
  }

  return {
    ...incoming,
    primary: keepPreviousWindows || (preserveMissingAppServerWindows && !incomingHasPrimary)
      ? previous.primary
      : incoming.primary,
    secondary: keepPreviousWindows || (preserveMissingAppServerWindows && !incomingHasSecondary)
      ? previous.secondary
      : incoming.secondary,
    planType: keepPreviousWebFields ? previous.planType : incoming.planType ?? previous.planType,
    credits,
    source: keepPreviousWebFields ? previous.source : incoming.source ?? 'codex-app-server',
    limitId: incoming.limitId ?? previous.limitId,
    limitName: incoming.limitName ?? previous.limitName,
    updatedAt: incoming.updatedAt ?? previous.updatedAt,
    accountId: incoming.accountId ?? previous.accountId,
  };
}

function hasCodexRateLimitReached(snapshot: RateLimitSnapshot): boolean {
  return typeof snapshot.rateLimitReachedType === 'string'
    && snapshot.rateLimitReachedType.length > 0;
}

function isCodexZeroWindowFallback(snapshot: RateLimitSnapshot): boolean {
  if (hasCodexRateLimitReached(snapshot)) return false;
  const windows = [snapshot.primary, snapshot.secondary].filter(
    (window): window is RateLimitWindow => Boolean(window),
  );
  if (windows.length === 0) return false;
  return windows.every((window) => window.usedPercent === 0);
}

function hasCodexUsageWindow(snapshot: RateLimitSnapshot): boolean {
  return Boolean(snapshot.primary || snapshot.secondary);
}

function isCodexWindowlessFallback(snapshot: RateLimitSnapshot): boolean {
  if (hasCodexRateLimitReached(snapshot)) return false;
  return !snapshot.primary && !snapshot.secondary;
}

function hasCodexSnapshotContent(snapshot: RateLimitSnapshot | null | undefined): boolean {
  if (!snapshot) return false;
  return Boolean(
    snapshot.primary
    || snapshot.secondary
    || snapshot.limitId
    || snapshot.planType
    || snapshot.credits
    || snapshot.rateLimitReachedType,
  );
}

export function splitCodexAccountUsagePayload(incoming: RateLimitSnapshot): {
  appServer?: RateLimitSnapshot | null;
  appServerBuckets?: Record<string, RateLimitSnapshot> | null;
  web?: RateLimitSnapshot | null;
} {
  if ('webSnapshot' in incoming) {
    const { webSnapshot, appServerBuckets, ...rest } = incoming as RateLimitSnapshot & {
      webSnapshot?: unknown;
      appServerBuckets?: unknown;
    };
    return {
      appServer: hasCodexSnapshotContent(rest) ? rest : null,
      appServerBuckets: isPlainRecord(appServerBuckets)
        ? sanitizeCodexBuckets(appServerBuckets)
        : null,
      web: isRateLimitSnapshot(webSnapshot) ? webSnapshot : null,
    };
  }
  if (incoming.source === 'openai-web') return { web: incoming };
  return { appServer: incoming };
}

function applyCodexAccountUsageSnapshot(
  state: AccountUsageState,
  incoming: unknown,
  onApplied: () => void,
  options: { clearOnNull?: boolean } = {},
): void {
  if (incoming === null) {
    if (options.clearOnNull === false) return;
    state.revision += 1;
    state.slots = { appServer: null, appServerBuckets: emptyBucketTable(), web: null };
    state.latestBucketKey = null;
    state.generation += 1;
    onApplied();
    return;
  }
  if (!isRateLimitSnapshot(incoming)) return;
  state.revision += 1;
  const parts = splitCodexAccountUsagePayload(incoming);
  const incomingId = parts.appServer?.accountId ?? parts.web?.accountId;
  if (incomingId && [state.slots.appServer, state.slots.web, ...Object.values(state.slots.appServerBuckets)]
    .some(slot => slot?.accountId && slot.accountId !== incomingId)) {
    state.slots = { appServer: null, appServerBuckets: emptyBucketTable(), web: null };
    state.latestBucketKey = null;
    state.generation += 1;
  }
  if ('appServer' in parts) {
    if ('appServerBuckets' in parts) {
      state.latestBucketKey = parts.appServer
        ? codexLimitBucketKey(parts.appServer)
        : null;
    } else if (parts.appServer) {
      state.latestBucketKey = resolveIncrementalBucketKey(parts.appServer, state);
    }
    const isAuthoritative = 'appServerBuckets' in parts;
    const nextAppServer = parts.appServer
      ? isAuthoritative
        ? parts.appServer
        : mergeCodexAccountUsageSnapshot(state.slots.appServer, parts.appServer)
      : null;
    state.slots = {
      ...state.slots,
      appServer: nextAppServer,
      appServerBuckets: 'appServerBuckets' in parts
        ? parts.appServerBuckets ?? emptyBucketTable()
        : parts.appServer
          ? withCodexBucket(
              state.slots.appServerBuckets,
              resolveIncrementalBucketKey(parts.appServer, state),
              parts.appServer,
            )
          : emptyBucketTable(),
    };
    state.generation += 1;
  }
  if ('web' in parts) {
    state.slots = {
      ...state.slots,
      web: parts.web
        ? mergeCodexAccountUsageSnapshot(state.slots.web, parts.web)
        : null,
    };
  }
  onApplied();
}

function ensureModuleSubscription(providerId: string, state: AccountUsageState): void {
  if (state.subscribed) return;
  const api = readUsageApi();
  if (!api?.onCodexAccountChanged) return;
  state.subscribed = true;
  state.unsubscribe = api.onCodexAccountChanged((payload: unknown) => {
    state.liveQueued.clear();
    applyCodexAccountUsageSnapshot(state, payload, () => {
      for (const notify of state.liveListeners) notify();
    });
  }, providerId);
}

function readAccountUsage(
  state: AccountUsageState,
  providerId: string,
  onApplied: () => void = () => {},
  cancelled: () => boolean = () => false,
  retain = false,
): void {
  const api = readUsageApi();
  if (!api?.getAccount) return;
  const request = { retain };
  state.pendingReads.add(request);
  const revision = state.revision;
  void api.getAccount('codex', providerId).then(persisted => {
    if ((cancelled() && !request.retain) || state.revision !== revision ||
      !isDataOwnerGenerationCurrent(state.owner)) return;
    if (providerId !== 'openai' && persisted && (persisted as { providerId?: string }).providerId !== providerId) return;
    applyCodexAccountUsageSnapshot(state, persisted, () => {
      if (!cancelled()) onApplied();
      for (const notify of state.liveListeners) notify();
    }, { clearOnNull: false });
  }).catch(() => {
  }).finally(() => {
    state.pendingReads.delete(request);
    if (state.pendingReads.size !== 0) return;
    const queued = state.liveQueued.size > 0;
    state.liveQueued.clear();
    if (queued && state.liveListeners.size > 0 && isDataOwnerGenerationCurrent(state.owner)) {
      readAccountUsage(state, providerId, undefined, undefined, true);
    }
  });
}

export function requestCodexAccountRefresh(providerId?: string, shareIfPending = false): void {
  if (shareIfPending) {
    const state = accountUsageState(providerId ?? 'openai');
    if (state.pendingReads.size === 0) readAccountUsage(state, providerId ?? 'openai', undefined, undefined, true);
    return;
  }
  accountUsageStates.get(providerId ?? 'openai')?.liveQueued.clear();
  const api = readUsageApi();
  if (!api?.getAccount) return;
  void api.getAccount('codex', providerId).catch(() => {
  });
}

export function useAccountUsage(
  sessionId: string | undefined,
  vendorKey: 'cc' | 'codex' | undefined,
  quotaSource: CodexQuotaSource = 'app-server',
  modelId?: string | null,
  providerId = 'openai',
  options: { live?: boolean } = {},
): RateLimitSnapshot | null {
  const state = accountUsageState(providerId);
  const live = options.live === true;
  const lastLiveState = useRef<AccountUsageState | null>(null);
  if (vendorKey === 'codex') ensureModuleSubscription(providerId, state);
  const [, setStored] = useState<{ state: AccountUsageState; value: RateLimitSnapshot | null }>(() => ({
    state, value: vendorKey === 'codex' ? selectCodexSlot(quotaSource, modelId, state) : null,
  }));
  const snapshot = vendorKey === 'codex' ? selectCodexSlot(quotaSource, modelId, state) : null;
  const setSnapshot = useCallback((value: RateLimitSnapshot | null) => setStored({ state, value }), [state]);
  const modelIdRef = useRef(modelId);
  modelIdRef.current = modelId;
  const [bucketGeneration, setBucketGeneration] = useState(state.generation);
  const reselect = useCallback(() => {
    setSnapshot(selectCodexSlot(quotaSource, modelIdRef.current, state));
    setBucketGeneration(state.generation);
  }, [quotaSource, state]);

  useEffect(() => {
    setSnapshot(vendorKey === 'codex' ? selectCodexSlot(quotaSource, modelId, state) : null);
  }, [sessionId, vendorKey, quotaSource, modelId, state]);

  const [staleTick, setStaleTick] = useState(0);
  useEffect(() => {
    if (vendorKey !== 'codex' || quotaSource !== 'app-server') return undefined;
    const now = Date.now();
    const staleAt = nextCodexBucketStaleAtMs(state.slots.appServerBuckets, now);
    if (staleAt === null) return undefined;
    const delay = Math.min(Math.max(staleAt - now, 0) + 1_000, 6 * 60 * 60 * 1000);
    const timer = window.setTimeout(() => {
      reselect();
      setStaleTick((tick) => tick + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [vendorKey, quotaSource, reselect, bucketGeneration, staleTick]);

  useEffect(() => {
    if (vendorKey !== 'codex') return;
    if (live) {
      const resumed = lastLiveState.current === state || (state.hasLiveObservation && state.liveObservers === 0);
      lastLiveState.current = state;
      state.hasLiveObservation = true;
      state.liveObservers++;
      state.liveListeners.add(reselect);
      let token: object | undefined;
      if (state.pendingReads.size > 0) {
        for (const pending of state.pendingReads) pending.retain = true;
        if (resumed) {
          token = {};
          state.liveQueued.add(token);
        }
      } else readAccountUsage(state, providerId, undefined, undefined, true);
      return () => {
        state.liveObservers--;
        state.liveListeners.delete(reselect);
        if (token) state.liveQueued.delete(token);
      };
    }
    let cancelled = false;
    readAccountUsage(state, providerId, reselect, () => cancelled);
    return () => { cancelled = true; };
  }, [vendorKey, quotaSource, reselect, providerId, state, live]);

  useEffect(() => {
    if (vendorKey !== 'codex' || live) return;
    const api = readUsageApi();
    if (!api?.onCodexAccountChanged) return;

    let cancelled = false;
    const unsubscribe = api.onCodexAccountChanged((payload: unknown) => {
      if (cancelled) return;
      applyCodexAccountUsageSnapshot(state, payload, reselect);
    }, providerId);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [vendorKey, quotaSource, reselect, providerId, state, live]);

  return snapshot;
}
