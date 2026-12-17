import type { CatalogInvoke } from './providerShareCommandsCore.js';
import {
  PROVIDER_METADATA_TRUST_MS,
  PROVIDER_SHARE_AUTHORITY_GRACE_MS,
  isProviderAccessDeniedError,
  providerShareHostPeer,
  type ProviderShareLinkPreview,
  type ProviderShareListing,
  type ProviderShareReceived,
  type ProviderShareRequestState,
} from '@cindy/device-link';

import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { ProviderShareFavoriteRecovery, ProviderShareReceivedSnapshot, ProviderShareRegionBudget } from '../../shared/providerShare.js';
import { createLogger } from '../logger.js';
import { getPowerSleepTime } from '../sleepAware.js';
import { providerListElapsed, providerListTime, type ProviderListTime } from './providerShareListAuthority.js';
import { ProviderShareListContinuity, ProviderShareListUnavailableError, type onProviderShareAuthorityObservation } from './providerShareListContinuity.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { noteRemoteSendFailure } from '../remote-agent/sendDiagnostics';

const log = createLogger('provider-share:guest');

const RECEIVED_POLL_MS = 60_000;
const RECEIVED_IDLE_POLL_MS = 5 * 60_000;
const RECEIVED_RECOVERY_WINDOW_MS = 3 * 60_000;
const RECEIVED_RECOVERY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000];
const ACCESS_FAILURE_REFRESH_MS = 10_000;
const CATALOG_RETRY_INTERVAL_MS = 10_000;
const GROUP_LOCAL_REFRESH_INTERVAL_MS = 30_000;
const CONSENT_DIAGNOSTIC_INTERVAL_MS = 30_000;
const MAX_CONSENT_DIAGNOSTICS = 128;
const SHARE_DEVICE_PREFIX = 'share:';
const SHARE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,121}$/;

type Region = 'cn' | 'global';

export interface ProviderShareGuestEvents {
  catalogChanged?(agentDeviceId: string): void;
  changed(received: readonly ProviderShareReceived[], changed: boolean): void;
  settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void;
}

export interface ProviderSharePeerRestartEvent {
  type: 'restarting' | 'recovered' | 'terminally-closed';
  peer: string;
}

export interface ProviderShareGuestPendingRequest {
  state: ProviderShareRequestState;
  preview: ProviderShareLinkPreview | null;
  timer: ReturnType<typeof setTimeout> | null;
  cross: { region: Region; requestToken: string } | null;
}

export interface ProviderShareGuestCrossRegion {
  received(): ProviderShareReceived[];
  isShareListUnavailable(shareId: string): boolean;
  hasUnconfirmedReceivedList(): boolean;
  membershipConfirmedRegions(): Region[];
  unavailableShareIds(): string[];
  confirmedRegionBudgets(): Partial<Record<Region, ProviderShareRegionBudget>>;
  confirmedRegions(): Region[];
  isReceivedComplete(): boolean;
  isReceivedReady(): boolean;
  ensureReceivedForFavorites(regions: readonly Region[]): void;
  retryReceivedForShare(shareId: string): Promise<void> | undefined;
  restoreReceivedForRemoteGroup(shareIds: readonly string[]): Promise<void>;
  waitForReceived(): Promise<boolean>;
  start(events: {
    changed(): Promise<void> | void;
    catalogChanged(agentDeviceId: string): void;
    peerRestart(event: ProviderSharePeerRestartEvent): void;
  }, options: { userDataDir: string }): void;
  stop(): void;
}

export interface PeerCatalog {
  readonly region: Region;
  readonly ownerKey: string;
  readonly ownerLifetime: number;
  readonly shares: readonly ProviderShareReceived[];
  readonly invoke: CatalogInvoke | null;
  accessEpoch?(shareId: string): number;
  assertCurrent(): void;
}

export function captureCrossRegionCatalog(view: Omit<PeerCatalog, 'accessEpoch' | 'assertCurrent'>,
  available: () => boolean, epoch: (row: ProviderShareReceived) => number): PeerCatalog | null {
  if (!available()) return null;
  const members = new Map(view.shares.map(share => [share.shareId, share]));
  function assertCurrent() {
    if (!available()) throwIpcError('PERMISSION_DENIED', 'Provider share changed');
  }
  return {
    ...view, assertCurrent,
    accessEpoch(id) {
      assertCurrent();
      const member = members.get(id);
      if (!member) throwIpcError('PERMISSION_DENIED', 'Provider share changed');
      return epoch(member);
    },
  };
}

export interface ProviderShareGuestPorts {
  isAuthenticated(): boolean;
  authRealm(): Region;
  isBoundaryPending(): boolean;
  ownerScopeKey(): string;
  ownerLifetime(): number;
  ownerPushStamp(): DataOwnerPushStamp;
  shareOwnerKey(): string;
  hiddenByEncryptedOnly(shareId: string): boolean;
  listReceived(): Promise<ProviderShareListing<ProviderShareReceived>>;
  onAuthorityObservation: typeof onProviderShareAuthorityObservation;
  crossRegion: ProviderShareGuestCrossRegion;
  prefs: {
    isCredentialConsentSkipped(shareId: string, mode?: 'diagnostic'): boolean;
    retryRemovals(): Promise<void> | void;
  };
  invalidateMetadata(target: string, options?: { keepDenialNotifications: true }): void;
  resetStandbyBackoff(options: { shareId: string }): void;
  hasGuestRoute(shareId: string, memberId: string, hostDeviceId: string): boolean;
}

export interface ProviderShareGuestSession {
  readonly pending: Map<string, ProviderShareGuestPendingRequest>;
  current(): boolean;
  active(): boolean;
  refreshMembership(): Promise<void>;
  settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void;
  shareOfMember(memberId: string): string | null;
  noteLeft(shareId: string, memberId: string): void;
  dropMember(memberId: string): Promise<void> | void;
}

