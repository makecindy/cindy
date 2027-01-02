import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';

import {
  classifyShareManagementError,
  createShareLink,
  decideShareRequest,
  readOwnedShares,
  readShareGroupView,
  readShareQuota,
  revokeShareLink,
  setShareMemberStatus,
  type ShareGroupView,
  type ShareManagementErrorCode,
  type ShareManagementLink,
  type ShareManagementMember,
  type ShareManagementRequest,
  type ShareManagementShare,
  type ShareQuotaAccount,
} from './providerShareManagement';
import { invalidateProviderShareOverviewCache } from './useProviderShareOverview';

const STATUS_POLL_MS = 15_000;
const REQUEST_POLL_MS = 5_000;
const QUOTA_REFRESH_MS = 60_000;
const QUOTA_CONCURRENCY = 3;
export const SHARE_HOST_QUOTA_KEY = 'host';

const MAX_DETAIL_CACHE = 32;
const DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;

interface DetailCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

interface DetailCacheEntry {
  share: ShareManagementShare | null;
  sharesLoaded: boolean;
  group: ShareGroupView | null;
  quotas: Record<string, ShareQuotaReading>;
  updatedAt: number;
}

const detailCache = new Map<string, DetailCacheEntry>();

export function clearProviderShareDetailCache(): void {
  detailCache.clear();
}

function captureDetailScope(): DetailCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isDetailScopeCurrent(scope: DetailCacheScope | null): scope is DetailCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function detailCacheKey(scope: DetailCacheScope, deviceId: string, providerId: string): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    deviceId,
    providerId,
  ]);
}

function getCachedDetail(deviceId: string, providerId: string): DetailCacheEntry | null {
  const scope = captureDetailScope();
  if (!scope || !deviceId || !providerId) return null;
  const key = detailCacheKey(scope, deviceId, providerId);
  const entry = detailCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > DETAIL_CACHE_TTL_MS) {
    detailCache.delete(key);
    return null;
  }
  detailCache.delete(key);
  detailCache.set(key, entry);
  return entry;
}

function patchCachedDetail(
  scope: DetailCacheScope | null,
  deviceId: string,
  providerId: string,
  patch: Partial<Omit<DetailCacheEntry, 'updatedAt'>>,
): void {
  if (!isDetailScopeCurrent(scope) || !deviceId || !providerId) return;
  const key = detailCacheKey(scope, deviceId, providerId);
  const existing = detailCache.get(key);
  const next: DetailCacheEntry = {
    share: patch.share !== undefined ? patch.share : (existing?.share ?? null),
    sharesLoaded: patch.sharesLoaded !== undefined ? patch.sharesLoaded : (existing?.sharesLoaded ?? false),
    group: patch.group !== undefined ? patch.group : (existing?.group ?? null),
    quotas: patch.quotas !== undefined ? { ...patch.quotas } : { ...(existing?.quotas ?? {}) },
    updatedAt: Date.now(),
  };
  detailCache.delete(key);
  detailCache.set(key, next);
  while (detailCache.size > MAX_DETAIL_CACHE) {
    const oldest = detailCache.keys().next().value;
    if (oldest === undefined) return;
    detailCache.delete(oldest);
  }
}

subscribeMobileAuthOwner(() => {
  clearProviderShareDetailCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearProviderShareDetailCache();
});

export type ShareQuotaReading =
  | { status: 'loading' }
  | { status: 'ready'; accounts: ShareQuotaAccount[] }
  | { status: 'error'; code: ShareManagementErrorCode };

export type ShareLinkState =
  | { status: 'idle' }
  | { status: 'creating' }
  | { status: 'ready'; link: ShareManagementLink }
  | { status: 'error'; code: ShareManagementErrorCode };

export type ShareDecisionNotice =
  | { kind: 'approved' | 'rejected' | 'paused' | 'resumed' | 'removed'; name: string }
  | { kind: 'link-revoked' }
  | { kind: 'gone' }
  | { kind: 'uncertain' }
  | { kind: 'needs-update' }
  | { kind: 'failed' };

