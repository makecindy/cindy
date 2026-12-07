/**
 * 供应商分享 · 受邀者这台电脑(guest)。
 *
 *  - 已收到的分享：REST 列表的本机缓存(同区域)，加上跨区域分享(providerShareCrossRegion)，
 *    供模型列表与远程 Agent 路由使用；
 *  - 加入：预览链接、用自己的身份名片发送申请、等待分享者同意、撤回；链接属于另一个官方区域时
 *    走跨区域流程(服务端开关关闭时提示暂不支持)；
 *  - 任务绑定：任务记录里「Agent 在哪台电脑」写成 `share:<shareId>`，发起远程 Agent 请求时
 *    在这里换成分享者那台电脑的本地 peer key(`providerShareHostPeer`)。旧版本读到这个值只会
 *    当作连不上的电脑处理。
 */
import {
  PROVIDER_METADATA_TRUST_MS,
  isProviderAccessDeniedError,
  parseProviderShareInvitationIntent,
  parseProviderShareLink,
  providerShareHostPeer,
  type ProviderShareInvitationIntent,
  type ProviderShareLinkPreview,
  type ProviderShareReceived,
  type ProviderShareRequestState,
} from '@cindy/device-link';

import { activeOwnerScopeKey, getDataOwnerLifetime, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import type { ProviderShareFavoriteRecovery, ProviderShareReceivedSnapshot, ProviderShareRegionBudget } from '../../shared/providerShare.js';
import { getActiveAuthRealm, getAuthState } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import { ProviderShareListContinuity, ProviderShareListUnavailableError, onProviderShareAuthorityObservation } from './providerShareListContinuity.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { fetchIdentityCard, providerShareApi, providerShareHiddenByEncryptedOnly, providerShareOwnerKey, sha256Hex, resolveAgentNetProviderShareLink } from './providerShareApi.js';
import {
  crossRegionGetRequest,
  crossRegionLeave,
  crossRegionOfIntent,
  crossRegionPreview,
  crossRegionSendRequest,
  crossRegionWithdraw,
  getCrossRegionReceived,
  isCrossRegionShareListUnavailable,
  hasUnconfirmedCrossRegionReceivedList,
  getMembershipConfirmedCrossRegionReceivedRegions,
  getUnavailableCrossRegionShareIds,
  getConfirmedCrossRegionRegionBudgets,
  getConfirmedCrossRegionReceivedRegions,
  isCrossRegionReceivedComplete,
  isCrossRegionReceivedReady,
  ensureCrossRegionReceivedForFavorites,
  refreshProviderShareCrossRegion,
  retryCrossRegionReceivedForShare,
  restoreCrossRegionReceivedForRemoteGroup,
  waitForCrossRegionReceived,
  startProviderShareCrossRegion,
  stopProviderShareCrossRegion,
} from './providerShareCrossRegion.js';
import { captureProviderShareGuestPrefsRemoval, isProviderShareCredentialConsentSkipped, pruneProviderShareGuestPrefs } from './providerShareGuestPrefs.js';
import { invalidateProviderMetadataContinuity } from './providerMetadataContinuity.js';
import { resetStandbyCatalogBackoff } from './providerShareAvailabilityBackoff.js';
import { hasAgentNetProviderGuestRoute } from './agentNetSharing.js';

const log = createLogger('provider-share:guest');

const RECEIVED_POLL_MS = 60_000;
const RECEIVED_IDLE_POLL_MS = 5 * 60_000;
const REQUEST_POLL_MS = 4_000;
const ACCESS_FAILURE_REFRESH_MS = 10_000;
const CATALOG_RETRY_INTERVAL_MS = 10_000;
const GROUP_LOCAL_REFRESH_INTERVAL_MS = 30_000;
const SHARE_DEVICE_PREFIX = 'share:';
// 任务记录里的电脑 id 最长 128 个字符(含 `share:` 前缀)。
const SHARE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,121}$/;

type Region = 'cn' | 'global';

export interface ProviderShareGuestEvents {
  catalogChanged?(agentDeviceId: string): void;
  /**
   * Every poll. `changed` is false when the list and its confirmation are the same as
   * the previous call: local windows still re-check stale catalogs, but controllers
   * need no model catalog push.
   */
  changed(received: readonly ProviderShareReceived[], changed: boolean): void;
  /** 发出的申请有了结果(同意、拒绝、过期、撤回)。 */
  settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void;
}

interface PendingRequest {
  state: ProviderShareRequestState;
  preview: ProviderShareLinkPreview | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** 跨区域申请：对方区域与只限这条申请的令牌(只在内存里)。 */
  cross: { region: Region; requestToken: string } | null;
}

interface Runtime {
  ownerLifetime: number;
  continuity: ProviderShareListContinuity;
  stopAuthority?: () => void;
  shareAuthorities: Map<string, string>;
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
  /** Shares explicitly left during this runtime keep the original removed verdict. */
  leftShareIds: Set<string>;
  /** The service retains member IDs for the same share/account across approvals. */
  knownMembers: Map<string, string>;
  departureScope: string;
  fetchedAt: number;
  viewAnchor: ViewAnchor | null;
  confirmedShareViews: ReadonlyMap<string, ViewAnchor>;
  timer: ReturnType<typeof setTimeout> | null;
  refreshing: Promise<void> | null;
  pending: Map<string, PendingRequest>;
  groupRecoveries: Set<Promise<void>>;
  nextGroupLocalRefreshAt: number;
  nextCatalogRetryAt: number;
  stopped: boolean;
}

