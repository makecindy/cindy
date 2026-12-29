import { shareAvailabilityRequest as requestAvailability, disableShareAvailability } from './providerShareAvailabilityTransport.js';
export { disableShareAvailability } from './providerShareAvailabilityTransport.js';
import {
  classifyStandbySyncFailure,
  expectedErrorsForStandbyProbe,
  standbyCatalogBackoff,
  standbyCatalogBackoffGeneration,
  standbyPrepareBackoff,
  type StandbySyncFailureKind,
} from './providerShareAvailabilityBackoff.js';
import { isCrossRegionShare, crossRegionAvailabilityRequest } from './providerShareCrossRegion.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { getProviderGroupDirectory } from '../provider-group/runtime.js';
import { findReceivedShare, providerShareAccessEpoch } from './providerShareGuest.js';
import { pendingCleanupStandbyGuests, reconcileStandbyGuest, standbyGuestFenceState } from './providerShareAvailabilityGuests.js';
import { withAvailabilityPolicyLock, rememberAvailabilityShare } from './providerShareAvailabilityPolicy.js';
import type { ShareAvailabilityModel as Model } from './providerShareAvailabilityModels.js';
import { createShareAvailabilityPublisher } from './providerShareAvailabilityPublisherCore.js';
import { getProviderShareHostLoadedSnapshot, ownedProviderShareGuestAccess } from './providerShareHost.js';
import { listProviderShareReshares } from './providerShareReshareStore.js';
import { ownerTokenLimitAllows } from './providerShareBudgetRuntime.js';
import { parseProviderSharePeer, providerShareGuestPeer, ProviderShareScopeChangedError, REMOTE_CATALOG_FRESH_MS, type ProviderShareOwned } from '@cindy/device-link';
import { reshareKeyFor } from '../remote-agent/host/groupRelay.js';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { getDeviceId } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { ServerApiError } from '../serverApiClient.js';
import { createLogger } from '../logger.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { readProviderGroup } from '../provider-group/store.js';
import { groupFastPolicyStore } from '../provider-group/fastPolicyStore.js';
import { isProviderShareInvocationAllowed, isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { getProviderShareUsageStore } from './providerShareUsageStore.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { legacyProviderShareSource } from './agentNetSharing.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { isAgentNetProviderShare, isLegacyProviderShareAvailabilityAllowed, providerShareOwnerKey } from './providerShareApi.js';
import { applyProviderShareDelegation, delegatedProviderShareLeases, invalidateProviderShareDelegation } from './providerShareDelegatedAccess.js';

export const PROVIDER_SHARE_AVAILABILITY_CAPABILITY = 'provider-share-availability-v1';
const log = createLogger('provider-share-availability');
interface Assignment { shareId: string; memberId: string; guestDeviceId: string; sessionId: string;
  reshare?: { shareId: string; memberId: string; joinedAt: number };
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

const publishOwnedShareAvailability = createShareAvailabilityPublisher({
  captureManagement: () => captureProviderManagementScope(),
  publishKey: (shareId) => sharePublishKey(shareId),
  legacyAllowed: () => isLegacyProviderShareAvailabilityAllowed(),
  agentNetShare: (shareId) => isAgentNetProviderShare(shareId),
  receivedLocalShare: (shareId) => isCrossRegionShare(shareId) ? null : findReceivedShare(shareId),
  reshares: () => listProviderShareReshares(),
  ownerQuotaAllows: (providerId) => ownerTokenLimitAllows(providerId),
  deviceId: () => getDeviceId(),
  readGroup: (providerId) => readProviderGroup(providerId),
  settings: () => readDeviceLinkSettings(),
  remoteInvocationAllowed: (providerId) => isProviderShareInvocationAllowed(providerId, () => legacyProviderShareSource()),
  request: (shareId, action, body, options) => shareAvailabilityRequest(shareId, action, body, false, options),
  disable: (shareId) => disableShareAvailability(shareId),
  listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  resolveMembers: (providerId, group) => getProviderGroupDirectory().resolveMembers(providerId, group),
  outgoingFastPolicy: (providerId) => groupFastPolicyStore.outgoing()[providerId],
  memberGenerationReady: (share, memberId, joinedAt) => getProviderShareUsageStore()?.memberGenerationReady({ ownerScope: providerShareOwnerKey(),
    ownerDeviceId: share.hostDeviceId, shareId: share.shareId, memberId }, joinedAt) === true,
  allowsDelegatedExecution: (providerId, modelId, memberId) => remoteModelAccess.allowsDelegatedExecution(providerId, modelId, memberId),
  rememberShare: (shareId, providerId) => rememberAvailabilityShare(shareId, providerId),
  withLock: (work) => withAvailabilityPolicyLock(work),
  log: { warn: (message, details) => log.warn(message, details), debug: (message, details) => log.debug(message, details) },
});

export function publishShareAvailability(shares: readonly ProviderShareOwned[]): Promise<void> {
  return publishOwnedShareAvailability(shares);
}

export async function allocateShareAvailability(shareId: string, sessionId: string, kind: AgentKind, model: string, preSend?: () => void) {
  const row = await shareAvailabilityRequest<Assignment>(shareId, 'allocate', { sessionId, kind, model }, true, preSend ? { preSend } : undefined);
  if (row.shareId !== shareId || row.sessionId !== sessionId || row.kind !== kind || row.model !== model
    || typeof row.executorDeviceId !== 'string' || !/^[0-9a-f-]{36}$/.test(row.generation)
    || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= Date.now()) throw new Error('Invalid shared executor assignment');
  return { deviceId: row.executorDeviceId, generation: row.generation, leaseDurationMs: Math.min(30 * 60_000, row.expiresAt - Date.now()) };
}

type AvailabilityCatalog = { providers: ProviderView[]; providerOrder: string[]; modelVisibilityOverrides: Record<string, never> };
const catalogReads = new Map<string, Promise<AvailabilityCatalog>>();
const EMPTY_CATALOG_REUSE_MAX_MS = 60_000;
const MAX_CATALOG_OUTCOMES = 256;
interface CatalogOutcome { sequence: number; empty?: { catalog: AvailabilityCatalog; reads: number; at: number } }
const catalogOutcomes = new Map<string, CatalogOutcome>();
let catalogReadSequence = 0;

function reusableEmptyCatalog(readKey: string): AvailabilityCatalog | null {
  const empty = catalogOutcomes.get(readKey)?.empty;
  if (!empty) return null;
  const age = Date.now() - empty.at;
  const reuseMs = Math.min(EMPTY_CATALOG_REUSE_MAX_MS, REMOTE_CATALOG_FRESH_MS * 2 ** Math.min(empty.reads - 1, 10));
  return age >= 0 && age < reuseMs ? structuredClone(empty.catalog) : null;
}

function noteCatalogOutcome(readKey: string, sequence: number, catalog?: AvailabilityCatalog): boolean {
  const previous = catalogOutcomes.get(readKey);
  if (previous && previous.sequence > sequence) return false;
  catalogOutcomes.delete(readKey);
  if (catalogOutcomes.size >= MAX_CATALOG_OUTCOMES) catalogOutcomes.delete(catalogOutcomes.keys().next().value!);
  catalogOutcomes.set(readKey, !catalog || catalog.providers.some(provider => provider.connected) ? { sequence }
    : { sequence, empty: { catalog: structuredClone(catalog), reads: (previous?.empty?.reads ?? 0) + 1, at: Date.now() } });
  return true;
}

function catalogBackoffError(kind: StandbySyncFailureKind): ServerApiError {
  if (kind === 'bad_request') return new ServerApiError('HTTP_400', 400, 'Standby catalog unavailable');
  if (kind === 'conflict') return new ServerApiError('CONFLICT', 409, 'Standby catalog unavailable');
  return new ServerApiError('NOT_FOUND', 404, 'Standby catalog unavailable');
}

export async function readShareAvailabilityCatalog(
  shareId: string,
  options?: { preSend?: () => void; live?: true },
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
  const readKey = JSON.stringify([scopeKey, owner, endpoint, shareId, epoch, resetGeneration]);
  const runRead = async (preSend?: () => void): Promise<AvailabilityCatalog> => {
    const sequence = ++catalogReadSequence;
    const priorKind = standbyCatalogBackoff.kind(backoffKey);
    const expectedErrors = priorKind ? expectedErrorsForStandbyProbe(priorKind) : undefined;
    try {
      const result = await readCatalog(shareId, preSend, expectedErrors);
      verify();
      if (standbyCatalogBackoffGeneration(shareId) === resetGeneration && noteCatalogOutcome(readKey, sequence, result)) {
        standbyCatalogBackoff.success(backoffKey);
      }
      return result;
    } catch (error) {
      verify();
      const kind = classifyStandbySyncFailure(error);
      if (kind && standbyCatalogBackoffGeneration(shareId) === resetGeneration) {
        if (!noteCatalogOutcome(readKey, sequence)) {
          log.debug('shared standby catalog failure superseded', { action: 'catalog', kind, error: String(error) });
          throw error;
        }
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
  const reusable = options?.live ? null : reusableEmptyCatalog(readKey);
  if (reusable) return reusable;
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
function standbyReshareGuard(ownerDeviceId: string, row: Assignment) {
  const source = row.reshare;
  if (source === undefined) return undefined;
  const upstream = providerShareGuestPeer(source.shareId, source.memberId, ownerDeviceId);
  const key = reshareKeyFor(row.shareId, row.memberId);
  return {
    upstream, key, kind: row.kind,
    allowed() {
      try {
        if (isAgentNetProviderShare(source.shareId) || !isLegacyProviderShareAvailabilityAllowed()
          || ownedProviderShareGuestAccess(upstream)?.providerId !== row.providerId
          || readDeviceLinkSettings().revokedControllers.includes(upstream)) return false;
        const member = getProviderShareHostLoadedSnapshot()?.find(share => share.shareId === source.shareId)
          ?.members.find(entry => entry.memberId === source.memberId);
        return member?.status === 'active' && Date.parse(member.joinedAt) === source.joinedAt
          && listProviderShareReshares().some(record => record.shareId === source.shareId && record.memberId === source.memberId
            && record.deviceId === ownerDeviceId && record.key === key && record.state === 'approved' && record.requestedAt >= source.joinedAt)
          && remoteModelAccess.allowsDelegatedExecution(row.providerId, row.model, source.memberId)
          && ownerTokenLimitAllows(row.providerId);
      } catch { return false; }
    },
  };
}
function standbyProbeKey(controller: string): string {
  return JSON.stringify([activeOwnerScopeKey(), providerShareOwnerKey(), getClientEndpoint('deviceLinkApiBaseUrl'), controller]);
}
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
      const reshare = standbyReshareGuard(prepared.ownerDeviceId, row);
      if (reshare && !reshare.allowed()) {
        for (const item of delegatedProviderShareLeases()) {
          if (item.peer === controller && item.sessionId === row.sessionId && item.lease.availability) {
            invalidateProviderShareDelegation(item.peer, item.sessionId, item.lease.nonce);
          }
        }
        continue;
      }
      await applyProviderShareDelegation(prepared.ownerDeviceId, {
        op: 'delegate', action: 'grant', shareId: row.shareId, memberId: row.memberId,
        guestDeviceId: row.guestDeviceId, sessionId: row.sessionId, providerId: row.providerId,
        model: row.model, generation: row.generation,
        fastPolicy: { group: prepared.groupProviderId, revision: prepared.revision, allowFast: !reshare && prepared.allowFast },
      }, async () => {
        verify();
        return { active: row.expiresAt > Date.now(), ownerDeviceId: prepared.ownerDeviceId,
          generation: row.generation, expiresAt: row.expiresAt };
      }, true, ...(reshare ? [reshare] : []));
      verify();
    }
    standbyPrepareBackoff.success(key);
  })();
  preparations.set(key, pending);
  try { await pending; } finally { if (preparations.get(key) === pending) preparations.delete(key); }
}

export async function reportShareAvailabilityStatus(
  shareId: string, sessionId: string, generation: string, running: boolean, preSend?: () => void,
): Promise<void> {
  await shareAvailabilityRequest(shareId, 'status', { sessionId, generation, running }, true, { preSend });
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
  if (item.lease.reshare && !item.lease.reshare.allowed()) throw new Error('[ACCESS_REVOKED] Shared executor access changed');
  const peer = parseProviderSharePeer(controller);
  if (peer?.role !== 'guest') throw new Error('Invalid guest');
  await shareAvailabilityRequest(peer.shareId, 'accept', { memberId: peer.memberId, guestDeviceId: peer.deviceId, sessionId, generation: item.lease.generation });
}

export async function beginShareAvailabilityTurn(controller: string, sessionId: string, executionId: string,
  captureCompletion: (complete: () => Promise<void>) => void): Promise<void> {
  const item = delegatedProviderShareLeases().find(row => row.peer === controller && row.sessionId === sessionId);
  if (!item?.lease.availability) return;
  if (item.lease.reshare && !item.lease.reshare.allowed()) throw new Error('[ACCESS_REVOKED] Shared executor access changed');
  const peer = parseProviderSharePeer(controller);
  if (peer?.role !== 'guest') throw new Error('Invalid guest');
  const assertCurrent = captureProviderManagementScope();
  const owner = providerShareOwnerKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const generation = item.lease.generation;
  captureCompletion(async () => {
    assertCurrent();
    if (providerShareOwnerKey() !== owner || getClientEndpoint('deviceLinkApiBaseUrl') !== endpoint) throw new ProviderShareScopeChangedError();
    await shareAvailabilityRequest(peer.shareId, 'complete', { sessionId, generation, executionId });
  });
  await shareAvailabilityRequest(peer.shareId, 'accept', { memberId: peer.memberId, guestDeviceId: peer.deviceId, sessionId, generation, executionId });
}

export async function refreshStandbyGuests(): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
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
    }
  }
}