interface Runtime {
  realm: Region;
  catalogGeneration: number;
  ownerLifetime: number;
  continuity: ProviderShareListContinuity;
  stopAuthority?: () => void;
  shareAuthorities: Map<string, string>;
  removalReceipts: Map<string, { sourceKey: string; confirmation: object; isCurrent(): boolean }>;
  retained: ReadonlySet<string>;
  blockedShareIds: Set<string>;
  retryAfterMs?: number;
  events: ProviderShareGuestEvents;
  scope: string | null;
  received: ProviderShareReceived[];
  unavailable: ReadonlySet<string>;
  authorityIncomplete: boolean;
  listConfirmed: boolean;
  listUnavailable: boolean;
  leftShareIds: Set<string>;
  knownMembers: Map<string, string>;
  departureScope: string;
  fetchedAt: number;
  viewAnchor: ViewAnchor | null;
  confirmedShareViews: ReadonlyMap<string, ViewAnchor>;
  timer: ReturnType<typeof setTimeout> | null;
  pollAt?: number;
  recovery?: { until: number; step: number; wasOffline: boolean; isOnline(): boolean };
  refreshing: Promise<void> | null;
  pending: Map<string, ProviderShareGuestPendingRequest>;
  groupRecoveries: Set<Promise<void>>;
  nextGroupLocalRefreshAt: number;
  nextCatalogRetryAt: number;
  stopped: boolean;
}

interface ViewAnchor extends ProviderListTime {
  id: string;
  order: number;
  region: Region;
  expired?: true;
  awakeView?: { id: string; order: number; suspendedMs: number; expired?: true };
}

export const PROVIDER_SHARE_UNAVAILABLE_MESSAGE = '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now';

export function isProviderShareRefusal(code: string, message: string): boolean {
  return code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED'
    || (code === 'IPC_ERROR' && message.startsWith('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED]'));
}

export function providerShareAgentDeviceId(shareId: string): string {
  if (!SHARE_ID.test(shareId)) throw new Error('Invalid provider share id');
  return `${SHARE_DEVICE_PREFIX}${shareId}`;
}

export function parseProviderShareAgentDeviceId(value: string | null | undefined): string | null {
  if (!value || !value.startsWith(SHARE_DEVICE_PREFIX)) return null;
  const shareId = value.slice(SHARE_DEVICE_PREFIX.length);
  return SHARE_ID.test(shareId) ? shareId : null;
}

function isAuthoritativeShareListDenial(error: unknown): boolean {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown } : {};
  if (row.code === 'PROVIDER_SHARE_CROSS_REGION_DISABLED'
    || (typeof row.message === 'string' && row.message.startsWith('[PROVIDER_SHARE_CROSS_REGION_DISABLED]'))) {
    return false;
  }
  const status = row.statusCode ?? row.status;
  return isProviderAccessDeniedError(error) || status === 401 || status === 403;
}

const shareViewKey = (share: ProviderShareReceived) => JSON.stringify([share.shareId, share.memberId, share.hostDeviceId]);

