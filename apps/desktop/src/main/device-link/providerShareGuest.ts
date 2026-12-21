import {
  parseProviderShareInvitationIntent,
  parseProviderShareLink,
  type ProviderShareInvitationIntent,
  type ProviderShareLinkPreview,
  type ProviderShareRequestState,
} from '@cindy/device-link';

import { isIpcError } from '../../shared/ipc-errors.js';
import { activeOwnerScopeKey, getDataOwnerLifetime, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getActiveAuthRealm, getAuthState } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import { onProviderShareAuthorityObservation } from './providerShareListContinuity.js';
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
import { forgetProviderShareGuestPrefs, isProviderShareCredentialConsentSkipped, retryProviderShareGuestPrefsRemovals } from './providerShareGuestPrefs.js';
import { setProviderShareCredentialConsentFromIpc } from './providerShareGuestPrefsIpc.js';
import { invalidateProviderMetadataContinuity } from './providerMetadataContinuity.js';
import { resetStandbyCatalogBackoff } from './providerShareAvailabilityBackoff.js';
import { hasAgentNetProviderGuestRoute } from './agentNetSharing.js';
import {
  createProviderShareGuestCore,
  parseProviderShareAgentDeviceId,
  type ProviderShareGuestPendingRequest,
} from './providerShareGuestCore.js';

export {
  PROVIDER_SHARE_UNAVAILABLE_MESSAGE,
  isProviderShareRefusal,
  parseProviderShareAgentDeviceId,
  providerShareAgentDeviceId,
  type ProviderShareGuestEvents,
  type ProviderSharePeerRestartEvent,
} from './providerShareGuestCore.js';

const log = createLogger('provider-share:guest');

const REQUEST_POLL_MS = 4_000;

type Region = 'cn' | 'global';
type GuestSession = ReturnType<typeof guest.requireSession>;

interface ResolvedLink {
  intent: ProviderShareInvitationIntent;
  region: Region | null;
  v2?: ReturnType<typeof resolveAgentNetProviderShareLink>;
}

const guest = createProviderShareGuestCore({
  isAuthenticated: () => getAuthState().isAuthenticated,
  authRealm: () => getActiveAuthRealm(),
  isBoundaryPending: () => isAppSessionBoundaryPending(),
  ownerScopeKey: () => activeOwnerScopeKey(),
  ownerLifetime: () => getDataOwnerLifetime(),
  ownerPushStamp: () => getActiveDataOwnerPushStamp(),
  shareOwnerKey: () => providerShareOwnerKey(),
  hiddenByEncryptedOnly: shareId => providerShareHiddenByEncryptedOnly(shareId),
  listReceived: () => providerShareApi.listReceived(),
  onAuthorityObservation: listener => onProviderShareAuthorityObservation(listener),
  crossRegion: {
    received: () => getCrossRegionReceived(),
    isShareListUnavailable: shareId => isCrossRegionShareListUnavailable(shareId),
    hasUnconfirmedReceivedList: () => hasUnconfirmedCrossRegionReceivedList(),
    membershipConfirmedRegions: () => getMembershipConfirmedCrossRegionReceivedRegions(),
    unavailableShareIds: () => getUnavailableCrossRegionShareIds(),
    confirmedRegionBudgets: () => getConfirmedCrossRegionRegionBudgets(),
    confirmedRegions: () => getConfirmedCrossRegionReceivedRegions(),
    isReceivedComplete: () => isCrossRegionReceivedComplete(),
    isReceivedReady: () => isCrossRegionReceivedReady(),
    ensureReceivedForFavorites: regions => ensureCrossRegionReceivedForFavorites(regions),
    retryReceivedForShare: shareId => retryCrossRegionReceivedForShare(shareId),
    restoreReceivedForRemoteGroup: shareIds => restoreCrossRegionReceivedForRemoteGroup(shareIds),
    waitForReceived: () => waitForCrossRegionReceived(),
    start: (events, options) => startProviderShareCrossRegion(events, options),
    stop: () => stopProviderShareCrossRegion(),
  },
  prefs: {
    isCredentialConsentSkipped: (shareId, mode) => isProviderShareCredentialConsentSkipped(shareId, mode ?? 'quiet'),
    retryRemovals: retryProviderShareGuestPrefsRemovals,
  },
  invalidateMetadata: (...args) => invalidateProviderMetadataContinuity(...args),
  resetStandbyBackoff: options => resetStandbyCatalogBackoff(options),
  hasGuestRoute: (shareId, memberId, hostDeviceId) => hasAgentNetProviderGuestRoute(shareId, memberId, hostDeviceId),
});

