import { shareAvailabilityRequest as requestAvailability, disableShareAvailability } from './providerShareAvailabilityTransport.js';
export { disableShareAvailability } from './providerShareAvailabilityTransport.js';
import {
  classifyStandbySyncFailure,
  clearStandbyDisabledConvergence,
  clearStandbyPublishedPolicy,
  expectedErrorsForStandbyProbe,
  getStandbyPublishedPolicy,
  isStandbyDisabledConverged,
  markStandbyDisabledConverged,
  setStandbyPublishedPolicy,
  standbyCatalogBackoff,
  standbyCatalogBackoffGeneration,
  standbyPrepareBackoff,
  standbyPublishBackoff,
  type StandbySyncFailureKind,
} from './providerShareAvailabilityBackoff.js';
import { isCrossRegionShare, crossRegionAvailabilityRequest } from './providerShareCrossRegion.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { getProviderGroupDirectory } from '../provider-group/runtime.js';
import { findReceivedShare, providerShareAccessEpoch } from './providerShareGuest.js';
import { pendingCleanupStandbyGuests, reconcileStandbyGuest, standbyGuestFenceState } from './providerShareAvailabilityGuests.js';
import { withAvailabilityPolicyLock, rememberAvailabilityShare } from './providerShareAvailabilityPolicy.js';
import { consistentShareAvailabilityModels, type ShareAvailabilityModel as Model } from './providerShareAvailabilityModels.js';
/** Offline-owner admission. This contains public identities and grants, never provider credentials. */
import { parseProviderSharePeer, ProviderShareScopeChangedError, type ProviderShareOwned } from '@cindy/device-link';
import { remoteInvocationModels, supportsSubscriptionFastPolicy, type AgentKind, type CatalogModel, type ProviderView } from '@cindy/model-providers';
import { getDeviceId } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { ServerApiError } from '../serverApiClient.js';
import { createLogger } from '../logger.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { readProviderGroup } from '../provider-group/store.js';
import { groupFastPolicyStore } from '../provider-group/fastPolicyStore.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { getProviderShareUsageStore } from './providerShareUsageStore.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { isAgentNetProviderShare, isLegacyProviderShareAvailabilityAllowed, providerShareOwnerKey } from './providerShareApi.js';
import { applyProviderShareDelegation, delegatedProviderShareLeases, invalidateProviderShareDelegation } from './providerShareDelegatedAccess.js';

export const PROVIDER_SHARE_AVAILABILITY_CAPABILITY = 'provider-share-availability-v1';
const log = createLogger('provider-share-availability');
interface Executor { deviceId: string; providerId: string; models: Model[]; limit: number }
interface Policy { revision: number; executors: Executor[]; members: Array<{ memberId: string; joinedAt: number; models: string[] }>;
  allowFast: boolean; fastRevision: number; blockedGuestDeviceIds?: string[] }
interface Assignment { shareId: string; memberId: string; guestDeviceId: string; sessionId: string;
  executorDeviceId: string; providerId: string; kind: AgentKind; model: string; generation: string; expiresAt: number }
interface Preparation { joinedAt: number; ownerDeviceId: string; groupProviderId: string; allowFast: boolean; revision: number; assignments: Assignment[] }

function sharePublishKey(shareId: string): string {
  return JSON.stringify([activeOwnerScopeKey(), providerShareOwnerKey(), getClientEndpoint('deviceLinkApiBaseUrl'), shareId]);
}

export function shareAvailabilityRequest<T>(
  shareId: string,
  action: string,
  body: unknown = {},
  guest = false,
  options?: { expectedErrors?: readonly { status: number }[]; preSend?: () => void },
): Promise<T> {
  return requestAvailability<T>(shareId, action, body, guest && isCrossRegionShare(shareId)
    ? () => crossRegionAvailabilityRequest(shareId, action, body, options?.preSend, options?.expectedErrors) : undefined, options);
}