export interface ProviderShareDetail {
  share: ShareManagementShare | null;
  sharesLoaded: boolean;
  sharesError: ShareManagementErrorCode | null;
  group: ShareGroupView | null;
  groupError: ShareManagementErrorCode | null;
  quotas: Readonly<Record<string, ShareQuotaReading>>;
  link: ShareLinkState;
  deciding: { requestId: string; decision: 'approve' | 'reject' } | null;
  revokingLinkId: string | null;
  updatingMemberId: string | null;
  notice: ShareDecisionNotice | null;
  now: number;
  createLink(): void;
  revokeLink(linkId: string): void;
  setMember(member: ShareManagementMember, status: 'pause' | 'resume' | 'remove'): void;
  decide(request: ShareManagementRequest, decision: 'approve' | 'reject'): void;
  refresh(): Promise<void>;
}

export function useProviderShareDetail(input: {
  active: boolean;
  deviceId: string;
  providerId: string;
}): ProviderShareDetail {
  const { deviceId, providerId } = input;
  const { invoke } = useDeviceLinkActions();
  const initialCached = getCachedDetail(deviceId, providerId);
  const [share, setShare] = useState<ShareManagementShare | null>(() => initialCached?.share ?? null);
  const [sharesLoaded, setSharesLoaded] = useState(() => initialCached?.sharesLoaded ?? false);
  const [sharesError, setSharesError] = useState<ShareManagementErrorCode | null>(null);
  const [group, setGroup] = useState<ShareGroupView | null>(() => initialCached?.group ?? null);
  const [groupError, setGroupError] = useState<ShareManagementErrorCode | null>(null);
  const [quotas, setQuotas] = useState<Record<string, ShareQuotaReading>>(() =>
    initialCached ? { ...initialCached.quotas } : {},
  );
  const [link, setLink] = useState<ShareLinkState>({ status: 'idle' });
  const [deciding, setDeciding] = useState<ProviderShareDetail['deciding']>(null);
  const [revokingLinkId, setRevokingLinkId] = useState<string | null>(null);
  const [updatingMemberId, setUpdatingMemberId] = useState<string | null>(null);
  const [notice, setNotice] = useState<ShareDecisionNotice | null>(null);
  const [now, setNow] = useState(Date.now);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const active = input.active && foreground;

  const scope = useRef({
    epoch: 0,
    owner: getMobileAuthOwner(),
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  });
  const hasPendingRequestsRef = useRef((initialCached?.share?.requests.length ?? 0) > 0);
  const shareMembersRef = useRef<ReadonlySet<string> | null>(
    initialCached?.sharesLoaded ? new Set((initialCached.share?.members ?? []).map((member) => member.memberId)) : null,
  );
  const linkWatchRef = useRef<{
    linkId: string;
    seenInList: boolean;
    createdAtMs: number;
    baselineMemberIds: ReadonlySet<string> | null;
  } | null>(null);
  const groupRef = useRef<ShareGroupView | null>(initialCached?.group ?? null);
  const busy = useRef({ shares: false, group: false, quota: false, write: false });
  const lastAt = useRef({ group: 0, quota: 0 });
  const kick = useRef<() => void>(() => undefined);
  const visible = useRef(false);
  const settled = useRef(new Set<string>());

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);

  const fence = useCallback(() => {
    const { epoch, owner, relayKey, relayGeneration } = scope.current;
    return () => (
      epoch === scope.current.epoch
      && isMobileAuthOwnerCurrent(owner)
      && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKey
      && getSelfHostedRelayRouteGeneration() === relayGeneration
    );
  }, []);

  const loadShares = useCallback(async () => {
    if (busy.current.shares) return;
    busy.current.shares = true;
    const current = fence();
    const cacheScope = captureDetailScope();
    const loadStartedAt = Date.now();
    const startedWatch = linkWatchRef.current;
    try {
      const shares = await readOwnedShares(invoke, deviceId);
      if (!current()) return;
      const found = shares.find((entry) => entry.providerId === providerId) ?? null;
      const watch = linkWatchRef.current;
      if (watch) {
        const presentInLinks = found?.links?.some((entry) => entry.linkId === watch.linkId) ?? false;
        if (presentInLinks) watch.seenInList = true;
        const memberJoined = watch.baselineMemberIds !== null
          && (found?.members.some((member) => !watch.baselineMemberIds!.has(member.memberId)) ?? false);
        const absentAfterRefresh = startedWatch === watch
          && found?.links !== undefined
          && !presentInLinks
          && (watch.seenInList || memberJoined || loadStartedAt - watch.createdAtMs >= STATUS_POLL_MS);
        if (found?.requests.some((request) => request.linkId === watch.linkId) || absentAfterRefresh) {
          linkWatchRef.current = null;
          setLink({ status: 'idle' });
        }
      }
      const nextShare = found && { ...found, requests: found.requests.filter((request) => !settled.current.has(request.requestId)) };
      shareMembersRef.current = new Set((nextShare?.members ?? []).map((member) => member.memberId));
      hasPendingRequestsRef.current = (nextShare?.requests.length ?? 0) > 0;
      setShare(nextShare);
      setSharesLoaded(true);
      setSharesError(null);
      patchCachedDetail(cacheScope, deviceId, providerId, { share: nextShare, sharesLoaded: true });
    } catch (error) {
      if (current()) setSharesError(classifyShareManagementError(error));
    } finally {
      busy.current.shares = false;
    }
  }, [deviceId, fence, invoke, providerId]);

  const loadQuotas = useCallback(async (view: ShareGroupView) => {
    if (busy.current.quota) return;
    busy.current.quota = true;
    const current = fence();
    const cacheScope = captureDetailScope();
    const targets = view.grouped
      ? view.members.flatMap((member) => member.quotaTarget ? [{ key: member.key, target: member.quotaTarget }] : [])
      : [{ key: SHARE_HOST_QUOTA_KEY, target: { deviceId, providerId } }];
    const keys = new Set(targets.map((entry) => entry.key));
    setQuotas((previous) => Object.fromEntries(targets.map(({ key }) => [key, previous[key] ?? { status: 'loading' as const }])));
    const queue = [...targets];
    try {
      await Promise.all(Array.from({ length: Math.min(QUOTA_CONCURRENCY, queue.length) }, async () => {
        while (current() && visible.current) {
          const next = queue.shift();
          if (!next) return;
          const { key, target } = next;
          let reading: ShareQuotaReading;
          try {
            reading = { status: 'ready', accounts: await readShareQuota(invoke, target.deviceId, target.providerId) };
          } catch (error) {
            reading = { status: 'error', code: classifyShareManagementError(error) };
          }
          if (!current()) return;
          setQuotas((previous) => {
            if (!keys.has(key) || !Object.hasOwn(previous, key)) return previous;
            const updated = { ...previous, [key]: reading };
            if (reading.status === 'ready') {
              patchCachedDetail(cacheScope, deviceId, providerId, { quotas: updated });
            }
            return updated;
          });
        }
      }));
    } finally {
      busy.current.quota = false;
      if (queue.length > 0) lastAt.current.quota = 0;
    }
  }, [deviceId, fence, invoke, providerId]);

  const loadGroup = useCallback(async () => {
    if (busy.current.group) return;
    busy.current.group = true;
    const current = fence();
    const cacheScope = captureDetailScope();
    try {
      const view = await readShareGroupView(invoke, deviceId, providerId);
      if (!current()) return;
      groupRef.current = view;
      setGroup(view);
      setGroupError(null);
      patchCachedDetail(cacheScope, deviceId, providerId, { group: view });
    } catch (error) {
      if (current()) setGroupError(classifyShareManagementError(error));
    } finally {
      busy.current.group = false;
    }
  }, [deviceId, fence, invoke, providerId]);

  useEffect(() => {
    if (!active) return;
    visible.current = true;
    let stopped = false;
    let ticking = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const quotasIfDue = () => {
      const view = groupRef.current;
      if (stopped || !view || Date.now() - lastAt.current.quota < QUOTA_REFRESH_MS) return;
      lastAt.current.quota = Date.now();
      void loadQuotas(view);
    };
    const tick = async () => {
      if (ticking) {
        again = true;
        return;
      }
      ticking = true;
      clearTimeout(timer);
      try {
        const started = Date.now();
        if (started - lastAt.current.group >= STATUS_POLL_MS) {
          lastAt.current.group = started;
          void loadGroup().then(quotasIfDue);
        }
        await loadShares();
      } finally {
        ticking = false;
      }
      if (stopped) return;
      if (again) {
        again = false;
        void tick();
        return;
      }
      quotasIfDue();
      timer = setTimeout(() => { void tick(); }, hasPendingRequestsRef.current ? REQUEST_POLL_MS : STATUS_POLL_MS);
    };
    kick.current = () => { if (!stopped) void tick(); };
    void tick();
    return () => {
      visible.current = false;
      stopped = true;
      clearTimeout(timer);
      kick.current = () => undefined;
    };
  }, [active, loadGroup, loadQuotas, loadShares]);

  useEffect(() => () => { scope.current.epoch++; }, []);

  const linkExpiresAt = link.status === 'ready' ? link.link.expiresAtMs : 0;
  const hasUnusedLinks = (share?.links?.length ?? 0) > 0;
  const remainingLinkMs = linkExpiresAt > now ? linkExpiresAt - now : 0;
  const countdownIntervalMs = linkExpiresAt > now && remainingLinkMs < 60 * 60_000 ? 1000 : 30_000;
  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    setNow(started);
    if (linkExpiresAt <= started && !hasUnusedLinks) return;
    const timer = setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (next >= linkExpiresAt && !hasUnusedLinks) clearInterval(timer);
    }, countdownIntervalMs);
    return () => clearInterval(timer);
  }, [active, countdownIntervalMs, hasUnusedLinks, linkExpiresAt]);

  const createLink = useCallback(() => {
    if (busy.current.write) return;
    busy.current.write = true;
    const current = fence();
    const baselineMemberIds = shareMembersRef.current ? new Set(shareMembersRef.current) : null;
    linkWatchRef.current = null;
    setLink({ status: 'creating' });
    void createShareLink(invoke, deviceId, providerId, () => {
      if (!current()) throw new Error('provider share scope changed');
    }).then((created) => {
      if (!current()) return;
      const createdAtMs = Date.now();
      linkWatchRef.current = { linkId: created.linkId, seenInList: false, createdAtMs, baselineMemberIds };
      setNow(createdAtMs);
      setLink({ status: 'ready', link: created });
      invalidateProviderShareOverviewCache(deviceId);
      kick.current();
    }, (error: unknown) => {
      if (current()) setLink({ status: 'error', code: classifyShareManagementError(error) });
    }).finally(() => {
      busy.current.write = false;
    });
  }, [deviceId, fence, invoke, providerId]);

  const revokeLink = useCallback((linkId: string) => {
    if (busy.current.write) return;
    busy.current.write = true;
    const current = fence();
    const cacheScope = captureDetailScope();
    setNotice(null);
    setRevokingLinkId(linkId);
    void revokeShareLink(invoke, deviceId, linkId, () => {
      if (!current()) throw new Error('provider share scope changed');
    }).then(() => {
      if (!current()) return;
      if (linkWatchRef.current?.linkId === linkId) {
        linkWatchRef.current = null;
        setLink({ status: 'idle' });
      }
      setShare((value) => {
        const next = value && value.links
          ? { ...value, links: value.links.filter((entry) => entry.linkId !== linkId) }
          : value;
        if (next) patchCachedDetail(cacheScope, deviceId, providerId, { share: next });
        return next;
      });
      invalidateProviderShareOverviewCache(deviceId);
      setNotice({ kind: 'link-revoked' });
    }, (error: unknown) => {
      if (!current()) return;
      const code = classifyShareManagementError(error);
      setNotice(code === 'not-found' ? { kind: 'gone' }
        : code === 'offline' ? { kind: 'uncertain' }
        : code === 'needs-update' ? { kind: 'needs-update' }
        : { kind: 'failed' });
    }).finally(() => {
      busy.current.write = false;
      if (!current()) return;
      setRevokingLinkId(null);
      kick.current();
    });
  }, [deviceId, fence, invoke, providerId]);

  const setMember = useCallback((member: ShareManagementMember, status: 'pause' | 'resume' | 'remove') => {
    if (busy.current.write) return;
    busy.current.write = true;
    const current = fence();
    const cacheScope = captureDetailScope();
    const memberName = member.note || member.displayName;
    setNotice(null);
    setUpdatingMemberId(member.memberId);
    void setShareMemberStatus(invoke, deviceId, member.memberId, status, () => {
      if (!current()) throw new Error('provider share scope changed');
    }).then(() => {
      if (!current()) return;
      setShare((value) => {
        if (!value) return value;
        const members = status === 'remove'
          ? value.members.filter((entry) => entry.memberId !== member.memberId)
          : value.members.map((entry) => entry.memberId === member.memberId
            ? { ...entry, status: status === 'pause' ? 'paused' as const : 'active' as const }
            : entry);
        const next = { ...value, members };
        shareMembersRef.current = new Set(members.map((entry) => entry.memberId));
        patchCachedDetail(cacheScope, deviceId, providerId, { share: next });
        return next;
      });
      invalidateProviderShareOverviewCache(deviceId);
      setNotice({
        kind: status === 'pause' ? 'paused' : status === 'resume' ? 'resumed' : 'removed',
        name: memberName,
      });
    }, (error: unknown) => {
      if (!current()) return;
      const code = classifyShareManagementError(error);
      setNotice(code === 'not-found' ? { kind: 'gone' }
        : code === 'offline' ? { kind: 'uncertain' }
        : code === 'needs-update' ? { kind: 'needs-update' }
        : { kind: 'failed' });
    }).finally(() => {
      busy.current.write = false;
      if (!current()) return;
      setUpdatingMemberId(null);
      kick.current();
    });
  }, [deviceId, fence, invoke, providerId]);

  const decide = useCallback((request: ShareManagementRequest, decision: 'approve' | 'reject') => {
    if (busy.current.write) return;
    busy.current.write = true;
    const current = fence();
    const cacheScope = captureDetailScope();
    const drop = () => {
      settled.current.add(request.requestId);
      setShare((value) => {
        const next = value && { ...value, requests: value.requests.filter((entry) => entry.requestId !== request.requestId) };
        if (next) patchCachedDetail(cacheScope, deviceId, providerId, { share: next });
        return next;
      });
      invalidateProviderShareOverviewCache(deviceId);
    };
    setNotice(null);
    setDeciding({ requestId: request.requestId, decision });
    void decideShareRequest(invoke, deviceId, request.requestId, decision, () => {
      if (!current()) throw new Error('provider share scope changed');
    }).then(() => {
      if (!current()) return;
      drop();
      setNotice({ kind: decision === 'approve' ? 'approved' : 'rejected', name: request.displayName });
    }, (error: unknown) => {
      if (!current()) return;
      const code = classifyShareManagementError(error);
      if (code === 'not-found') drop();
      setNotice(code === 'not-found' ? { kind: 'gone' }
        : code === 'offline' ? { kind: 'uncertain' }
        : code === 'needs-update' ? { kind: 'needs-update' }
        : { kind: 'failed' });
    }).finally(() => {
      busy.current.write = false;
      if (!current()) return;
      setDeciding(null);
      kick.current();
    });
  }, [deviceId, fence, invoke]);

  const refresh = useCallback(async () => {
    const current = fence();
    lastAt.current.group = Date.now();
    await Promise.all([loadShares(), loadGroup()]);
    const view = groupRef.current;
    if (!view || !current() || !visible.current) return;
    lastAt.current.quota = Date.now();
    await loadQuotas(view);
  }, [fence, loadGroup, loadQuotas, loadShares]);

  return {
    share,
    sharesLoaded,
    sharesError,
    group,
    groupError,
    quotas,
    link,
    deciding,
    revokingLinkId,
    updatingMemberId,
    notice,
    now,
    createLink,
    revokeLink,
    setMember,
    decide,
    refresh,
  };
}