export const {
  providerShareReceivedChangeSequence,
  providerShareReceivedRevision,
  providerShareAccessEpoch,
  onProviderShareReceivedChanged,
  notifyReceivedShareCatalogChanged,
  onReceivedShareCatalogChanged,
  onProviderSharePeerRestart,
  getConfirmedReceivedShareIds,
  assertReceivedShareNotRemoved,
  isReceivedShareExplicitlyLeft,
  findReceivedShare,
  receivedShareCredentialTrustInfo,
  skipsReceivedShareCredentialConsent,
  findReceivedShareForExecution,
  resolveRemoteAgentTarget,
  resolveRemoteAgentTargetWhenReady,
  captureProviderShareGroupRecovery,
  startProviderShareGuest,
  stopProviderShareGuest,
  refreshReceivedShares,
  refreshReceivedSharesAfterCurrent,
  wakeReceivedShareRefresh,
  noteProviderShareAccessFailure,
  getReceivedShares,
  isReceivedSharesReady,
  providerShareDirectoryRegion,
  getReceivedSharesSnapshot,
} = guest;

export async function trustReceivedShareCredentialConsent(agentDeviceId: string): Promise<void> {
  const rt = guest.requireSession();
  const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
  if (shareId === null) throwIpcError('NOT_FOUND', 'This shared provider is no longer available');
  const share = receivedShareCredentialTrustInfo(agentDeviceId) ? findReceivedShare(shareId) : null;
  if (!share || !rt.current()) throwIpcError('NOT_FOUND', 'This shared provider is no longer available');
  await setProviderShareCredentialConsentFromIpc(shareId, providerShareDirectoryRegion(share), true);
  if (!rt.current() || !skipsReceivedShareCredentialConsent(agentDeviceId)) {
    throwIpcError('INTERNAL', 'Failed to save provider share credential consent');
  }
}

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

async function handleMembershipError(rt: GuestSession, error: unknown): Promise<never> {
  if (isIpcError(error) && error.code === 'PROVIDER_SHARE_ALREADY_MEMBER') {
    if (rt.current()) await rt.refreshMembership();
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  }
  throw error;
}

export async function previewProviderShare(link: string | ProviderShareInvitationIntent): Promise<ProviderShareLinkPreview> {
  const rt = guest.requireSession();
  const { intent, region, v2 } = await resolveProviderShareLink(link);
  if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  if (region) return crossRegionPreview(region, intent.invitation);
  return (v2?.api ?? providerShareApi).preview(intent.invitation).catch(error => handleMembershipError(rt, error));
}

type RemoteShareStatus = {
  controllers: Set<string>;
  status: ProviderShareRequestState['status'];
  retireAt: number;
};
const remoteShareStatuses = new WeakMap<GuestSession['pending'], Map<string, RemoteShareStatus>>();
const REMOTE_SHARE_STATUS_LIMIT = 64;
const REMOTE_SHARE_STATUS_GRACE_MS = 60_000;