/** Only the live owner publishes; failed reads publish no permission, not an unrestricted default. */
export function publishShareAvailability(shares: readonly ProviderShareOwned[]): Promise<void> {
  if (!shares.length) return Promise.resolve();
  return withAvailabilityPolicyLock(() => publishUnlocked(shares));
}
async function publishUnlocked(shares: readonly ProviderShareOwned[]): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  for (const share of shares) {
    assertCurrent();
    if (!isLegacyProviderShareAvailabilityAllowed() || share.hostDeviceId !== getDeviceId()
      || pluginEngineKeyFromProviderId(share.providerId) || isAgentNetProviderShare(share.shareId)) continue;
    const key = sharePublishKey(share.shareId);
    const group = readProviderGroup(share.providerId);
    const enabledLocally = !!group && readDeviceLinkSettings().remoteControlEnabled && isRemoteProviderInvocationAllowed(share.providerId);
    if (enabledLocally) {
      clearStandbyDisabledConvergence(key);
    } else if (isStandbyDisabledConverged(key)) {
      continue;
    }
    const priorKind = standbyPublishBackoff.kind(key);
    // Allow a local disable/revocation to break through an earlier enabled-mode
    // 400/409 window once, while pacing repeated disabled-mode 400/409 failures.
    const bypassForRevocation = !enabledLocally
      && (priorKind === 'bad_request' || priorKind === 'conflict')
      && !standbyPublishBackoff.isDisabledRevocation(key);
    if (standbyPublishBackoff.remaining(key) > 0 && !bypassForRevocation) continue;
    const probeOptions = priorKind ? { expectedErrors: expectedErrorsForStandbyProbe(priorKind) } : undefined;
    let disabling = false;
    let previousRevision: number | undefined;
    let lastEnabled = enabledLocally;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const current = await shareAvailabilityRequest<{ revision: number; executors: Executor[] }>(share.shareId, 'policy', {}, false, probeOptions);
        assertCurrent();
        if (attempt > 0 && current.revision === previousRevision) {
          // Revision did not advance between attempts: deterministic conflict, not a transient CAS race.
          throw Object.assign(new Error('Standby policy conflict'), { statusCode: 409, code: 'CONFLICT' });
        }
        previousRevision = current.revision;
        const currentGroup = attempt === 0 ? group : readProviderGroup(share.providerId);
        const currentEnabled = attempt === 0
          ? enabledLocally
          : !!currentGroup && readDeviceLinkSettings().remoteControlEnabled && isRemoteProviderInvocationAllowed(share.providerId);
        lastEnabled = currentEnabled;
        const policy: Policy = { revision: 0, executors: [], members: [], allowFast: false, fastRevision: 0, blockedGuestDeviceIds: [...readDeviceLinkSettings().revokedControllers] };
        if (currentEnabled && currentGroup) {
          const source = (await getDesktopProviderService().listProviders({ allowSideEffects: false })).find(view => view.id === share.providerId);
          assertCurrent();
          if (!source || source.suspended) {
            disabling = true;
            clearStandbyPublishedPolicy(key);
            clearStandbyDisabledConvergence(key);
            await disableShareAvailability(share.shareId);
            standbyPublishBackoff.success(key);
            break;
          }
          const offered = new Set(Object.values(source.models).flatMap(rows => (rows ?? []).filter(model => !model.disabled).map(model => model.id)));
          const resolved = await getProviderGroupDirectory().resolveMembers(share.providerId, currentGroup);
          assertCurrent();
          for (const row of resolved) {
            const member = row.member;
            // Never turn a third-party share or a local-only connection into a standby.
            if (member.kind !== 'device' || member.paused || !member.agentDeviceId
              || readDeviceLinkSettings().disabledControlDeviceIds.includes(member.agentDeviceId)) continue;
            if (row.state === 'offline') {
              const registered = current.executors.find(target => target.deviceId === member.agentDeviceId && target.providerId === member.providerId);
              if (registered) policy.executors.push({ ...registered, limit: member.limit });
              continue;
            }
            if (row.state !== 'ok' || !row.view?.connected || row.view.suspended || row.providerContinuity?.stale) continue;
            const models: Model[] = [];
            const effectiveView = remoteInvocationModels(row.view);
            for (const kind of ['claude-code', 'codex', 'pi'] as const) for (const model of effectiveView.models[kind] ?? []) {
              if (!model.disabled && model.availability !== 'requires_payment'
                && (!row.view.remoteModelIds || row.view.remoteModelIds.includes(model.id))) {
                const metadata = Object.fromEntries(['supportsToolCalls', 'reasoningRequired', 'supportsImageInput', 'supportsFastMode', 'supportsUltrafastMode', 'thinkingToggle', 'effortsUnknown', 'defaultEnabled', 'group', 'mode', 'family', 'icon', 'status', 'modalities'].flatMap(field => {
                  const value = model[field as keyof CatalogModel]; return value === undefined ? [] : [[field, value]];
                }));
                models.push({ kind, id: model.id, name: model.name, ...(Object.keys(metadata).length ? { metadata } : {}), contextWindow: model.contextWindow, efforts: [...model.efforts], defaultEffort: model.defaultEffort });
              }
            }
            if (models.length) policy.executors.push({ deviceId: member.agentDeviceId, providerId: member.providerId, models, limit: member.limit });
          }
          const fast = groupFastPolicyStore.outgoing()[share.providerId];
          policy.fastRevision = fast?.revision ?? 0;
          policy.allowFast = fast?.allowFast === true && currentGroup.allowFast !== false;
          // Describe the same effective restriction sent to executors, including
          // offline registrations. Keep the source catalogs intact so allowing Fast
          // again cannot hide genuine per-executor capability differences.
          if (supportsSubscriptionFastPolicy(source) && !policy.allowFast) {
            policy.executors = policy.executors.map(executor => ({ ...executor,
              models: executor.models.map(model => ({ ...model,
                metadata: { ...model.metadata, supportsFastMode: false, supportsUltrafastMode: false },
              })),
            }));
          }
          policy.executors = consistentShareAvailabilityModels(policy.executors);
          const ids = [...new Set(policy.executors.flatMap(row => row.models.map(model => model.id)))];
          policy.members = share.members.flatMap(member => {
            if (member.status !== 'active') return [];
            const joinedAt = Date.parse(member.joinedAt);
            if (!Number.isSafeInteger(joinedAt)) return [];
            if (!getProviderShareUsageStore()?.memberGenerationReady({ ownerScope: providerShareOwnerKey(),
              ownerDeviceId: share.hostDeviceId, shareId: share.shareId, memberId: member.memberId }, member.joinedAt)) return [];
            return [{
              memberId: member.memberId,
              joinedAt,
              models: ids.filter(id => offered.has(id) && remoteModelAccess.allowsDelegatedExecution(share.providerId, id, member.memberId)),
            }];
          });
        }
        const fingerprint = JSON.stringify(policy);
        const cached = getStandbyPublishedPolicy(key);
        if (cached && cached.revision === current.revision && cached.fingerprint === fingerprint) {
          standbyPublishBackoff.success(key);
          if (!currentEnabled) markStandbyDisabledConverged(key);
          break;
        }
        // CAS prevents a slow catalog read from overwriting a later published revocation.
        policy.revision = current.revision;
        if (policy.executors.length > 0 || policy.members.length > 0) {
          await rememberAvailabilityShare(share.shareId, share.providerId);
          assertCurrent();
        }
        const published = await shareAvailabilityRequest<{ revision?: unknown }>(share.shareId, 'publish', { policy }, false, probeOptions);
        assertCurrent();
        if (typeof published?.revision === 'number' && Number.isSafeInteger(published.revision)) {
          setStandbyPublishedPolicy(key, published.revision, fingerprint);
        } else {
          clearStandbyPublishedPolicy(key);
        }
        if (!currentEnabled) markStandbyDisabledConverged(key);
        standbyPublishBackoff.success(key);
        break;
      } catch (error) {
        assertCurrent();
        if (sharePublishKey(share.shareId) !== key) throw new ProviderShareScopeChangedError();
        const kind = disabling ? null : classifyStandbySyncFailure(error);
        if (kind === 'conflict' && attempt === 0 && previousRevision !== undefined) {
          clearStandbyPublishedPolicy(key);
          continue;
        }
        if (!kind) throw error;
        clearStandbyPublishedPolicy(key);
        if (kind === 'not_found' && !lastEnabled) {
          markStandbyDisabledConverged(key);
          standbyPublishBackoff.success(key);
          log.debug('shared standby policy absent while locally disabled', { kind });
          break;
        }
        const state = standbyPublishBackoff.fail(key, kind, { disabledRevocation: !lastEnabled });
        const details = { kind: state.kind, failures: state.failures, backoffMs: state.delayMs, error: String(error) };
        if (state.firstFailure) log.warn('shared standby synchronization unavailable', details);
        else log.debug('shared standby synchronization still unavailable', details);
        break;
      }
    }
  }
}