export function createProviderShareGuestCore(ports: ProviderShareGuestPorts) {
  const cross = ports.crossRegion;
  let runtime: Runtime | null = null;
  let receivedRevision = 0;
  let receivedFingerprint = '';
  let notifiedFingerprint = '';
  let receivedChangeSequence = 0;
  let viewAnchorSequence = 0;
  let leftMemberSequence = 0;
  type DepartureReceipts = { ids: Set<string>; revision: number };
  const pendingDepartures = new Map<string, DepartureReceipts>();
  const consentDiagnostics = new Map<string, number>();

  function declineAfterExplicitLeave(shareId: string): false {
    const at = performance.now();
    if (at - (consentDiagnostics.get(shareId) ?? -Infinity) < CONSENT_DIAGNOSTIC_INTERVAL_MS) return false;
    if (!ports.prefs.isCredentialConsentSkipped(shareId, 'diagnostic')) return false;
    consentDiagnostics.delete(shareId);
    if (consentDiagnostics.size >= MAX_CONSENT_DIAGNOSTICS) {
      const oldest = consentDiagnostics.keys().next().value;
      if (oldest !== undefined) consentDiagnostics.delete(oldest);
    }
    consentDiagnostics.set(shareId, at);
    log.info('shared provider credential consent skip declined', { shareRef: shareId.slice(0, 8), reason: 'explicitly-left' });
    return false;
  }

  function makeViewAnchor(region: Region, time: ProviderListTime): ViewAnchor {
    const order = ++viewAnchorSequence;
    return { id: 'local:' + region + ':' + time.wall + ':' + time.mono + ':' + order, order, region, ...time };
  }

  function viewAnchorBudget(anchor: ViewAnchor): ProviderShareRegionBudget {
    const generatedAt = Date.now();
    if (anchor.expired) return { id: anchor.id, order: anchor.order, remainingMs: 0, generatedAt };
    const remainingMs = Math.max(0, Math.min(
      PROVIDER_METADATA_TRUST_MS - Math.max(0, generatedAt - anchor.wall),
      PROVIDER_METADATA_TRUST_MS - Math.max(0, performance.now() - anchor.mono),
    ));
    if (remainingMs === 0) anchor.expired = true;
    return { id: anchor.id, order: anchor.order, remainingMs, generatedAt };
  }

  function displayAnchorBudget(anchor: ViewAnchor): ProviderShareRegionBudget {
    const at = providerListTime(true);
    if (anchor.suspendedMs === undefined || at.suspendedMs === undefined) return viewAnchorBudget(anchor);
    const view = anchor.awakeView ??= { id: anchor.id, order: anchor.order, suspendedMs: anchor.suspendedMs };
    const remainingMs = view.expired ? 0 : Math.max(0, PROVIDER_METADATA_TRUST_MS - providerListElapsed(anchor, at));
    if (remainingMs === 0) {
      view.expired = true;
    } else if (at.suspendedMs > view.suspendedMs && !getPowerSleepTime(at.mono).suspended) {
      view.order = ++viewAnchorSequence;
      view.id = anchor.id + ':awake:' + view.order;
      view.suspendedMs = at.suspendedMs;
    }
    return { id: view.id, order: view.order, remainingMs, generatedAt: at.wall };
  }

  function current(rt: Runtime): boolean {
    return runtime === rt && !rt.stopped && ports.isAuthenticated() && !ports.isBoundaryPending()
      && ports.shareOwnerKey() === rt.scope && ports.ownerLifetime() === rt.ownerLifetime;
  }

  function requireRuntime(): Runtime {
    const rt = runtime;
    if (!rt || !current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
    return rt;
  }

  function allReceived(rt: Runtime | null): ProviderShareReceived[] {
    return rt ? [...rt.received, ...cross.received()] : [];
  }

  const receivedListeners = new Set<(changed: boolean) => void>();
  const catalogChangedListeners = new Set<(agentDeviceId: string) => void>();

  function confirmedRegions(rt: Runtime): Region[] {
    return [...(rt.fetchedAt > 0 && !rt.authorityIncomplete ? [ports.authRealm()] : []), ...cross.confirmedRegions()];
  }

  function membershipConfirmedRegions(rt: Runtime): Region[] {
    return [...(rt.listConfirmed ? [ports.authRealm()] : []),
      ...cross.membershipConfirmedRegions()];
  }

  function isShareLocallyUnavailable(rt: Runtime, shareId: string): boolean {
    return rt.unavailable.has(shareId) || rt.continuity.isUnavailable(shareId);
  }

  function requiresFreshAuthority(rt: Runtime, shareId: string): boolean {
    const { suspended, suspendedMs } = getPowerSleepTime();
    if (!suspended && !suspendedMs) return false;
    const local = rt.received.find(share => share.shareId === shareId);
    const anchor = local && rt.confirmedShareViews.get(shareViewKey(local));
    return !!anchor && (suspended || suspendedMs > (anchor.suspendedMs ?? 0))
      && providerListElapsed(anchor, providerListTime()) >= PROVIDER_SHARE_AUTHORITY_GRACE_MS;
  }

  function unavailableShareIds(rt: Runtime): Set<string> {
    return new Set([...rt.unavailable, ...rt.continuity.unavailable(), ...cross.unavailableShareIds(),
      ...(rt.listUnavailable ? rt.received.map(share => share.shareId) : [])]);
  }

  let metadataPermissionFingerprint = '';
  let metadataPermissionShares: ProviderShareReceived[] = [];
  const accessEpochs = new Map<string, { fingerprint: string | null; epoch: number }>();
  let accessSequence = 0;
  function providerShareAccessEpoch(shareId: string): number { return accessEpochs.get(shareId)?.epoch ?? 0; }
  function invalidateShareMetadataTarget(share: ProviderShareReceived, keepDenialNotifications = false): void {
    ports.invalidateMetadata(providerShareHostPeer(share.shareId, share.hostDeviceId),
      keepDenialNotifications ? { keepDenialNotifications: true } : undefined);
  }
  function emitChanged(rt: Runtime): Promise<void> | void {
    if (!current(rt)) return;
    const received = allReceived(rt);
    if (rt.removalReceipts.size) for (const share of cross.received()) rt.removalReceipts.delete(share.shareId);
    for (const share of received) rt.leftShareIds.delete(share.shareId);
    const permissionFingerprint = JSON.stringify(received.map(share => [share.shareId, share.memberId,
      share.providerId, share.hostDeviceId, share.status, share.owner.region]));
    if (permissionFingerprint !== metadataPermissionFingerprint) {
      metadataPermissionFingerprint = permissionFingerprint;
      const previousShares = new Map(metadataPermissionShares.map(share => [share.shareId, share]));
      const receivedById = new Map(received.map(share => [share.shareId, share]));
      const current = new Map(received.map(share => [share.shareId,
        JSON.stringify([share.memberId, share.providerId, share.hostDeviceId, share.status, share.owner.region])]));
      const targets = new Set<string>();
      for (const id of new Set([...accessEpochs.keys(), ...current.keys()])) {
        const fingerprint = current.get(id) ?? null, previous = accessEpochs.get(id);
        if (fingerprint !== null && previous?.fingerprint === fingerprint) continue;
        const before = previousShares.get(id), after = receivedById.get(id);
        if (before) targets.add(providerShareHostPeer(before.shareId, before.hostDeviceId));
        if (after) targets.add(providerShareHostPeer(after.shareId, after.hostDeviceId));
        if (fingerprint === null) accessEpochs.delete(id);
        else accessEpochs.set(id, { fingerprint, epoch: ++accessSequence });
      }
      for (const target of targets) ports.invalidateMetadata(target);
    }
    metadataPermissionShares = received;
    const fingerprint = JSON.stringify(received);
    if (fingerprint !== receivedFingerprint) { receivedFingerprint = fingerprint; receivedRevision++; }
    const unavailable = unavailableShareIds(rt);
    for (const share of received) {
      if (unavailable.has(share.shareId)) continue;
      rt.knownMembers.set(share.shareId, share.memberId);
    }
    const notified = JSON.stringify([fingerprint, confirmedRegions(rt), cross.isReceivedComplete(), [...unavailable]]);
    const retry = ports.prefs.retryRemovals();
    const notify = () => {
      if (!current(rt)) return;
      const changed = notified !== notifiedFingerprint;
      notifiedFingerprint = notified;
      receivedChangeSequence++;
      rt.events.changed(received.filter(share => !unavailable.has(share.shareId)), changed);
      for (const listener of receivedListeners) {
        try {
          listener(changed);
        } catch (error) {
          log.warn('received shares listener failed', { error: error instanceof Error ? error.message : String(error) });
        }
      }
    };
    notify();
    return retry;
  }

  const peerRestartListeners = new Set<(event: ProviderSharePeerRestartEvent) => void>();

  function notifyProviderSharePeerRestart(event: ProviderSharePeerRestartEvent): void {
    for (const listener of peerRestartListeners) {
      try {
        listener(event);
      } catch (error) {
        log.warn('provider share peer restart listener failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  function findReceivedShare(
    shareId: string,
    options?: { existingLease?: true; retainUnavailable?: true },
  ): ProviderShareReceived | null {
    if (!runtime || !current(runtime)) return null;
    if (!options?.retainUnavailable) {
      if (isShareLocallyUnavailable(runtime, shareId) || requiresFreshAuthority(runtime, shareId)) return null;
      if (!options?.existingLease && runtime?.listUnavailable && runtime.received.some(share => share.shareId === shareId)) return null;
      if (!options?.existingLease && cross.isShareListUnavailable(shareId)) return null;
    }
    return allReceived(runtime).find((share) => share.shareId === shareId) ?? null;
  }

  function shareDirectoryUnavailable(message: string): Error {
    const error = new Error(message);
    noteRemoteSendFailure(error, { hop: 'local-to-host', stage: 'share-directory' });
    return error;
  }

  function resolveRemoteAgentTarget(agentDeviceId: string): string {
    const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
    if (!shareId) return agentDeviceId;
    assertReceivedShareNotRemoved(shareId);
    const share = findReceivedShare(shareId);
    if (!share) {
      const removed = () => new Error('[REMOTE_AGENT_SHARE_REMOVED] this shared provider is no longer available');
      if (runtime?.leftShareIds.has(shareId)) throw removed();
      let hidden = false;
      try { hidden = ports.hiddenByEncryptedOnly(shareId); } catch { }
      if (hidden) throw new Error('[REMOTE_AGENT_SHARE_LEGACY_DISABLED] encrypted-only connections block this older share');
      if (!runtime || !current(runtime) || !runtime.listConfirmed || isShareLocallyUnavailable(runtime, shareId)
        || requiresFreshAuthority(runtime, shareId)
        || cross.hasUnconfirmedReceivedList()) {
        throw shareDirectoryUnavailable(PROVIDER_SHARE_UNAVAILABLE_MESSAGE);
      }
      throw removed();
    }
    if (share.status !== 'active') throw new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share');
    return providerShareHostPeer(share.shareId, share.hostDeviceId);
  }

  function assertReceivedShareNotRemoved(shareId: string): void {
    const rt = runtime;
    if (rt && current(rt) && rt.removalReceipts.get(shareId)?.isCurrent()) {
      throwIpcError('REMOTE_AGENT_SHARE_REMOVED', 'This shared provider is no longer available');
    }
  }

  function schedule(rt: Runtime): void {
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = null;
    if (runtime !== rt || rt.stopped) return;
    const now = performance.now();
    const recovery = activeRecovery(rt, now);
    let delay = rt.retryAfterMs ?? (rt.received.length > 0 ? RECEIVED_POLL_MS : RECEIVED_IDLE_POLL_MS);
    if (recovery?.isOnline() && rt.retryAfterMs !== undefined) {
      const retryDelay = RECEIVED_RECOVERY_DELAYS_MS[recovery.step];
      if (now + retryDelay < recovery.until) delay = Math.max(retryDelay, rt.nextCatalogRetryAt - now);
    }
    rt.pollAt = now + delay;
    rt.timer = setTimeout(() => {
      const recovery = activeRecovery(rt, performance.now());
      if (recovery && !recovery.isOnline()) {
        recovery.wasOffline = true;
        schedule(rt);
        return;
      }
      void refreshReceivedShares('poll');
    }, delay);
    (rt.timer as { unref?: () => void }).unref?.();
  }

  function activeRecovery(rt: Runtime, now: number): Runtime['recovery'] {
    if (rt.recovery && now >= rt.recovery.until) rt.recovery = undefined;
    return rt.recovery;
  }

  function wakeReceivedShareRefresh(isOnline: () => boolean): void {
    const rt = runtime;
    if (!rt || !current(rt)) return;
    const now = performance.now();
    const recovery = activeRecovery(rt, now) ?? (rt.recovery = {
      until: now + RECEIVED_RECOVERY_WINDOW_MS, step: 0, wasOffline: false, isOnline,
    });
    if (!recovery.isOnline()) {
      recovery.wasOffline = true;
      return;
    }
    const due = rt.pollAt !== undefined && now >= rt.pollAt;
    const wasOffline = recovery.wasOffline;
    recovery.wasOffline = false;
    if (!rt.refreshing && now >= rt.nextCatalogRetryAt &&
      (due || wasOffline || (rt.retryAfterMs !== undefined && recovery.step === 0))) {
      void refreshReceivedShares('network-recovery');
    }
  }

  function stopProviderShareGuest(): void {
    receivedRevision++; receivedFingerprint = ''; notifiedFingerprint = '';
    consentDiagnostics.clear();
    cross.stop();
    const rt = runtime;
    if (!rt) return;
    rt.stopped = true;
    if (rt.timer) clearTimeout(rt.timer);
    rt.continuity.stop();
    rt.stopAuthority?.();
    for (const pending of rt.pending.values()) if (pending.timer) clearTimeout(pending.timer);
    runtime = null;
  }

  function refreshReceivedShares(reason: string): Promise<void> {
    const rt = runtime;
    if (!rt) return Promise.resolve();
    if (rt.refreshing) return rt.refreshing;
    const run = (async () => {
      try {
        while (current(rt)) {
          let before = rt.received;
          const requested = providerListTime(true);
          const requestedRegion = ports.authRealm();
          const requestedGeneration = ports.ownerScopeKey();
          try {
            const received = await ports.listReceived();
            if (!current(rt) || ports.authRealm() !== requestedRegion) return;
            if (ports.ownerScopeKey() !== requestedGeneration) continue;
            if (rt.received !== before || received.authorityCurrent?.() === false) continue;
            rt.authorityIncomplete = received.authorityIncomplete === true;
            rt.continuity.update(received, requested.wall, requested.mono, requested.suspendedMs);
            rt.retryAfterMs = received.retryAfterMs;
            const receivedIds = received.map(share => share.shareId);
            const unavailable = new Set(received.unavailableShareIds);
            for (const share of received) {
              rt.removalReceipts.delete(share.shareId);
              const source = received.authoritySource?.(share.shareId), previous = rt.shareAuthorities.get(share.shareId);
              if (source && previous && source !== previous) {
                rt.authorityIncomplete = true;
                unavailable.add(share.shareId); rt.blockedShareIds.add(share.shareId);
              }
              else if (source) rt.shareAuthorities.set(share.shareId, source);
            }
            if (rt.authorityIncomplete) {
              const present = new Set(receivedIds);
              for (const id of [...rt.unavailable, ...before.map(share => share.shareId)]) {
                if (!present.has(id)) unavailable.add(id);
              }
            }
            rt.received = received;
            if (!rt.authorityIncomplete) {
              const present = new Set(receivedIds);
              for (const id of rt.shareAuthorities.keys()) if (!present.has(id)) rt.shareAuthorities.delete(id);
            }
            rt.unavailable = unavailable;
            if (rt.authorityIncomplete || rt.unavailable.size) rt.catalogGeneration++;
            rt.listConfirmed = !rt.authorityIncomplete;
            rt.listUnavailable = false;
            rt.fetchedAt = Date.now();
            const requestAnchor = makeViewAnchor(requestedRegion, requested);
            if (!rt.authorityIncomplete) rt.viewAnchor = requestAnchor;
            const confirmed = new Map<string, ViewAnchor>();
            const retained = new Set(received.retainedShareIds);
            rt.retained = retained;
            for (const id of rt.blockedShareIds) {
              if (!rt.authorityIncomplete && !isShareLocallyUnavailable(rt, id)
                || received.some(share => share.shareId === id && !retained.has(id) && !isShareLocallyUnavailable(rt, id))) {
                rt.blockedShareIds.delete(id);
              }
            }
            for (const share of received) {
              const key = shareViewKey(share);
              const anchor = isShareLocallyUnavailable(rt, share.shareId) || retained.has(share.shareId)
                ? rt.confirmedShareViews.get(key)
                : requestAnchor;
              if (anchor) confirmed.set(key, anchor);
            }
            rt.confirmedShareViews = confirmed;
            before = received;
            const changed = emitChanged(rt);
            if (changed) await changed;
          } catch (error) {
            if (ports.ownerScopeKey() !== requestedGeneration) continue;
            if (current(rt) && rt.received !== before) continue;
            if (current(rt)) {
              rt.catalogGeneration++;
              const wasConfirmed = rt.listConfirmed;
              rt.listConfirmed = false;
              rt.retryAfterMs = Math.min(60_000, (rt.retryAfterMs ?? 2_500) * 2);
              const failure = error as { status?: number; statusCode?: number; code?: string; retryAt?: number } | null | undefined;
              if ((failure?.statusCode ?? failure?.status) === 429 || failure?.code === 'RATE_LIMITED') {
                const retryAt = failure?.retryAt;
                const delay = typeof retryAt === 'number' && Number.isFinite(retryAt)
                  ? Math.max(0, retryAt - Date.now()) : RECEIVED_POLL_MS;
                rt.nextCatalogRetryAt = Math.max(rt.nextCatalogRetryAt, performance.now() + delay);
              }
              log.warn('received shares refresh failed', { reason, error: error instanceof Error ? error.message : String(error) });
              if (error instanceof ProviderShareListUnavailableError) {
                rt.authorityIncomplete = true;
                rt.unavailable = new Set([...rt.unavailable, ...error.unavailableShareIds]);
                for (const id of error.unavailableShareIds) rt.blockedShareIds.add(id);
                rt.listUnavailable = false;
                rt.retained = new Set(rt.received.map(share => share.shareId));
                void emitChanged(rt);
              } else if (isAuthoritativeShareListDenial(error)) {
                rt.received = [];
                rt.listUnavailable = false;
                rt.unavailable = new Set();
                rt.authorityIncomplete = false;
                rt.confirmedShareViews = new Map();
                if (rt.fetchedAt === 0) rt.fetchedAt = Date.now();
                void emitChanged(rt);
              } else {
                const wasUnavailable = rt.listUnavailable;
                rt.listUnavailable = true;
                if (wasConfirmed || (!wasUnavailable && rt.received.length > 0)) void emitChanged(rt);
              }
            }
          }
          return;
        }
      } finally {
        rt.refreshing = null;
        const recovery = activeRecovery(rt, performance.now());
        schedule(rt);
        if (recovery && rt.recovery === recovery) {
          recovery.step = rt.retryAfterMs === undefined ? 0 : Math.min(recovery.step + 1, RECEIVED_RECOVERY_DELAYS_MS.length - 1);
        }
      }
    })();
    rt.refreshing = run;
    return run;
  }

  async function refreshReceivedSharesAfterCurrent(reason: string, rt = runtime): Promise<void> {
    if (!rt || !current(rt)) return;
    if (rt.refreshing) await rt.refreshing;
    if (current(rt)) await refreshReceivedShares(reason);
  }

  let lastAccessFailureRefreshAt = 0;

  function markProviderShareAccessFailure(refusedShareId?: string): void {
    if (!refusedShareId) return;
    const previous = accessEpochs.get(refusedShareId);
    accessEpochs.set(refusedShareId, { fingerprint: previous?.fingerprint ?? null, epoch: ++accessSequence });
    const share = findReceivedShare(refusedShareId);
    if (share) invalidateShareMetadataTarget(share, true);
    for (const listener of receivedListeners) {
      try { listener(true); } catch (error) { log.warn('received share denial listener failed', { error: String(error) }); }
    }
  }

  function refreshAfterProviderShareAccessFailure(): void {
    const now = Date.now();
    if (!runtime || now - lastAccessFailureRefreshAt < ACCESS_FAILURE_REFRESH_MS) return;
    lastAccessFailureRefreshAt = now;
    void refreshReceivedShares('access-failure');
  }

  function localRegionBudget(rt: Runtime, unavailable: ReadonlySet<string>): Partial<Record<Region, ProviderShareRegionBudget>> {
    if (rt.fetchedAt <= 0) return {};
    const activeRegion = ports.authRealm();
    const usable = rt.received.filter(share => !unavailable.has(share.shareId));
    if (usable.length > 0) {
      const anchors: ViewAnchor[] = [];
      for (const share of usable) {
        const anchor = rt.confirmedShareViews.get(shareViewKey(share));
        if (!anchor || anchor.region !== activeRegion) return {};
        anchors.push(anchor);
      }
      const oldest = anchors.reduce((a, b) => (a.order <= b.order ? a : b));
      const budget = displayAnchorBudget(oldest);
      const remainingMs = Math.min(...anchors.map(anchor => displayAnchorBudget(anchor).remainingMs));
      return { [activeRegion]: { ...budget, remainingMs } };
    }
    if (rt.viewAnchor && rt.viewAnchor.region === activeRegion) {
      return { [activeRegion]: displayAnchorBudget(rt.viewAnchor) };
    }
    return {};
  }

  function session(rt: Runtime): ProviderShareGuestSession {
    return {
      pending: rt.pending,
      current: () => current(rt),
      active: () => runtime === rt && !rt.stopped,
      refreshMembership: () => refreshReceivedSharesAfterCurrent('already-member', rt),
      settled: (state, preview) => rt.events.settled(state, preview),
      shareOfMember: memberId => allReceived(rt).find(share => share.memberId === memberId)?.shareId
        ?? [...rt.knownMembers].find(([, member]) => member === memberId)?.[0] ?? null,
      noteLeft(shareId, memberId) {
        rt.leftShareIds.add(shareId);
        const ids = pendingDepartures.get(rt.departureScope)?.ids ?? new Set<string>();
        ids.add(memberId);
        pendingDepartures.set(rt.departureScope, { ids, revision: ++leftMemberSequence });
      },
      dropMember(memberId) {
        rt.received = rt.received.filter((share) => share.memberId !== memberId);
        return emitChanged(rt);
      },
    };
  }

  return {
    requireSession: () => session(requireRuntime()),
    providerShareReceivedChangeSequence: (): number => receivedChangeSequence,
    providerShareReceivedRevision: (): number => receivedRevision,
    providerShareAccessEpoch,
    findReceivedShare,
    resolveRemoteAgentTarget,
    stopProviderShareGuest,
    refreshReceivedShares,
    refreshReceivedSharesAfterCurrent: (reason: string) => refreshReceivedSharesAfterCurrent(reason),
    wakeReceivedShareRefresh,

    onProviderShareReceivedChanged(listener: (changed: boolean) => void): () => void {
      receivedListeners.add(listener);
      return () => {
        receivedListeners.delete(listener);
      };
    },

    notifyReceivedShareCatalogChanged(agentDeviceId: string): void {
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      if (shareId) ports.resetStandbyBackoff({ shareId });
      for (const listener of catalogChangedListeners) {
        try {
          listener(agentDeviceId);
        } catch (error) {
          log.warn('received share catalog listener failed', { error: error instanceof Error ? error.message : String(error) });
        }
      }
    },

    onReceivedShareCatalogChanged(listener: (agentDeviceId: string) => void): () => void {
      catalogChangedListeners.add(listener);
      return () => {
        catalogChangedListeners.delete(listener);
      };
    },

    onProviderSharePeerRestart(listener: (event: ProviderSharePeerRestartEvent) => void): () => void {
      peerRestartListeners.add(listener);
      return () => {
        peerRestartListeners.delete(listener);
      };
    },

    getConfirmedReceivedShareIds(): ReadonlySet<string> | null {
      const rt = runtime;
      if (!rt || !current(rt) || membershipConfirmedRegions(rt).length !== 2) return null;
      return new Set(allReceived(rt).map(share => share.shareId));
    },

    assertReceivedShareNotRemoved,

    isReceivedShareExplicitlyLeft(shareId: string): boolean {
      const rt = runtime;
      return Boolean(rt && current(rt) && rt.leftShareIds.has(shareId));
    },

    skipsReceivedShareCredentialConsent(agentDeviceId: string): boolean {
      const rt = runtime;
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      if (shareId === null || !ports.isAuthenticated() || ports.isBoundaryPending() ||
        !ports.ownerPushStamp().dataOwnerId) return false;
      if (rt && current(rt) && rt.leftShareIds.has(shareId)) return declineAfterExplicitLeave(shareId);
      if (!ports.prefs.isCredentialConsentSkipped(shareId)) return false;
      consentDiagnostics.delete(shareId);
      return true;
    },

    receivedShareCredentialTrustInfo(agentDeviceId: string): { ownerName: string; providerLabel?: string } | null {
      const rt = runtime;
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      if (!rt || !current(rt) || shareId === null) return null;
      if (rt.retained.has(shareId)) return null;
      const share = findReceivedShare(shareId);
      if (!share || share.status !== 'active' || rt.knownMembers.get(shareId) !== share.memberId) return null;
      const ownerName = share.owner.displayName?.trim();
      if (!ownerName) return null;
      const providerLabel = share.providerLabel?.trim() || undefined;
      return providerLabel ? { ownerName, providerLabel } : { ownerName };
    },

    findReceivedShareForExecution(shareId: string, options?: { existingLease: true }): ProviderShareReceived | null {
      const rt = runtime;
      if (!rt || !current(rt)) return null;
      if (rt.blockedShareIds.has(shareId) || requiresFreshAuthority(rt, shareId)) return null;
      const share = findReceivedShare(shareId, options);
      if (share) return share;
      if (!options?.existingLease && rt.listUnavailable) return null;
      if (!isShareLocallyUnavailable(rt, shareId)) return null;
      const retained = allReceived(rt).find(row => row.shareId === shareId && row.status === 'active');
      if (!retained) return null;
      const anchor = rt.confirmedShareViews.get(shareViewKey(retained));
      return anchor && viewAnchorBudget(anchor).remainingMs > 0
        && ports.hasGuestRoute(shareId, retained.memberId, retained.hostDeviceId) ? retained : null;
    },

    async resolveRemoteAgentTargetWhenReady(
      agentDeviceId: string,
      options?: { retryDirectory: true },
    ): Promise<string> {
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      if (!shareId) return agentDeviceId;
      const rt = runtime;
      if (!rt || !current(rt)) throw shareDirectoryUnavailable('[DEVICE_LINK_NOT_CONNECTED] provider sharing is not ready');
      assertReceivedShareNotRemoved(shareId);
      const localUnavailable = () => isShareLocallyUnavailable(rt, shareId) || requiresFreshAuthority(rt, shareId)
        || (rt.listUnavailable && rt.received.some(share => share.shareId === shareId));
      if (options?.retryDirectory) {
        if (rt.leftShareIds.has(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
        const missing = !allReceived(rt).some(share => share.shareId === shareId);
        if (localUnavailable() || (missing && !cross.isShareListUnavailable(shareId))) {
          if (rt.refreshing) {
            await rt.refreshing;
          } else if (performance.now() >= rt.nextCatalogRetryAt) {
            rt.nextCatalogRetryAt = performance.now() + CATALOG_RETRY_INTERVAL_MS;
            await refreshReceivedShares('catalog-retry');
          }
        } else if (cross.isShareListUnavailable(shareId)) {
          await cross.retryReceivedForShare(shareId);
        }
        if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
        assertReceivedShareNotRemoved(shareId);
        if (!localUnavailable() && !cross.isShareListUnavailable(shareId)) {
          return resolveRemoteAgentTarget(agentDeviceId);
        }
      }
      if (localUnavailable() || cross.isShareListUnavailable(shareId)) {
        throw shareDirectoryUnavailable('[DEVICE_LINK_NOT_CONNECTED] shared provider service is unavailable');
      }
      if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
      if (rt.fetchedAt === 0) await refreshReceivedShares('resolve');
      if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
      if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
      await Promise.all(rt.groupRecoveries);
      if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
      if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
      const crossReady = await cross.waitForReceived();
      if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
      assertReceivedShareNotRemoved(shareId);
      if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
      if (rt.fetchedAt === 0 || !crossReady) throw shareDirectoryUnavailable('[DEVICE_LINK_NOT_CONNECTED] shared providers are not loaded yet');
      return resolveRemoteAgentTarget(agentDeviceId);
    },

    captureProviderShareGroupRecovery(): (agentDeviceIds: readonly string[]) => Promise<void> {
      const rt = runtime;
      const needsDiscovery = (id: string) => rt !== null && (isShareLocallyUnavailable(rt, id) || !allReceived(rt).some(share => share.shareId === id));
      return (agentDeviceIds) => {
        if (!rt || !current(rt)) return Promise.resolve();
        const missing = agentDeviceIds.map(parseProviderShareAgentDeviceId)
          .filter((id): id is string => !!id && needsDiscovery(id));
        if (missing.length === 0) return Promise.resolve();
        const recovery = (async () => {
          if (Date.now() >= rt.nextGroupLocalRefreshAt) {
            rt.nextGroupLocalRefreshAt = Date.now() + GROUP_LOCAL_REFRESH_INTERVAL_MS;
            await refreshReceivedShares('remote-group');
          } else {
            await rt.refreshing;
          }
          if (!current(rt)) return;
          await cross.restoreReceivedForRemoteGroup(missing.filter(needsDiscovery));
        })();
        rt.groupRecoveries.add(recovery);
        return recovery.finally(() => { rt.groupRecoveries.delete(recovery); });
      };
    },

    startProviderShareGuest(events: ProviderShareGuestEvents, options: { userDataDir?: string } = {}): void {
      stopProviderShareGuest();
      const scope = ports.shareOwnerKey();
      const rt: Runtime = {
        realm: ports.authRealm(),
        catalogGeneration: 0,
        ownerLifetime: ports.ownerLifetime(),
        continuity: new ProviderShareListContinuity(() => { if (current(rt)) void emitChanged(rt); }, () => providerListTime(true)),
        retained: new Set(),
        blockedShareIds: new Set(),
        shareAuthorities: new Map(),
        removalReceipts: new Map(),
        events,
        scope,
        received: [],
        fetchedAt: 0,
        viewAnchor: null,
        confirmedShareViews: new Map(),
        unavailable: new Set(), authorityIncomplete: false,
        listConfirmed: false,
        listUnavailable: false,
        leftShareIds: new Set(),
        knownMembers: new Map(),
        departureScope: JSON.stringify([ports.authRealm(), scope]),
        timer: null,
        refreshing: null,
        pending: new Map(),
        groupRecoveries: new Set(),
        nextGroupLocalRefreshAt: 0,
        nextCatalogRetryAt: 0,
        stopped: false,
      };
      runtime = rt;
      rt.stopAuthority = ports.onAuthorityObservation(event => {
        if (event.received && current(rt) && event.isCurrent()) {
          const unavailable = new Set([...event.shareIds, ...(event.unavailableAll ? rt.received.map(share => share.shareId) : []), ...[...rt.shareAuthorities]
            .filter(([, source]) => event.unavailableSources?.has(source)).map(([id]) => id)]);
          let availabilityChanged = false;
          let renewed: string[] = [];
          const snapshot = event.receivedList;
          const next = snapshot && new Map(snapshot.shares.map(share => [share.shareId, share]));
          const omission = snapshot?.confirmedAt && !event.incomplete
            ? { sourceKey: snapshot.sourceKey, confirmation: snapshot.confirmedAt, isCurrent: event.isCurrent } : null;
          for (const [id, receipt] of rt.removalReceipts) {
            if (next?.has(id) || event.unavailableAll || unavailable.has(id) || event.unavailableSources?.has(receipt.sourceKey)) {
              rt.removalReceipts.delete(id);
            } else if (omission?.sourceKey === receipt.sourceKey && snapshot?.previousConfirmation === receipt.confirmation) {
              rt.removalReceipts.set(id, omission);
            } else if (snapshot?.sourceKey === receipt.sourceKey) {
              rt.removalReceipts.delete(id);
            }
          }
          if (snapshot && next) {
            if (omission && snapshot.previouslyListedShareIds) for (const id of snapshot.previouslyListedShareIds) {
              if (!next.has(id) && rt.shareAuthorities.get(id) === snapshot.sourceKey) rt.removalReceipts.set(id, omission);
            }
            renewed = rt.received.filter(share => {
              const after = next.get(share.shareId);
              return rt.shareAuthorities.get(share.shareId) === snapshot.sourceKey && after?.status === 'active'
                && after.memberId === share.memberId && after.providerId === share.providerId && after.hostDeviceId === share.hostDeviceId;
            }).map(share => share.shareId);
            for (const share of rt.received) if (snapshot.previousShareIds.has(share.shareId)
              || next.has(share.shareId) || rt.shareAuthorities.get(share.shareId) === snapshot.sourceKey) {
              const after = next.get(share.shareId), source = rt.shareAuthorities.get(share.shareId);
              if (source && source !== snapshot.sourceKey || !after || after.status !== 'active'
                || after.memberId !== share.memberId || after.providerId !== share.providerId || after.hostDeviceId !== share.hostDeviceId) {
                unavailable.add(share.shareId);
              }
            }
          }
          if (event.retainedShareIds?.size) rt.retained = new Set([...rt.retained, ...event.retainedShareIds]);
          if (event.incomplete || unavailable.size) {
            const changed = !rt.authorityIncomplete || [...unavailable].some(id => !rt.unavailable.has(id));
            rt.authorityIncomplete = true;
            rt.catalogGeneration++;
            rt.listConfirmed = false;
            rt.unavailable = new Set([...rt.unavailable, ...unavailable]);
            for (const id of unavailable) rt.blockedShareIds.add(id);
            availabilityChanged = changed || availabilityChanged;
          }
          if (event.receivedList?.confirmedAt) {
            rt.continuity.confirm(renewed, event.receivedList.confirmedAt);
            const recovered = new Set(renewed.filter(id => !unavailable.has(id) && !rt.continuity.isUnavailable(id)));
            for (const id of recovered) {
              availabilityChanged = rt.unavailable.has(id) || rt.blockedShareIds.has(id) || availabilityChanged;
              rt.blockedShareIds.delete(id);
            }
            rt.unavailable = new Set([...rt.unavailable].filter(id => !recovered.has(id)));
          }
          if (availabilityChanged) void emitChanged(rt);
        }
      });
      void refreshReceivedShares('start');
      if (options.userDataDir) cross.start({ changed: () => emitChanged(rt),
        catalogChanged: device => { if (current(rt)) rt.events.catalogChanged?.(device); },
        peerRestart: event => { if (current(rt)) notifyProviderSharePeerRestart(event); },
      }, { userDataDir: options.userDataDir });
    },

    markProviderShareAccessFailure,
    refreshAfterProviderShareAccessFailure,

    noteProviderShareAccessFailure(refusedShareId?: string): void {
      markProviderShareAccessFailure(refusedShareId);
      refreshAfterProviderShareAccessFailure();
    },

    getReceivedShares(options?: { retainUnavailable: true }): readonly ProviderShareReceived[] {
      const rt = runtime;
      if (!rt || !current(rt)) return [];
      const received = allReceived(rt);
      if (options?.retainUnavailable) return received;
      const unavailable = unavailableShareIds(rt);
      return received.filter(share => !unavailable.has(share.shareId));
    },

    captureReceivedCatalog(peer: PeerCatalog | null, local: CatalogInvoke | null) {
      const rt = runtime;
      if (!rt || !peer || peer.region !== (rt.realm === 'cn' ? 'global' : 'cn')) return null;
      const key = ports.ownerScopeKey();
      const generation = rt.catalogGeneration;
      const sequence = accessSequence;
      const fingerprint = metadataPermissionFingerprint;
      const confirmed = () => current(rt) && key === ports.ownerScopeKey() && rt.realm === ports.authRealm()
        && peer.ownerKey === key && peer.ownerLifetime === rt.ownerLifetime && generation === rt.catalogGeneration
        && rt.listConfirmed && !rt.authorityIncomplete && !rt.listUnavailable && !rt.unavailable.size
        && sequence === accessSequence && fingerprint === metadataPermissionFingerprint;
      if (!confirmed()) return null;
      const shares = [...rt.received, ...peer.shares];
      const byId = new Map(shares.map(row => [row.shareId, row]));
      const peerEpoch = (id: string) => peer.accessEpoch?.(id) ?? 0;
      const remote = new Map(peer.shares.map(row => [row.shareId, peerEpoch(row.shareId)]));
      if ([...remote.values()].some(epoch => !Number.isSafeInteger(epoch) || epoch <= 0)) return null;
      const epoch = (id: string) => remote.has(id) ? peerEpoch(id) : providerShareAccessEpoch(id);
      if (byId.size !== shares.length || shares.some(row => !SHARE_ID.test(row.shareId) || !row.memberId || !row.hostDeviceId)
        || rt.received.some(row => !findReceivedShare(row.shareId))) return null;
      const assertCurrent = () => {
        if (!confirmed()) throwIpcError('PERMISSION_DENIED', 'Provider share changed');
        peer.assertCurrent();
      };
      assertCurrent();
      const invoke: CatalogInvoke = (target, channel, args, options) => {
        const id = parseProviderShareAgentDeviceId(target);
        if (!id || channel !== 'maker:provider:list' || byId.get(id)?.status !== 'active')
          throwIpcError('PERMISSION_DENIED', 'Invalid catalog target');
        const send = remote.has(id) ? peer.invoke : local;
        const preSend = () => {
          assertCurrent();
          if (remote.has(id) && remote.get(id) !== epoch(id)) throwIpcError('PERMISSION_DENIED', 'Share membership changed');
          options?.preSend?.();
        };
        preSend();
        if (!send) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share is offline');
        return send(target, channel, args, { preSend });
      };
      return { shares, invoke, assertCurrent, epoch,
        find: (id: string) => remote.has(id) ? byId.get(id) : findReceivedShare(id) };
    },

    isReceivedSharesReady(): boolean {
      const rt = runtime;
      return !!rt && current(rt) && rt.fetchedAt > 0 && cross.isReceivedReady();
    },

    providerShareDirectoryRegion(share: ProviderShareReceived): Region {
      const rt = runtime;
      if (rt && current(rt) && rt.received.some(item => item.shareId === share.shareId)) {
        return ports.authRealm();
      }
      return share.owner.region;
    },

    getReceivedSharesSnapshot(recovery?: ProviderShareFavoriteRecovery): ProviderShareReceivedSnapshot {
      const rt = runtime;
      const valid = !!rt && current(rt);
      const ownerStamp = ports.ownerPushStamp();
      let departure = valid ? pendingDepartures.get(rt.departureScope) : undefined;
      if (valid && recovery && recovery.ownerStamp.dataOwnerId === ownerStamp.dataOwnerId &&
          recovery.ownerStamp.ownerGeneration === ownerStamp.ownerGeneration) {
        if (departure && recovery.cleanedLeftMemberRevision === departure.revision) {
          pendingDepartures.delete(rt.departureScope);
          departure = undefined;
        }
        cross.ensureReceivedForFavorites(recovery.regions);
      }
      const loadedRegions = valid ? confirmedRegions(rt) : [];
      const unavailableSet = valid ? unavailableShareIds(rt) : new Set<string>();
      const localBudget = valid ? localRegionBudget(rt, unavailableSet) : {};
      const regionBudget = valid ? { ...localBudget, ...cross.confirmedRegionBudgets() } : {};
      const shareBudgetRegions: Record<string, Region> = {};
      if (valid) {
        const activeRegion = ports.authRealm();
        for (const share of rt.received) {
          if (share.owner.region !== activeRegion) shareBudgetRegions[share.shareId] = activeRegion;
        }
      }
      const received = valid ? allReceived(rt) : [];
      const unavailable = [...unavailableSet];
      return {
        ownerStamp,
        receivedChangeSequence,
        confirmedRegions: loadedRegions,
        received,
        ...(departure ? { leftMemberIds: [...departure.ids], leftMemberRevision: departure.revision } : {}),
        ...(unavailable.length ? { unavailableShareIds: unavailable } : {}),
        active: valid,
        ...(Object.keys(regionBudget).length > 0 ? { regionBudget } : {}),
        ...(Object.keys(shareBudgetRegions).length > 0 ? { shareBudgetRegions } : {}),
      };
    },
  };
}

export type ProviderShareGuestCore = ReturnType<typeof createProviderShareGuestCore>;