export async function receiveRemoteProviderShare(
  raw: { operation?: unknown; link?: unknown; requestId?: unknown },
  controller = '',
) {
  const { operation, link, requestId } = raw;
  if (operation === 'status') {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) {
      throwIpcError('INVALID_PARAMS', 'Invalid share request');
    }
    const rt = guest.requireSession();
    const entry = remoteShareStatuses.get(rt.pending)?.get(requestId);
    return { status: rt.current() && entry?.controllers.has(controller) && entry.retireAt > Date.now()
      ? entry.status : 'unknown' };
  }
  if ((operation !== 'preview' && operation !== 'accept') || typeof link !== 'string' || !link.trim() || link.length > 8192) {
    throwIpcError('INVALID_PARAMS', 'Invalid share invitation');
  }
  const rt = guest.requireSession();
  try {
    if (operation === 'preview') {
      const preview = await previewProviderShare(link);
      if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
      if (preview.state !== 'unused') return { status: 'invalid' };
      return { status: 'preview', owner: preview.owner.displayName, provider: preview.providerLabel };
    }
    const result = await sendProviderShareRequest(link);
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    if (result.status !== 'pending') return { status: result.status };
    const requests = remoteShareStatuses.get(rt.pending) ?? new Map<string, RemoteShareStatus>();
    for (const [id, entry] of requests) {
      if (entry.retireAt <= Date.now()) requests.delete(id);
    }
    const previous = requests.get(result.requestId);
    if (!previous && requests.size >= REMOTE_SHARE_STATUS_LIMIT) {
      const oldest = requests.keys().next().value;
      if (oldest !== undefined) requests.delete(oldest);
    }
    const expiresAt = Date.parse(result.expiresAt);
    requests.set(result.requestId, {
      controllers: (previous?.controllers ?? new Set()).add(controller),
      status: previous?.status ?? 'pending',
      retireAt: expiresAt + REMOTE_SHARE_STATUS_GRACE_MS,
    });
    remoteShareStatuses.set(rt.pending, requests);
    return { status: 'pending', pairingCode: result.pairingCode, requestId: result.requestId, expiresAt: result.expiresAt };
  } catch (error) {
    if (rt.current() && isIpcError(error)) {
      switch (error.code) {
        case 'PROVIDER_SHARE_ALREADY_MEMBER': return { status: 'member' };
        case 'PROVIDER_SHARE_SELF': return { status: 'self' };
        case 'PROVIDER_SHARE_LINK_EXPIRED':
        case 'PROVIDER_SHARE_LINK_USED':
        case 'INVALID_PARAMS': return { status: 'invalid' };
      }
    }
    if (rt.current() && !(error instanceof Error && error.name === 'AbortError')) {
      log.warn('remote provider share failed', { operation, code: isIpcError(error) ? error.code : 'INTERNAL' });
    }
    throwIpcError('SHARE_UNAVAILABLE', 'Could not receive provider share');
  }
}

function pollRequest(rt: GuestSession, requestId: string): void {
  const pending = rt.pending.get(requestId);
  if (!pending || !rt.active()) return;
  pending.timer = setTimeout(() => {
    void (async () => {
      const entry = rt.pending.get(requestId);
      if (!entry || !rt.active()) return;
      if (!rt.current()) {
        pollRequest(rt, requestId);
        return;
      }
      try {
        const state = entry.cross
          ? await crossRegionGetRequest(entry.cross.region, requestId, entry.cross.requestToken)
          : await providerShareApi.getRequest(requestId);
        if (!rt.current()) return;
        entry.state = state;
        if (state.status === 'pending') {
          pollRequest(rt, requestId);
          return;
        }
        rt.pending.delete(requestId);
        try {
          if (state.status === 'approved') {
            if (entry.cross) await refreshProviderShareCrossRegion(entry.cross.region);
            else await refreshReceivedShares('approved');
          }
        } finally {
          const remote = remoteShareStatuses.get(rt.pending)?.get(requestId);
          if (remote && rt.current()) remote.status = state.status;
        }
        rt.settled(state, entry.preview);
      } catch (error) {
        log.warn('provider share request status failed', { error: error instanceof Error ? error.message : String(error) });
        pollRequest(rt, requestId);
      }
    })();
  }, REQUEST_POLL_MS);
  (pending.timer as { unref?: () => void }).unref?.();
}