export async function allocateShareAvailability(shareId: string, sessionId: string, kind: AgentKind, model: string) {
  const row = await shareAvailabilityRequest<Assignment>(shareId, 'allocate', { sessionId, kind, model }, true);
  if (row.shareId !== shareId || row.sessionId !== sessionId || row.kind !== kind || row.model !== model
    || typeof row.executorDeviceId !== 'string' || !/^[0-9a-f-]{36}$/.test(row.generation)
    || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= Date.now()) throw new Error('Invalid shared executor assignment');
  return { deviceId: row.executorDeviceId, generation: row.generation, leaseDurationMs: Math.min(30 * 60_000, row.expiresAt - Date.now()) };
}

type AvailabilityCatalog = { providers: ProviderView[]; providerOrder: string[]; modelVisibilityOverrides: Record<string, never> };
const catalogReads = new Map<string, Promise<AvailabilityCatalog>>();

function catalogBackoffError(kind: StandbySyncFailureKind): ServerApiError {
  if (kind === 'bad_request') return new ServerApiError('HTTP_400', 400, 'Standby catalog unavailable');
  if (kind === 'conflict') return new ServerApiError('CONFLICT', 409, 'Standby catalog unavailable');
  return new ServerApiError('NOT_FOUND', 404, 'Standby catalog unavailable');
}