interface ResolvedLink {
  intent: ProviderShareInvitationIntent;
  /** null = 本区域。 */
  region: Region | null;
  v2?: ReturnType<typeof resolveAgentNetProviderShareLink>;
}

interface ViewAnchor {
  id: string;
  order: number;
  region: Region;
  wall: number;
  mono: number;
  expired?: true;
}

let runtime: Runtime | null = null;
let receivedRevision = 0;
let receivedFingerprint = '';
/**
 * What the last `changed` event carried: the list plus whether it is confirmed. The
 * list is polled every minute; the event still fires every poll (local cleanup and
 * stale-catalog checks rely on it) but says whether anything changed, so the model
 * catalog push to every controlling computer is only sent on a real change.
 */
let notifiedFingerprint = '';
let receivedChangeSequence = 0;

export function providerShareReceivedChangeSequence(): number {
  return receivedChangeSequence;
}
let viewAnchorSequence = 0;
let leftMemberSequence = 0;
type DepartureReceipts = { ids: Set<string>; revision: number };
// LocalStorage cleanup can outlive a device-link owner handoff within Main.
const pendingDepartures = new Map<string, DepartureReceipts>();
/** 用于只读分享投影的在途校验；暂停后恢复也不能复用旧回包。 */
export function providerShareReceivedRevision(): number { return receivedRevision; }

function makeViewAnchor(region: Region, wall: number, mono: number): ViewAnchor {
  const order = ++viewAnchorSequence;
  return { id: 'local:' + region + ':' + wall + ':' + mono + ':' + order, order, region, wall, mono };
}

/** A snapshot budget is measured from the list request start, using both clocks. */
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

function current(rt: Runtime): boolean {
  return runtime === rt && !rt.stopped && getAuthState().isAuthenticated && !isAppSessionBoundaryPending()
    && providerShareOwnerKey() === rt.scope && getDataOwnerLifetime() === rt.ownerLifetime;
}

/** A definitive refusal ends this account/device's retained local directory. */
function isAuthoritativeShareListDenial(error: unknown): boolean {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown } : {};
  // The peer-region feature flag is not a local membership refusal.
  if (row.code === 'PROVIDER_SHARE_CROSS_REGION_DISABLED'
    || (typeof row.message === 'string' && row.message.startsWith('[PROVIDER_SHARE_CROSS_REGION_DISABLED]'))) {
    return false;
  }
  const status = row.statusCode ?? row.status;
  return isProviderAccessDeniedError(error) || status === 401 || status === 403;
}