export async function sendProviderShareRequest(link: string | ProviderShareInvitationIntent): Promise<ProviderShareRequestState> {
  const rt = guest.requireSession();
  const { intent, region, v2 } = await resolveProviderShareLink(link);
  if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  const { invitation } = intent;
  let state: ProviderShareRequestState;
  let cross: ProviderShareGuestPendingRequest['cross'] = null;
  let preview: ProviderShareLinkPreview | null;
  if (region) {
    preview = await crossRegionPreview(region, invitation).catch(() => null);
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    const sent = await crossRegionSendRequest(region, invitation);
    state = sent.state;
    cross = { region, requestToken: sent.requestToken };
  } else {
    const api = v2?.api ?? providerShareApi;
    preview = await api.preview(invitation).catch(() => null);
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    const card = v2?.identityCard ?? await fetchIdentityCard('share-request', sha256Hex(invitation));
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    state = await api.sendRequest(invitation, card).catch(error => handleMembershipError(rt, error));
  }
  if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  if (state.status === 'pending') {
    const previous = rt.pending.get(state.requestId);
    if (previous) {
      previous.state = state;
      previous.cross = cross;
      previous.preview ??= preview;
    } else {
      rt.pending.set(state.requestId, { state, preview, timer: null, cross });
      pollRequest(rt, state.requestId);
    }
  } else if (state.status === 'approved') {
    if (region) await refreshProviderShareCrossRegion(region).catch(() => undefined);
    else await refreshReceivedShares('approved').catch(() => undefined);
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  }
  return state;
}

export async function getProviderShareRequest(requestId: string): Promise<ProviderShareRequestState> {
  const rt = guest.requireSession();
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
  const rt = guest.requireSession();
  const pending = rt.pending.get(requestId);
  if (pending?.cross) await crossRegionWithdraw(pending.cross.region, requestId, pending.cross.requestToken);
  else await providerShareApi.withdraw(requestId);
  if (pending?.timer) clearTimeout(pending.timer);
  rt.pending.delete(requestId);
  const remote = remoteShareStatuses.get(rt.pending)?.get(requestId);
  if (remote && rt.current()) remote.status = 'withdrawn';
}

export async function leaveProviderShare(memberId: string): Promise<void> {
  const rt = guest.requireSession();
  let shareId = rt.shareOfMember(memberId);
  if (!shareId) {
    await refreshReceivedSharesAfterCurrent('leave-lookup');
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    shareId = rt.shareOfMember(memberId);
  }
  if (!shareId) {
    const crossReady = await waitForCrossRegionReceived();
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    shareId = rt.shareOfMember(memberId);
    if (!shareId && !crossReady) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
    if (!shareId) throwIpcError('NOT_FOUND', 'Could not verify which provider share to leave');
  }
  const departedShareId = shareId;
  try {
    await forgetProviderShareGuestPrefs(departedShareId);
  } catch {
    throwIpcError('INTERNAL', 'Failed to save provider share credential consent');
  }
  if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
  let left = false;
  const noteLeft = () => {
    if (left) return;
    left = true;
    rt.noteLeft(departedShareId, memberId);
  };
  const crossRegion = await crossRegionLeave(memberId, noteLeft);
  let refreshed: Promise<void> | undefined;
  let changed: Promise<void> | void = undefined;
  if (!crossRegion) {
    if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
    await providerShareApi.leave(memberId);
    noteLeft();
    if (rt.current()) {
      changed = rt.dropMember(memberId);
      refreshed = refreshReceivedShares('left');
    }
  } else noteLeft();
  await Promise.all([changed, refreshed]);
}