/** Provider and capability reads in one refresh share only the in-flight download, never a cached grant. */
export async function readShareAvailabilityCatalog(
  shareId: string,
  options?: { preSend?: () => void },
): Promise<AvailabilityCatalog> {
  const assertCurrent = captureProviderManagementScope();
  const scopeKey = activeOwnerScopeKey();
  const owner = providerShareOwnerKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const epoch = providerShareAccessEpoch(shareId);
  const verify = () => {
    options?.preSend?.();
    assertCurrent();
    if (activeOwnerScopeKey() !== scopeKey || providerShareOwnerKey() !== owner
      || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint
      || providerShareAccessEpoch(shareId) !== epoch) throw new ProviderShareScopeChangedError();
  };
  verify();
  if (isAgentNetProviderShare(shareId) || (!isCrossRegionShare(shareId) && !isLegacyProviderShareAvailabilityAllowed())) {
    throw new ServerApiError('NOT_FOUND', 404, 'Standby catalog unavailable');
  }
  const backoffKey = JSON.stringify([scopeKey, owner, endpoint, shareId, epoch]);
  if (standbyCatalogBackoff.remaining(backoffKey) > 0) {
    throw catalogBackoffError(standbyCatalogBackoff.kind(backoffKey) ?? 'not_found');
  }
  const resetGeneration = standbyCatalogBackoffGeneration(shareId);
  const runRead = async (preSend?: () => void): Promise<AvailabilityCatalog> => {
    const priorKind = standbyCatalogBackoff.kind(backoffKey);
    const expectedErrors = priorKind ? expectedErrorsForStandbyProbe(priorKind) : undefined;
    try {
      const result = await readCatalog(shareId, preSend, expectedErrors);
      verify();
      if (standbyCatalogBackoffGeneration(shareId) === resetGeneration) {
        standbyCatalogBackoff.success(backoffKey);
      }
      return result;
    } catch (error) {
      verify();
      const kind = classifyStandbySyncFailure(error);
      if (kind && standbyCatalogBackoffGeneration(shareId) === resetGeneration) {
        const state = standbyCatalogBackoff.fail(backoffKey, kind);
        const details = { action: 'catalog', kind: state.kind, failures: state.failures, backoffMs: state.delayMs, error: String(error) };
        if (state.firstFailure) log.warn('shared standby catalog unavailable', details);
        else log.debug('shared standby catalog still unavailable', details);
      }
      throw error;
    }
  };
  if (options?.preSend) {
    return runRead(verify);
  }
  const readKey = JSON.stringify([scopeKey, owner, endpoint, shareId, epoch, resetGeneration]);
  let pending = catalogReads.get(readKey);
  if (!pending) {
    pending = runRead().finally(() => {
      if (catalogReads.get(readKey) === pending) catalogReads.delete(readKey);
    });
    catalogReads.set(readKey, pending);
  }
  try {
    const result = await pending;
    verify();
    return result;
  } catch (error) {
    verify();
    throw error;
  }
}