function requireRuntime(): Runtime {
  const rt = runtime;
  if (!rt || !current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
  return rt;
}

function allReceived(rt: Runtime | null): ProviderShareReceived[] {
  return rt ? [...rt.received, ...getCrossRegionReceived()] : [];
}

/** 已收到的分享变化的旁听者(见 onProviderShareReceivedChanged)。 */
const receivedListeners = new Set<(changed: boolean) => void>();
/** 已收到分享的远端目录发生变更的旁听者(见 onReceivedShareCatalogChanged)。 */
const catalogChangedListeners = new Set<(agentDeviceId: string) => void>();

/** 已拿到权威名单的区域(本区域要拉到过一次；对方区域按跨区域运行时的已加载状态)。 */
function confirmedRegions(rt: Runtime): Region[] {
  return [...(rt.fetchedAt > 0 && !rt.authorityIncomplete ? [getActiveAuthRealm()] : []), ...getConfirmedCrossRegionReceivedRegions()];
}

function membershipConfirmedRegions(rt: Runtime): Region[] {
  return [...(rt.listConfirmed ? [getActiveAuthRealm()] : []),
    ...getMembershipConfirmedCrossRegionReceivedRegions()];
}

/**
 * 可以据此清掉「信任 {分享者}」的区域。本区名单也会带来对方区域的 Agent-Net 分享，旧版本把这类信任
 * 记在分享者区域下；只凭对方区域确认就清，会在重启时(本区名单还没回来)误删。所以本区名单确认之前
 * 不清任何区域，与供应商组的成员清理同一口径。
 */
function trustCleanupConfirmedRegions(rt: Runtime): Region[] {
  return rt.listConfirmed ? membershipConfirmedRegions(rt) : [];
}

function isShareLocallyUnavailable(rt: Runtime, shareId: string): boolean {
  return rt.unavailable.has(shareId) || rt.continuity.isUnavailable(shareId);
}

function unavailableShareIds(rt: Runtime): Set<string> {
  return new Set([...rt.unavailable, ...rt.continuity.unavailable(), ...getUnavailableCrossRegionShareIds(),
    ...(rt.listUnavailable ? rt.received.map(share => share.shareId) : [])]);
}

let metadataPermissionFingerprint = '';
let metadataPermissionShares: ProviderShareReceived[] = [];
const accessEpochs = new Map<string, { fingerprint: string | null; epoch: number }>();
let accessSequence = 0;
/** Changes synchronously on a known permission transition, including pause → resume. */
export function providerShareAccessEpoch(shareId: string): number { return accessEpochs.get(shareId)?.epoch ?? 0; }
function invalidateShareMetadataTarget(share: ProviderShareReceived, keepDenialNotifications = false): void {
  invalidateProviderMetadataContinuity(providerShareHostPeer(share.shareId, share.hostDeviceId),
    keepDenialNotifications ? { keepDenialNotifications: true } : undefined);
}
function emitChanged(rt: Runtime): Promise<void> | void {
  if (!current(rt)) return;
  const received = allReceived(rt);
  // Leaving removes the row before the next list; seeing it again means a newer membership.
  for (const share of received) rt.leftShareIds.delete(share.shareId);
  const permissionFingerprint = JSON.stringify(received.map(share => [share.shareId, share.memberId,
    share.providerId, share.hostDeviceId, share.status]));
  if (permissionFingerprint !== metadataPermissionFingerprint) {
    metadataPermissionFingerprint = permissionFingerprint;
    const previousShares = new Map(metadataPermissionShares.map(share => [share.shareId, share]));
    const receivedById = new Map(received.map(share => [share.shareId, share]));
    const current = new Map(received.map(share => [share.shareId,
      JSON.stringify([share.memberId, share.providerId, share.hostDeviceId, share.status])]));
    const targets = new Set<string>();
    for (const id of new Set([...accessEpochs.keys(), ...current.keys()])) {
      const fingerprint = current.get(id) ?? null, previous = accessEpochs.get(id);
      // A removed share is not a permission transition for any live path. Drop
      // its epoch so a later re-add starts a new generation; the map stays
      // bounded by the authoritative received list, never by a capacity sweep
      // that would renumber unchanged shares and falsely revoke their requests.
      if (fingerprint !== null && previous?.fingerprint === fingerprint) continue;
      const before = previousShares.get(id), after = receivedById.get(id);
      if (before) targets.add(providerShareHostPeer(before.shareId, before.hostDeviceId));
      if (after) targets.add(providerShareHostPeer(after.shareId, after.hostDeviceId));
      if (fingerprint === null) accessEpochs.delete(id);
      else accessEpochs.set(id, { fingerprint, epoch: ++accessSequence });
    }
    // A permission change on one share must not retire every other target's
    // bounded directory. Invalidate exactly the share peers whose permission
    // identity changed; account teardown still clears the reader globally.
    for (const target of targets) invalidateProviderMetadataContinuity(target);
  }
  metadataPermissionShares = received;
  const fingerprint = JSON.stringify(received);
  if (fingerprint !== receivedFingerprint) { receivedFingerprint = fingerprint; receivedRevision++; }
  const unavailable = unavailableShareIds(rt);
  for (const share of received) {
    if (unavailable.has(share.shareId)) continue;
    const previous = rt.knownMembers.get(share.shareId);
    if (previous && previous !== share.memberId) {
      void captureProviderShareGuestPrefsRemoval(share.shareId)().catch(() => undefined);
    }
    rt.knownMembers.set(share.shareId, share.memberId);
  }
  const notified = JSON.stringify([fingerprint, confirmedRegions(rt), isCrossRegionReceivedComplete(), [...unavailable]]);
  const pruning = pruneProviderShareGuestPrefs(new Set(received.map(share => share.shareId)), trustCleanupConfirmedRegions(rt));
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
  // An unrelated preference write must not delay retiring this directory.
  notify();
  return pruning;
}

/**
 * 已收到的分享变了：供应商组据此把已被删除或已退出的分享移出组(provider-groups.md §3)，
 * 智能路由据此在名单实质变化时立即刷新远端来源目录。
 */
export function onProviderShareReceivedChanged(listener: (changed: boolean) => void): () => void {
  receivedListeners.add(listener);
  return () => {
    receivedListeners.delete(listener);
  };
}

/** 已收到分享的远端供应商或插件引擎目录变更(含跨区与同区推送)：先清备用目录退避，再通知本机智能路由等缓存失效。 */
export function notifyReceivedShareCatalogChanged(agentDeviceId: string): void {
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (shareId) resetStandbyCatalogBackoff({ shareId });
  for (const listener of catalogChangedListeners) {
    try {
      listener(agentDeviceId);
    } catch (error) {
      log.warn('received share catalog listener failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

export function onReceivedShareCatalogChanged(listener: (agentDeviceId: string) => void): () => void {
  catalogChangedListeners.add(listener);
  return () => {
    catalogChangedListeners.delete(listener);
  };
}

export interface ProviderSharePeerRestartEvent {
  type: 'restarting' | 'recovered' | 'terminally-closed';
  peer: string;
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

export function onProviderSharePeerRestart(listener: (event: ProviderSharePeerRestartEvent) => void): () => void {
  peerRestartListeners.add(listener);
  return () => {
    peerRestartListeners.delete(listener);
  };
}

/** The group can prune missing members only after both regions confirm membership. */
export function getConfirmedReceivedShareIds(): ReadonlySet<string> | null {
  const rt = runtime;
  if (!rt || !current(rt) || membershipConfirmedRegions(rt).length !== 2) return null;
  return new Set(allReceived(rt).map(share => share.shareId));
}

/** True when this computer explicitly left `shareId` during the current runtime. */
export function isReceivedShareExplicitlyLeft(shareId: string): boolean {
  const rt = runtime;
  return Boolean(rt && current(rt) && rt.leftShareIds.has(shareId));
}

// ─── 任务绑定 ────────────────────────────────────────────────────

/** 任务记录里表示「Agent 在某个分享者的电脑上」的值。 */
export function providerShareAgentDeviceId(shareId: string): string {
  if (!SHARE_ID.test(shareId)) throw new Error('Invalid provider share id');
  return `${SHARE_DEVICE_PREFIX}${shareId}`;
}

export function parseProviderShareAgentDeviceId(value: string | null | undefined): string | null {
  if (!value || !value.startsWith(SHARE_DEVICE_PREFIX)) return null;
  const shareId = value.slice(SHARE_DEVICE_PREFIX.length);
  return SHARE_ID.test(shareId) ? shareId : null;
}

export function findReceivedShare(
  shareId: string,
  options?: { existingLease?: true; retainUnavailable?: true },
): ProviderShareReceived | null {
  if (!runtime || !current(runtime)) return null;
  if (!options?.retainUnavailable) {
    if (runtime && isShareLocallyUnavailable(runtime, shareId)) return null;
    if (!options?.existingLease && runtime?.listUnavailable && runtime.received.some(share => share.shareId === shareId)) return null;
    if (!options?.existingLease && isCrossRegionShareListUnavailable(shareId)) return null;
  }
  return allReceived(runtime).find((share) => share.shareId === shareId) ?? null;
}

/** A saved preference is effective only while this owner's share is currently usable. */
export function skipsReceivedShareCredentialConsent(agentDeviceId: string): boolean {
  const rt = runtime;
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (!rt || !current(rt) || shareId === null) return false;
  // A retained membership can keep execution continuous, but never relax the
  // separate credential-consent fence while its source is unconfirmed.
  if (rt.retained.has(shareId)) return false;
  const share = findReceivedShare(shareId);
  return share?.status === 'active' && rt.knownMembers.get(shareId) === share.memberId
    && isProviderShareCredentialConsentSkipped(shareId);
}

/** Only existing Agent Net task execution can use a confirmed transport while the catalog is unavailable. */
export function findReceivedShareForExecution(shareId: string, options?: { existingLease: true }): ProviderShareReceived | null {
  const rt = runtime;
  if (!rt || !current(rt)) return null;
  if (rt.blockedShareIds.has(shareId)) return null;
  const share = findReceivedShare(shareId, options);
  if (share) return share;
  if (!options?.existingLease && rt.listUnavailable) return null;
  if (!isShareLocallyUnavailable(rt, shareId)) return null;
  const retained = allReceived(rt).find(row => row.shareId === shareId && row.status === 'active');
  if (!retained) return null;
  const anchor = rt.confirmedShareViews.get(shareViewKey(retained));
  return anchor && viewAnchorBudget(anchor).remainingMs > 0
    && hasAgentNetProviderGuestRoute(shareId, retained.memberId, retained.hostDeviceId) ? retained : null;
}

const shareViewKey = (share: ProviderShareReceived) => JSON.stringify([share.shareId, share.memberId, share.hostDeviceId]);

/**
 * 远程 Agent 的请求目标：同账号电脑原样返回；`share:<id>` 换成分享者电脑的本地 peer key。
 * 分享已不在(被删除或已退出)或已暂停时抛出带原因的错误，由任务提示并提供换模型。
 */
export function resolveRemoteAgentTarget(agentDeviceId: string): string {
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (!shareId) return agentDeviceId;
  const share = findReceivedShare(shareId);
  if (!share) {
    const removed = () => new Error('[REMOTE_AGENT_SHARE_REMOVED] this shared provider is no longer available');
    // Definite answers first: the user left it on this computer, or a local setting hides this older share.
    if (runtime?.leftShareIds.has(shareId)) throw removed();
    let hidden = false;
    try { hidden = providerShareHiddenByEncryptedOnly(shareId); } catch { /* unreadable settings/vault: keep the removed verdict */ }
    if (hidden) throw new Error('[REMOTE_AGENT_SHARE_LEGACY_DISABLED] encrypted-only connections block this older share');
    if (!runtime || !current(runtime) || !runtime.listConfirmed || isShareLocallyUnavailable(runtime, shareId)
      || hasUnconfirmedCrossRegionReceivedList()) {
      throw new Error(PROVIDER_SHARE_UNAVAILABLE_MESSAGE);
    }
    throw removed();
  }
  if (share.status !== 'active') throw new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share');
  return providerShareHostPeer(share.shareId, share.hostDeviceId);
}

/**
 * 同上，但刚启动、已收到的分享还没拉到时先等第一次拉取，不把「还没加载」当成「已删除」。
 * 未登录或设备互联未就绪时按连不上处理。
 */
export async function resolveRemoteAgentTargetWhenReady(
  agentDeviceId: string,
  options?: { retryDirectory: true },
): Promise<string> {
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (!shareId) return agentDeviceId;
  const rt = runtime;
  if (!rt || !current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing is not ready');
  const localUnavailable = () => isShareLocallyUnavailable(rt, shareId)
    || (rt.listUnavailable && rt.received.some(share => share.shareId === shareId));
  if (options?.retryDirectory) {
    if (rt.leftShareIds.has(shareId) || (!localUnavailable() && !isCrossRegionShareListUnavailable(shareId))) {
      return resolveRemoteAgentTarget(agentDeviceId);
    }
    if (localUnavailable()) {
      // This directory is shared by all local shares. Join a poll/manual read
      // already in flight and limit retries across targets and windows.
      if (rt.refreshing) {
        await rt.refreshing;
      } else if (performance.now() >= rt.nextCatalogRetryAt) {
        rt.nextCatalogRetryAt = performance.now() + CATALOG_RETRY_INTERVAL_MS;
        await refreshReceivedShares('catalog-retry');
      }
    } else if (isCrossRegionShareListUnavailable(shareId)) {
      await retryCrossRegionReceivedForShare(shareId);
    }
    if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
    if (!localUnavailable() && !isCrossRegionShareListUnavailable(shareId)) {
      return resolveRemoteAgentTarget(agentDeviceId);
    }
  }
  if (localUnavailable() || isCrossRegionShareListUnavailable(shareId)) {
    throw new Error('[DEVICE_LINK_NOT_CONNECTED] shared provider service is unavailable');
  }
  // An already loaded share remains usable even while the other region is unavailable.
  if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
  if (rt.fetchedAt === 0) await refreshReceivedShares('resolve');
  if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
  if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
  await Promise.all(rt.groupRecoveries);
  if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
  if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
  const crossReady = await waitForCrossRegionReceived();
  if (!current(rt)) throw new Error('[DEVICE_LINK_NOT_CONNECTED] provider sharing account changed');
  if (findReceivedShare(shareId)) return resolveRemoteAgentTarget(agentDeviceId);
  if (rt.fetchedAt === 0 || !crossReady) throw new Error('[DEVICE_LINK_NOT_CONNECTED] shared providers are not loaded yet');
  return resolveRemoteAgentTarget(agentDeviceId);
}

/** Capture before reading a same-account group, so a late reply cannot activate another account. */
export function captureProviderShareGroupRecovery(): (agentDeviceIds: readonly string[]) => Promise<void> {
  const rt = runtime;
  // Failed reads suspend selection, but already discovered rows need no new lookup.
  const needsDiscovery = (id: string) => rt !== null && (isShareLocallyUnavailable(rt, id) || !allReceived(rt).some(share => share.shareId === id));
  return (agentDeviceIds) => {
    if (!rt || !current(rt)) return Promise.resolve();
    const missing = agentDeviceIds.map(parseProviderShareAgentDeviceId)
      .filter((id): id is string => !!id && needsDiscovery(id));
    if (missing.length === 0) return Promise.resolve();
    const recovery = (async () => {
      // Check the local service first: a recently accepted same-region share needs no peer lookup.
      // Bound this check too, so repeated group views cannot bypass either region's retry policy.
      if (Date.now() >= rt.nextGroupLocalRefreshAt) {
        rt.nextGroupLocalRefreshAt = Date.now() + GROUP_LOCAL_REFRESH_INTERVAL_MS;
        await refreshReceivedShares('remote-group');
      } else {
        await rt.refreshing;
      }
      if (!current(rt)) return;
      await restoreCrossRegionReceivedForRemoteGroup(missing.filter(needsDiscovery));
    })();
    rt.groupRecoveries.add(recovery);
    return recovery.finally(() => { rt.groupRecoveries.delete(recovery); });
  };
}

// ─── 已收到的分享 ────────────────────────────────────────────────

function schedule(rt: Runtime): void {
  if (rt.timer) clearTimeout(rt.timer);
  rt.timer = null;
  // 暂时不可用(账号边界切换中等)时照常排下一次，拉取本身会核对作用域；只有停掉运行时才断链。
  if (runtime !== rt || rt.stopped) return;
  // 还没有分享时放慢：同账号的另一台电脑申请成功后，这台也会在几分钟内出现。
  const delay = rt.retryAfterMs ?? (rt.received.length > 0 ? RECEIVED_POLL_MS : RECEIVED_IDLE_POLL_MS);
  rt.timer = setTimeout(() => { void refreshReceivedShares('poll'); }, delay);
  (rt.timer as { unref?: () => void }).unref?.();
}

export function startProviderShareGuest(events: ProviderShareGuestEvents, options: { userDataDir?: string } = {}): void {
  stopProviderShareGuest();
  const scope = providerShareOwnerKey();
  const rt: Runtime = {
    ownerLifetime: getDataOwnerLifetime(),
    continuity: new ProviderShareListContinuity(() => { if (current(rt)) void emitChanged(rt); }),
    retained: new Set(),
    blockedShareIds: new Set(),
    shareAuthorities: new Map(),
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
    departureScope: JSON.stringify([getActiveAuthRealm(), scope]),
    timer: null,
    refreshing: null,
    pending: new Map(),
    groupRecoveries: new Set(),
    nextGroupLocalRefreshAt: 0,
    nextCatalogRetryAt: 0,
    stopped: false,
  };
  runtime = rt;
  rt.stopAuthority = onProviderShareAuthorityObservation(event => {
    if (event.received && current(rt) && event.isCurrent()) {
      const unavailable = new Set([...event.shareIds, ...(event.unavailableAll ? rt.received.map(share => share.shareId) : []), ...[...rt.shareAuthorities]
        .filter(([, source]) => event.unavailableSources?.has(source)).map(([id]) => id)]);
      let availabilityChanged = false;
      let renewed: string[] = [];
      if (event.receivedList) {
        const snapshot = event.receivedList, next = new Map(snapshot.shares.map(share => [share.shareId, share]));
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
        rt.listConfirmed = false;
        rt.unavailable = new Set([...rt.unavailable, ...unavailable]);
        for (const id of unavailable) rt.blockedShareIds.add(id);
        availabilityChanged = changed || availabilityChanged;
      }
      if (event.receivedList?.confirmedAt) {
        // Install reductions before confirm(), whose expiry callback may publish
        // synchronously. Recovery must never briefly publish a paused neighbour.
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
  if (options.userDataDir) startProviderShareCrossRegion({ changed: () => emitChanged(rt),
    catalogChanged: device => { if (current(rt)) rt.events.catalogChanged?.(device); },
    peerRestart: event => { if (current(rt)) notifyProviderSharePeerRestart(event); },
  }, { userDataDir: options.userDataDir });
}

export function stopProviderShareGuest(): void {
  receivedRevision++; receivedFingerprint = ''; notifiedFingerprint = '';
  stopProviderShareCrossRegion();
  const rt = runtime;
  if (!rt) return;
  rt.stopped = true;
  if (rt.timer) clearTimeout(rt.timer);
  rt.continuity.stop();
  rt.stopAuthority?.();
  for (const pending of rt.pending.values()) if (pending.timer) clearTimeout(pending.timer);
  runtime = null;
}

export function refreshReceivedShares(reason: string): Promise<void> {
  const rt = runtime;
  if (!rt) return Promise.resolve();
  if (rt.refreshing) return rt.refreshing;
  const run = (async () => {
    try {
      // Leaving replaces received immediately. A read from before that decision
      // cannot restore it; drain one coalesced follow-up in the same in-flight job.
      while (current(rt)) {
        let before = rt.received;
        const requestedAt = Date.now();
        const requestedMono = performance.now();
        const requestedRegion = getActiveAuthRealm();
        const requestedGeneration = activeOwnerScopeKey();
        try {
          const received = await providerShareApi.listReceived();
          // A late success belongs to the previous account/region and cannot install
          // a fresh display window. The readiness timestamp keeps its old meaning.
          if (!current(rt) || getActiveAuthRealm() !== requestedRegion) return;
          if (activeOwnerScopeKey() !== requestedGeneration) continue;
          if (rt.received !== before || received.authorityCurrent?.() === false) continue;
          rt.authorityIncomplete = received.authorityIncomplete === true;
          rt.continuity.update(received, requestedAt, requestedMono);
          rt.retryAfterMs = received.retryAfterMs;
          const receivedIds = received.map(share => share.shareId);
          const unavailable = new Set(received.unavailableShareIds);
          for (const share of received) {
            const source = received.authoritySource?.(share.shareId), previous = rt.shareAuthorities.get(share.shareId);
            if (source && previous && source !== previous) {
              rt.authorityIncomplete = true;
              unavailable.add(share.shareId); rt.blockedShareIds.add(share.shareId);
            }
            else if (source) rt.shareAuthorities.set(share.shareId, source);
          }
          if (rt.authorityIncomplete) {
            // A failed source can omit its rows from a partial response. Do not
            // let renderer retention make those rows selectable again.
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
          rt.listConfirmed = !rt.authorityIncomplete;
          rt.listUnavailable = false;
          rt.fetchedAt = Date.now();
          const requestAnchor = makeViewAnchor(requestedRegion, requestedAt, requestedMono);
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
          if (activeOwnerScopeKey() !== requestedGeneration) continue;
          if (current(rt) && rt.received !== before) continue;
          if (current(rt)) {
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
              // Retire the directory immediately without interpreting the
              // authentication refusal as a successful empty membership list.
              rt.received = [];
              rt.listUnavailable = false;
              rt.unavailable = new Set();
              rt.authorityIncomplete = false;
              rt.confirmedShareViews = new Map();
              if (rt.fetchedAt === 0) rt.fetchedAt = Date.now();
              void emitChanged(rt);
            } else {
              // Keep the last list for existing verified transports, but do
              // not expose it as a selectable source or effective trust.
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
      schedule(rt);
    }
  })();
  rt.refreshing = run;
  return run;
}

/**
 * 分享者电脑拒绝了受邀者(分享被暂停、对方关了远程控制或这个供应商的「允许被远程调用」)：给受邀者
 * 分享专属的原因，不出现要求去「那台电脑」上操作的同账号文案。
 */
export const PROVIDER_SHARE_UNAVAILABLE_MESSAGE = '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now';

/** 这次失败是不是分享者电脑拒绝了受邀者(而不是网络、超时等可重试故障)。 */
export function isProviderShareRefusal(code: string, message: string): boolean {
  // REMOTE_DISABLED：relay 在分享者关了「允许远程控制」时直接拒绝(契约 §2)。
  return code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED'
    || (code === 'IPC_ERROR' && message.startsWith('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED]'));
}

/**
 * 分享者那台电脑拒绝了请求(分享被暂停或删除时会这样)：尽快重新拉一次，让任务给出准确原因。
 * 连不上时远程 Agent 会反复重试，这里限频。
 */
let lastAccessFailureRefreshAt = 0;

export function noteProviderShareAccessFailure(refusedShareId?: string): void {
  if (refusedShareId) {
    const previous = accessEpochs.get(refusedShareId);
    accessEpochs.set(refusedShareId, { fingerprint: previous?.fingerprint ?? null, epoch: ++accessSequence });
    const share = findReceivedShare(refusedShareId);
    // The refusal may already have published a denial. Preserve that episode so
    // a following catalog read cannot notify again and restart renderer refresh.
    if (share) invalidateShareMetadataTarget(share, true);
    for (const listener of receivedListeners) {
      try { listener(true); } catch (error) { log.warn('received share denial listener failed', { error: String(error) }); }
    }
  }
  const now = Date.now();
  if (!runtime || now - lastAccessFailureRefreshAt < ACCESS_FAILURE_REFRESH_MS) return;
  lastAccessFailureRefreshAt = now;
  void refreshReceivedShares('access-failure');
}

export function getReceivedShares(options?: { retainUnavailable: true }): readonly ProviderShareReceived[] {
  const rt = runtime;
  if (!rt || !current(rt)) return [];
  const received = allReceived(rt);
  if (options?.retainUnavailable) return received;
  const unavailable = unavailableShareIds(rt);
  return received.filter(share => !unavailable.has(share.shareId));
}

/** 首次本区及已标记跨区收到分享的拉取已完成；空列表只有在此状态下才代表真实的空结果。 */
export function isReceivedSharesReady(): boolean {
  const rt = runtime;
  return !!rt && current(rt) && rt.fetchedAt > 0 && isCrossRegionReceivedReady();
}

function localRegionBudget(rt: Runtime, unavailable: ReadonlySet<string>): Partial<Record<Region, ProviderShareRegionBudget>> {
  if (rt.fetchedAt <= 0) return {};
  const activeRegion = getActiveAuthRealm();
  const usable = rt.received.filter(share => !unavailable.has(share.shareId));
  if (usable.length > 0) {
    const anchors: ViewAnchor[] = [];
    for (const share of usable) {
      const anchor = rt.confirmedShareViews.get(shareViewKey(share));
      if (!anchor || anchor.region !== activeRegion) return {};
      anchors.push(anchor);
    }
    const oldest = anchors.reduce((a, b) => (a.order <= b.order ? a : b));
    const budget = viewAnchorBudget(oldest);
    const remainingMs = Math.min(...anchors.map(anchor => viewAnchorBudget(anchor).remainingMs));
    return { [activeRegion]: { ...budget, remainingMs } };
  }
  if (rt.viewAnchor && rt.viewAnchor.region === activeRegion) {
    return { [activeRegion]: viewAnchorBudget(rt.viewAnchor) };
  }
  return {};
}

/**
 * The directory confirmation bucket that owns `share`: shares polled by the
 * local received-list runtime (including peer-region Agent-Net shares) belong
 * to the active realm's bucket, while legacy cross-region shares belong to
 * their owner region.
 */
export function providerShareDirectoryRegion(share: ProviderShareReceived): Region {
  const rt = runtime;
  if (rt && current(rt) && rt.received.some(item => item.shareId === share.shareId)) {
    return getActiveAuthRealm();
  }
  return share.owner.region;
}

export function getReceivedSharesSnapshot(recovery?: ProviderShareFavoriteRecovery): ProviderShareReceivedSnapshot {
  const rt = runtime;
  const valid = !!rt && current(rt);
  const ownerStamp = getActiveDataOwnerPushStamp();
  let departure = valid ? pendingDepartures.get(rt.departureScope) : undefined;
  if (valid && recovery && recovery.ownerStamp.dataOwnerId === ownerStamp.dataOwnerId &&
      recovery.ownerStamp.ownerGeneration === ownerStamp.ownerGeneration) {
    if (departure && recovery.cleanedLeftMemberRevision === departure.revision) {
      pendingDepartures.delete(rt.departureScope);
      departure = undefined;
    }
    // 不等待对方区域网络，已加载区域的收藏仍立即可用。
    ensureCrossRegionReceivedForFavorites(recovery.regions);
  }
  const loadedRegions = valid ? confirmedRegions(rt) : [];
  const unavailableSet = valid ? unavailableShareIds(rt) : new Set<string>();
  const localBudget = valid ? localRegionBudget(rt, unavailableSet) : {};
  const regionBudget = valid ? { ...localBudget, ...getConfirmedCrossRegionRegionBudgets() } : {};
  const shareBudgetRegions: Record<string, Region> = {};
  if (valid) {
    const activeRegion = getActiveAuthRealm();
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
}

// ─── 加入 ────────────────────────────────────────────────────────

/** 粘贴的链接或 scheme intent → 口令与它所属的区域。只认两个官方区域。 */
export async function resolveProviderShareLink(input: string | ProviderShareInvitationIntent): Promise<ResolvedLink> {
  const v2 = typeof input === 'string' ? resolveAgentNetProviderShareLink(input) : null;
  if (v2) return { intent: { invitation: v2.invitation, server: '' }, region: null, v2 };
  const intent = typeof input === 'string'
    ? parseProviderShareInvitationIntent(input) ?? parseProviderShareLink(input)
    : input;
  if (!intent) throwIpcError('INVALID_PARAMS', 'Invalid provider share link');
  const region = await crossRegionOfIntent(intent, getClientEndpoint('deviceLinkApiBaseUrl'));
  return { intent, region };
}

export async function previewProviderShare(link: string | ProviderShareInvitationIntent): Promise<ProviderShareLinkPreview> {
  const rt = requireRuntime();
  const { intent, region, v2 } = await resolveProviderShareLink(link);
  if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  return v2 ? v2.api.preview(v2.invitation) : region ? crossRegionPreview(region, intent.invitation) : providerShareApi.preview(intent.invitation);
}

function pollRequest(rt: Runtime, requestId: string): void {
  const pending = rt.pending.get(requestId);
  if (!pending || runtime !== rt || rt.stopped) return;
  pending.timer = setTimeout(() => {
    void (async () => {
      const entry = rt.pending.get(requestId);
      if (!entry || runtime !== rt || rt.stopped) return;
      // 账号边界切换中：稍后再查，不丢掉这条申请。
      if (!current(rt)) {
        pollRequest(rt, requestId);
        return;
      }
      try {
        const state = entry.cross
          ? await crossRegionGetRequest(entry.cross.region, requestId, entry.cross.requestToken)
          : await providerShareApi.getRequest(requestId);
        if (!current(rt)) return;
        entry.state = state;
        if (state.status === 'pending') {
          pollRequest(rt, requestId);
          return;
        }
        rt.pending.delete(requestId);
        if (state.status === 'approved') {
          if (entry.cross) await refreshProviderShareCrossRegion(entry.cross.region);
          else await refreshReceivedShares('approved');
        }
        rt.events.settled(state, entry.preview);
      } catch (error) {
        log.warn('provider share request status failed', { error: error instanceof Error ? error.message : String(error) });
        pollRequest(rt, requestId);
      }
    })();
  }, REQUEST_POLL_MS);
  (pending.timer as { unref?: () => void }).unref?.();
}

/** 发送申请：名片只含昵称与头像，用自己的登录凭证换取，并绑定这条链接。 */
export async function sendProviderShareRequest(link: string | ProviderShareInvitationIntent): Promise<ProviderShareRequestState> {
  const rt = requireRuntime();
  const { intent, region, v2 } = await resolveProviderShareLink(link);
  if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  const { invitation } = intent;
  let state: ProviderShareRequestState;
  let cross: PendingRequest['cross'] = null;
  let preview: ProviderShareLinkPreview | null;
  if (region) {
    preview = await crossRegionPreview(region, invitation).catch(() => null);
    if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    const sent = await crossRegionSendRequest(region, invitation);
    state = sent.state;
    cross = { region, requestToken: sent.requestToken };
  } else {
    const api = v2?.api ?? providerShareApi;
    preview = await api.preview(invitation).catch(() => null);
    if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    const card = v2?.identityCard ?? await fetchIdentityCard('share-request', sha256Hex(invitation));
    if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    state = await api.sendRequest(invitation, card);
  }
  if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  if (state.status === 'pending') {
    rt.pending.set(state.requestId, { state, preview, timer: null, cross });
    pollRequest(rt, state.requestId);
  }
  return state;
}

export async function getProviderShareRequest(requestId: string): Promise<ProviderShareRequestState> {
  const rt = requireRuntime();
  const local = rt.pending.get(requestId);
  if (local?.cross) {
    local.state = await crossRegionGetRequest(local.cross.region, requestId, local.cross.requestToken);
    return local.state;
  }
  const state = await providerShareApi.getRequest(requestId);
  if (local) local.state = state;
  return state;
}

export async function withdrawProviderShareRequest(requestId: string): Promise<void> {
  const rt = requireRuntime();
  const pending = rt.pending.get(requestId);
  if (pending?.cross) await crossRegionWithdraw(pending.cross.region, requestId, pending.cross.requestToken);
  else await providerShareApi.withdraw(requestId);
  if (pending?.timer) clearTimeout(pending.timer);
  rt.pending.delete(requestId);
}

export async function leaveProviderShare(memberId: string): Promise<void> {
  const rt = requireRuntime();
  const shareId = [...rt.knownMembers].find(([, member]) => member === memberId)?.[0] ?? null;
  const forgetPrefs = shareId ? captureProviderShareGuestPrefsRemoval(shareId) : null;
  let forgetting: Promise<void> | undefined;
  let left = false;
  const noteLeft = () => {
    if (left) return;
    left = true;
    if (shareId) rt.leftShareIds.add(shareId);
    const ids = pendingDepartures.get(rt.departureScope)?.ids ?? new Set<string>();
    ids.add(memberId);
    pendingDepartures.set(rt.departureScope, { ids, revision: ++leftMemberSequence });
    forgetting ??= forgetPrefs?.();
    // The cross-region leave still awaits its list refresh. Observe a write
    // rejection now and propagate it through the original promise below.
    void forgetting?.catch(() => undefined);
  };
  const crossRegion = await crossRegionLeave(memberId, noteLeft);
  let refreshed: Promise<void> | undefined;
  let changed: Promise<void> | void = undefined;
  if (!crossRegion) {
    if (!current(rt)) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    await providerShareApi.leave(memberId);
    noteLeft();
    if (current(rt)) {
      // The successful leave is already authoritative, even if its list refresh
      // fails. Replacing the array also fences any older in-flight list/denial.
      rt.received = rt.received.filter((share) => share.memberId !== memberId);
      changed = emitChanged(rt);
      // Join/start the post-leave read now, before preference I/O can outlive it.
      refreshed = refreshReceivedShares('left');
    }
  } else noteLeft();
  // 退出后这个分享的本机偏好(「信任 {分享者}」)一起忘掉。
  await Promise.all([forgetting ?? forgetPrefs?.(), changed, refreshed]);
}