async function readCatalog(
  shareId: string,
  preSend?: () => void,
  expectedErrors?: readonly { status: number }[],
): Promise<AvailabilityCatalog> {
  const requestOptions = preSend || expectedErrors
    ? { ...(preSend ? { preSend } : {}), ...(expectedErrors ? { expectedErrors } : {}) }
    : undefined;
  const value = await shareAvailabilityRequest<{ providerId: string; providerLabel: string; models: Model[] }>(
    shareId,
    'catalog',
    {},
    true,
    requestOptions,
  );
  const models: ProviderView['models'] = {};
  for (const row of value.models) {
    if (!['claude-code', 'codex', 'pi'].includes(row.kind) || typeof row.id !== 'string' || typeof row.name !== 'string') throw new Error('Invalid shared catalog');
    (models[row.kind] ??= []).push({ ...row.metadata, id: row.id, name: row.name, contextWindow: row.contextWindow, efforts: row.efforts, defaultEffort: row.defaultEffort });
  }
  return { providers: [{ id: value.providerId, name: value.providerLabel, source: 'user', auth: { method: 'none' }, routing: {},
    agents: Object.keys(models) as AgentKind[], models, connected: value.models.length > 0, remoteInvocationEnabled: true }],
    providerOrder: [value.providerId], modelVisibilityOverrides: {} };
}

const preparations = new Map<string, Promise<void>>();
function standbyProbeKey(controller: string): string {
  return JSON.stringify([activeOwnerScopeKey(), providerShareOwnerKey(), getClientEndpoint('deviceLinkApiBaseUrl'), controller]);
}
/** Called by the executor before admitting the guest. Server response, not guest input, supplies every grant field. */
export async function prepareShareAvailability(
  controller: string,
  options?: {
    expectedErrors?: readonly { status: number }[];
    opportunistic?: boolean;
    sessionId?: string;
    forLinkOpen?: boolean;
  },
): Promise<void> {
  const peer = parseProviderSharePeer(controller);
  if (peer?.role !== 'guest') return;
  const assertCurrent = captureProviderManagementScope();
  assertCurrent();
  if (!isLegacyProviderShareAvailabilityAllowed() || isAgentNetProviderShare(peer.shareId, controller)) return;
  const key = standbyProbeKey(controller);
  const verify = () => {
    assertCurrent();
    if (standbyProbeKey(controller) !== key) throw new ProviderShareScopeChangedError();
  };
  let mustVerifyLive = false;
  if (options?.opportunistic) {
    const settings = readDeviceLinkSettings();
    if (!settings.remoteControlEnabled) return;
    const fence = standbyGuestFenceState(controller);
    const peerLeases = delegatedProviderShareLeases().filter(item => item.peer === controller);
    const hasActiveStandbyLease = peerLeases.some(item => item.lease.availability);
    const hasDirectLease = (sessionId?: string) => peerLeases.some(item =>
      !item.lease.availability
      && !item.lease.standby?.only
      && (!sessionId || item.sessionId === sessionId)
      && !settings.revokedControllers?.includes(item.lease.ownerDeviceId)
      && isRemoteProviderInvocationAllowed(item.lease.access.providerId),
    );
    if ((options.sessionId || options.forLinkOpen) && !hasActiveStandbyLease && fence === 'none' && hasDirectLease(options.sessionId)) {
      return;
    }
    mustVerifyLive = hasActiveStandbyLease || (fence === 'clean' && hasDirectLease());
    if (!mustVerifyLive && standbyPrepareBackoff.remaining(key) > 0) return;
  }
  const existing = preparations.get(key);
  if (existing) return existing;
  const priorKind = options?.opportunistic ? standbyPrepareBackoff.kind(key) : undefined;
  const requestOptions = options?.expectedErrors
    ? { expectedErrors: options.expectedErrors }
    : priorKind
      ? { expectedErrors: expectedErrorsForStandbyProbe(priorKind) }
      : undefined;
  const pending = (async () => {
    let prepared: Preparation;
    try { prepared = await shareAvailabilityRequest<Preparation>(peer.shareId, 'prepare', { memberId: peer.memberId, guestDeviceId: peer.deviceId }, false, requestOptions); }
    catch (error) {
      verify();
      const kind = classifyStandbySyncFailure(error);
      if (kind === 'not_found') {
        for (const item of delegatedProviderShareLeases()) if (item.peer === controller && item.lease.availability) {
          invalidateProviderShareDelegation(item.peer, item.sessionId, item.lease.nonce);
        }
        // An absent standby policy/endpoint does not prove that the share member
        // was removed. Direct owner grants use the same guest history: retain it
        // until verified membership reapproval or an authenticated owner forget.
      }
      if (options?.opportunistic && !mustVerifyLive && kind) {
        const state = standbyPrepareBackoff.fail(key, kind);
        const details = { action: 'prepare', kind: state.kind, failures: state.failures, backoffMs: state.delayMs, error: String(error) };
        if (state.firstFailure) log.warn('shared standby admission probe unavailable', details);
        else log.debug('shared standby admission probe still unavailable', details);
      }
      throw error;
    }
    verify();
    await reconcileStandbyGuest(controller, prepared.joinedAt);
    verify();
    const current = new Set(prepared.assignments.map(row => row.sessionId));
    for (const item of delegatedProviderShareLeases()) {
      if (item.peer === controller && item.lease.availability && !current.has(item.sessionId)) {
        invalidateProviderShareDelegation(item.peer, item.sessionId, item.lease.nonce);
      }
    }
    for (const row of prepared.assignments) {
      if (row.shareId !== peer.shareId || row.memberId !== peer.memberId || row.guestDeviceId !== peer.deviceId
        || row.executorDeviceId !== getDeviceId()) throw new Error('Shared executor identity mismatch');
      await applyProviderShareDelegation(prepared.ownerDeviceId, {
        op: 'delegate', action: 'grant', shareId: row.shareId, memberId: row.memberId,
        guestDeviceId: row.guestDeviceId, sessionId: row.sessionId, providerId: row.providerId,
        model: row.model, generation: row.generation,
        fastPolicy: { group: prepared.groupProviderId, revision: prepared.revision, allowFast: prepared.allowFast },
      }, async () => {
        verify();
        return { active: row.expiresAt > Date.now(), ownerDeviceId: prepared.ownerDeviceId,
          generation: row.generation, expiresAt: row.expiresAt };
      }, true);
      verify();
    }
    standbyPrepareBackoff.success(key);
  })();
  preparations.set(key, pending);
  try { await pending; } finally { if (preparations.get(key) === pending) preparations.delete(key); }
}

export async function reportShareAvailabilityStatus(shareId: string, sessionId: string, generation: string, running: boolean): Promise<void> {
  await shareAvailabilityRequest(shareId, 'status', { sessionId, generation, running }, true);
}

export async function lookupShareAvailability(shareId: string, sessionId: string): Promise<Assignment | null> {
  if (findReceivedShare(shareId)?.standbyOnline === undefined) return null;
  if (isAgentNetProviderShare(shareId) || (!isCrossRegionShare(shareId) && !isLegacyProviderShareAvailabilityAllowed())) return null;
  try { return (await shareAvailabilityRequest<{ assignment: Assignment | null }>(shareId, 'lookup', { sessionId }, true)).assignment; }
  catch (error) { if (classifyStandbySyncFailure(error) === 'not_found') return null; throw error; }
}
export async function acceptShareAvailability(controller: string, sessionId: string): Promise<void> {
  const item = delegatedProviderShareLeases().find(row => row.peer === controller && row.sessionId === sessionId);
  if (!item?.lease.availability) return;
  const peer = parseProviderSharePeer(controller);
  if (peer?.role !== 'guest') throw new Error('Invalid guest');
  await shareAvailabilityRequest(peer.shareId, 'accept', { memberId: peer.memberId, guestDeviceId: peer.deviceId, sessionId, generation: item.lease.generation });
}

/** Capture the receipt before execution: revoking the local grant must not strand its capacity. */
export async function beginShareAvailabilityTurn(controller: string, sessionId: string, executionId: string,
  captureCompletion: (complete: () => Promise<void>) => void): Promise<void> {
  const item = delegatedProviderShareLeases().find(row => row.peer === controller && row.sessionId === sessionId);
  if (!item?.lease.availability) return;
  const peer = parseProviderSharePeer(controller);
  if (peer?.role !== 'guest') throw new Error('Invalid guest');
  const assertCurrent = captureProviderManagementScope();
  const owner = providerShareOwnerKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const generation = item.lease.generation;
  // Register before the request: an error can mean the server accepted but its reply was lost.
  captureCompletion(async () => {
    assertCurrent();
    if (providerShareOwnerKey() !== owner || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint) throw new ProviderShareScopeChangedError();
    await shareAvailabilityRequest(peer.shareId, 'complete', { sessionId, generation, executionId });
  });
  await shareAvailabilityRequest(peer.shareId, 'accept', { memberId: peer.memberId, guestDeviceId: peer.deviceId, sessionId, generation, executionId });
}

export async function refreshStandbyGuests(): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  // Background refresh only verifies guests holding a live standby lease or an
  // unfinished cleanup fence (pendingCleanup === true). Dormant historical guests
  // keep their durable joinedAt fence on disk and are verified synchronously by
  // foreground prepareShareAvailability before any new admission.
  const livePeers = new Set<string>();
  for (const item of delegatedProviderShareLeases()) {
    if (item.lease.availability) livePeers.add(item.peer);
  }
  const pendingCleanupPeers = new Set<string>();
  let cleanupReadError: unknown;
  try {
    for (const controller of pendingCleanupStandbyGuests()) {
      if (!livePeers.has(controller)) pendingCleanupPeers.add(controller);
    }
  } catch (error) {
    cleanupReadError = error;
  }

  for (const controller of livePeers) {
    assertCurrent();
    const key = standbyProbeKey(controller);
    try { await prepareShareAvailability(controller); }
    catch (error) {
      assertCurrent();
      if (standbyProbeKey(controller) !== key) throw new ProviderShareScopeChangedError();
      // A failed read never renews a lease or removes membership history.
    }
  }

  if (cleanupReadError) throw cleanupReadError;

  for (const controller of pendingCleanupPeers) {
    assertCurrent();
    const key = standbyProbeKey(controller);
    if (standbyPrepareBackoff.remaining(key) > 0) continue;
    const priorKind = standbyPrepareBackoff.kind(key);
    const probeOptions = priorKind ? { expectedErrors: expectedErrorsForStandbyProbe(priorKind) } : undefined;
    try { await prepareShareAvailability(controller, probeOptions); }
    catch (error) {
      assertCurrent();
      if (standbyProbeKey(controller) !== key) throw new ProviderShareScopeChangedError();
      const kind = classifyStandbySyncFailure(error);
      if (kind) {
        const state = standbyPrepareBackoff.fail(key, kind);
        const details = { action: 'prepare', kind: state.kind, failures: state.failures, backoffMs: state.delayMs, error: String(error) };
        if (state.firstFailure) log.warn('shared standby guest cleanup unavailable', details);
        else log.debug('shared standby guest cleanup still unavailable', details);
      }
      // A failed read never renews a lease or removes membership history.
    }
  }
}
