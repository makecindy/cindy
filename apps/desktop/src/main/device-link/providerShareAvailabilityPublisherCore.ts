import { providerShareGuestPeer, ProviderShareScopeChangedError, type ProviderShareOwned, type ProviderShareReceived } from '@cindy/device-link';
import {
  isModelSelectableForNewRoute,
  remoteInvocationModels,
  supportsSubscriptionFastPolicy,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import type { ProviderShareReshareRecord } from './providerShareReshareStore.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import type { ResolvedProviderGroupMember as ProviderGroupResolvedMember } from '../provider-group/directory.js';
import {
  classifyStandbySyncFailure,
  clearStandbyDisabledConvergence,
  clearStandbyOwnerQuotaReadFailure,
  clearStandbyPublishedPolicy,
  expectedErrorsForStandbyProbe,
  getStandbyPublishedPolicy,
  isStandbyDisabledConverged,
  markStandbyDisabledConverged,
  recordStandbyOwnerQuotaReadFailure,
  setStandbyPublishedPolicy,
  standbyOwnerQuotaKey,
  standbyPublishBackoff,
} from './providerShareAvailabilityBackoff.js';
import { isShareAvailabilityNotFoundError } from './providerShareAvailabilityErrorsCore.js';
import { consistentShareAvailabilityModels, type ShareAvailabilityModel as Model } from './providerShareAvailabilityModels.js';

export interface ShareAvailabilityExecutor {
  deviceId: string;
  providerId: string;
  models: Model[];
  limit: number;
  reshare?: { shareId: string; memberId: string };
}
export interface ShareAvailabilityPolicy {
  revision: number;
  executors: ShareAvailabilityExecutor[];
  reshareExecutors?: ShareAvailabilityExecutor[];
  reshareGrants?: Array<{ memberId: string; joinedAt: number; deviceId: string; key: string; models: string[] }>;
  members: Array<{ memberId: string; joinedAt: number; models: string[] }>;
  allowFast: boolean;
  fastRevision: number;
  blockedGuestDeviceIds?: string[];
}

export interface ShareAvailabilityPublisherSettings {
  remoteControlEnabled: boolean;
  revokedControllers: readonly string[];
  disabledControlDeviceIds: readonly string[];
}

export interface ShareAvailabilityPublisherPorts {
  captureManagement(): () => void;
  publishKey(shareId: string): string;
  legacyAllowed(): boolean;
  agentNetShare(shareId: string): boolean;
  receivedLocalShare(shareId: string): ProviderShareReceived | null;
  reshares(): readonly ProviderShareReshareRecord[];
  ownerQuotaAllows(providerId: string): boolean;
  deviceId(): string | null;
  readGroup(providerId: string): ProviderGroupConfig | null;
  settings(): ShareAvailabilityPublisherSettings;
  remoteInvocationAllowed(providerId: string): boolean;
  request<T>(shareId: string, action: 'policy' | 'publish', body: unknown, options?: { expectedErrors?: readonly { status: number }[] }): Promise<T>;
  disable(shareId: string): Promise<void>;
  listProviders(): Promise<readonly ProviderView[]>;
  resolveMembers(providerId: string, group: ProviderGroupConfig): Promise<readonly ProviderGroupResolvedMember[]>;
  outgoingFastPolicy(providerId: string): { revision: number; allowFast: boolean } | undefined;
  memberGenerationReady(share: ProviderShareOwned, memberId: string, joinedAt: string): boolean;
  allowsDelegatedExecution(providerId: string, modelId: string, memberId: string): boolean;
  rememberShare(shareId: string, providerId: string): Promise<void>;
  withLock<T>(work: () => Promise<T>): Promise<T>;
  log: {
    warn(message: string, details: Record<string, unknown>): void;
    debug(message: string, details: Record<string, unknown>): void;
  };
}

const MODEL_METADATA_FIELDS = ['supportsToolCalls', 'reasoningRequired', 'supportsImageInput', 'supportsFastMode', 'supportsUltrafastMode',
  'thinkingToggle', 'effortsUnknown', 'defaultEnabled', 'group', 'mode', 'family', 'icon', 'status', 'modalities',
  'contextWindowMax', 'contextWindowVerified'] as const;

function ownerQuotaErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN';
}

export function createShareAvailabilityPublisher(ports: ShareAvailabilityPublisherPorts): (shares: readonly ProviderShareOwned[]) => Promise<void> {
  function approvals(share: ProviderShareOwned) {
    return ports.reshares().filter(record => record.shareId === share.shareId && record.state === 'approved');
  }

  function ownerQuotaAllows(providerId: string, publishKey: string, shareId: string): boolean {
    const quotaKey = standbyOwnerQuotaKey(publishKey, shareId, providerId);
    try {
      const allowed = ports.ownerQuotaAllows(providerId);
      clearStandbyOwnerQuotaReadFailure(quotaKey);
      return allowed;
    } catch (error) {
      if (error instanceof ProviderShareScopeChangedError) throw error;
      if (recordStandbyOwnerQuotaReadFailure(quotaKey)) {
        ports.log.warn('shared standby owner quota unreadable', {
          providerId,
          code: ownerQuotaErrorCode(error),
        });
      }
      return false;
    }
  }

  function grantsFor(share: ProviderShareOwned, source: ProviderView, publishKey: string) {
    const approved = approvals(share);
    if (!approved.length || !source.connected || !ownerQuotaAllows(share.providerId, publishKey, share.shareId)) return [];
    const models = remoteInvocationModels(source).models;
    const ids = [...new Set((['claude-code', 'codex', 'pi'] as const).flatMap(kind =>
      (models[kind] ?? []).filter(model => !model.disabled && model.availability !== 'requires_payment').map(model => model.id)))];
    const blocked = new Set(ports.settings().revokedControllers);
    return share.members.flatMap(member => {
      const { memberId } = member;
      const joinedAt = Date.parse(member.joinedAt);
      if (member.status !== 'active' || !Number.isSafeInteger(joinedAt)
        || !ports.memberGenerationReady(share, memberId, member.joinedAt)) return [];
      const entries = approved.filter(record => record.memberId === memberId && record.requestedAt >= joinedAt
        && !blocked.has(record.deviceId) && !blocked.has(providerShareGuestPeer(share.shareId, memberId, record.deviceId)));
      if (!entries.length) return [];
      const allowed = ids.filter(id => ports.allowsDelegatedExecution(share.providerId, id, memberId));
      return allowed.length ? entries.map(({ deviceId, key }) => ({ memberId, joinedAt, deviceId, key, models: allowed })) : [];
    });
  }

  const enabledFor = (share: ProviderShareOwned, group: ProviderGroupConfig | null) =>
    ports.settings().remoteControlEnabled && (!!group || approvals(share).length > 0) && ports.remoteInvocationAllowed(share.providerId);

  async function publishUnlocked(shares: readonly ProviderShareOwned[]): Promise<void> {
    const assertCurrent = ports.captureManagement();
    for (const share of shares) {
      assertCurrent();
      if (!ports.legacyAllowed() || share.hostDeviceId !== ports.deviceId()
        || pluginEngineKeyFromProviderId(share.providerId) || ports.agentNetShare(share.shareId)) continue;
      const key = ports.publishKey(share.shareId);
      const group = ports.readGroup(share.providerId);
      const enabledLocally = enabledFor(share, group);
      if (enabledLocally) {
        clearStandbyDisabledConvergence(key);
      } else if (isStandbyDisabledConverged(key)) {
        continue;
      }
      const priorKind = standbyPublishBackoff.kind(key);
      const bypassForRevocation = !enabledLocally
        && (priorKind === 'bad_request' || priorKind === 'conflict')
        && !standbyPublishBackoff.isDisabledRevocation(key);
      if (standbyPublishBackoff.remaining(key) > 0 && !bypassForRevocation) continue;
      const probeOptions = priorKind ? { expectedErrors: expectedErrorsForStandbyProbe(priorKind) } : undefined;
      let disabling = false;
      let previousRevision: number | undefined;
      let lastEnabled = enabledLocally;
      const assertScope = () => {
        assertCurrent();
        if (ports.publishKey(share.shareId) !== key) throw new ProviderShareScopeChangedError();
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const current = await ports.request<Pick<ShareAvailabilityPolicy, 'revision' | 'executors' | 'reshareExecutors'>
            & { reshareSupported?: true; hasReshareGrants?: boolean }>(share.shareId, 'policy', {}, probeOptions);
          assertScope();
          if (attempt > 0 && current.revision === previousRevision) {
            throw Object.assign(new Error('Standby policy conflict'), { statusCode: 409, code: 'CONFLICT' });
          }
          previousRevision = current.revision;
          const currentGroup = attempt === 0 ? group : ports.readGroup(share.providerId);
          const reshareSupported = current.reshareSupported === true;
          const currentEnabled = (!!currentGroup || reshareSupported) && enabledFor(share, currentGroup);
          lastEnabled = currentEnabled;
          if (!currentEnabled) {
            if (current.revision === 0 && current.executors.length === 0 && !current.hasReshareGrants && !current.reshareExecutors?.length) {
              clearStandbyPublishedPolicy(key);
              markStandbyDisabledConverged(key);
              standbyPublishBackoff.success(key);
              break;
            }
            disabling = true;
            clearStandbyPublishedPolicy(key);
            await ports.disable(share.shareId);
            assertScope();
            markStandbyDisabledConverged(key);
            standbyPublishBackoff.success(key);
            break;
          }
          const policy: ShareAvailabilityPolicy = { revision: 0, executors: [], members: [], allowFast: false, fastRevision: 0,
            blockedGuestDeviceIds: [...ports.settings().revokedControllers] };
          const source = (await ports.listProviders()).find(view => view.id === share.providerId);
          assertScope();
          if (!source || source.suspended) {
            disabling = true;
            clearStandbyPublishedPolicy(key);
            clearStandbyDisabledConvergence(key);
            await ports.disable(share.shareId);
            assertScope();
            standbyPublishBackoff.success(key);
            break;
          }
          const offered = new Set(Object.values(source.models).flatMap(rows => (rows ?? []).filter(model => !model.disabled).map(model => model.id)));
          const resolved = currentGroup ? await ports.resolveMembers(share.providerId, currentGroup) : [];
          assertScope();
          for (const row of resolved) {
            const member = row.member;
            if (member.kind === 'local' || member.paused || !member.agentDeviceId
              || ports.settings().disabledControlDeviceIds.includes(member.agentDeviceId)) continue;
            let deviceId = member.agentDeviceId;
            let reshare: ShareAvailabilityExecutor['reshare'];
            if (member.kind === 'share') {
              const shareId = providerShareIdOfAgentDeviceId(deviceId);
              if (!reshareSupported || !shareId || ports.agentNetShare(shareId)) continue;
              const upstream = ports.receivedLocalShare(shareId);
              if (!upstream || upstream.status !== 'active' || upstream.providerId !== member.providerId
                || upstream.shareId !== shareId || !upstream.hostDeviceId || !upstream.memberId
                || upstream.hostDeviceId === share.hostDeviceId || (member.hostDeviceId && member.hostDeviceId !== upstream.hostDeviceId)
                || ports.settings().disabledControlDeviceIds.includes(upstream.hostDeviceId)) continue;
              deviceId = upstream.hostDeviceId;
              reshare = { shareId, memberId: upstream.memberId };
            }
            if (row.state === 'offline') {
              const registered = (reshare ? current.reshareExecutors : current.executors)?.find(target =>
                target.deviceId === deviceId && target.providerId === member.providerId
                && target.reshare?.shareId === reshare?.shareId && target.reshare?.memberId === reshare?.memberId);
              if (registered) policy.executors.push({ ...registered, limit: member.limit });
              continue;
            }
            if (row.state !== 'ok' || !row.view?.connected || row.view.suspended || row.providerContinuity?.stale) continue;
            const models: Model[] = [];
            const effectiveView = remoteInvocationModels(row.view);
            for (const kind of ['claude-code', 'codex', 'pi'] as const) for (const model of effectiveView.models[kind] ?? []) {
              if (!model.disabled && model.availability !== 'requires_payment'
                && (!row.view.remoteModelIds || row.view.remoteModelIds.includes(model.id))) {
                const metadata = Object.fromEntries(MODEL_METADATA_FIELDS.flatMap(field => {
                  const value = model[field as keyof CatalogModel]; return value === undefined ? [] : [[field, value]];
                }));
                if (model.mode === 'image_generation' && isModelSelectableForNewRoute(model, { userProvider: effectiveView.source === 'user' })) {
                  metadata.mode = 'chat';
                }
                models.push({ kind, id: model.id, name: model.name, ...(Object.keys(metadata).length ? { metadata } : {}),
                  contextWindow: model.contextWindow, efforts: [...model.efforts], defaultEffort: model.defaultEffort });
              }
            }
            if (models.length) policy.executors.push({ deviceId, providerId: member.providerId, models, limit: member.limit,
              ...(reshare ? { reshare } : {}) });
          }
          const fast = ports.outgoingFastPolicy(share.providerId);
          policy.fastRevision = fast?.revision ?? 0;
          policy.allowFast = fast?.allowFast === true && currentGroup?.allowFast !== false;
          if (supportsSubscriptionFastPolicy(source) && !policy.allowFast) {
            policy.executors = policy.executors.map(executor => ({ ...executor,
              models: executor.models.map(model => ({ ...model,
                metadata: { ...model.metadata, supportsFastMode: false, supportsUltrafastMode: false },
              })),
            }));
          }
          policy.executors = consistentShareAvailabilityModels(policy.executors);
          const ids = [...new Set(policy.executors.flatMap(row => row.models.map(model => model.id)))];
          if (reshareSupported) {
            policy.reshareExecutors = policy.executors.filter(target => target.reshare);
            policy.executors = policy.executors.filter(target => !target.reshare);
            policy.reshareGrants = grantsFor(share, source, key);
          }
          policy.members = share.members.flatMap(member => {
            if (member.status !== 'active') return [];
            const joinedAt = Date.parse(member.joinedAt);
            if (!Number.isSafeInteger(joinedAt)) return [];
            if (!ports.memberGenerationReady(share, member.memberId, member.joinedAt)) return [];
            return [{
              memberId: member.memberId,
              joinedAt,
              models: ids.filter(id => offered.has(id) && ports.allowsDelegatedExecution(share.providerId, id, member.memberId)),
            }];
          });
          const fingerprint = JSON.stringify(policy);
          const cached = getStandbyPublishedPolicy(key);
          if (cached && cached.revision === current.revision && cached.fingerprint === fingerprint) {
            standbyPublishBackoff.success(key);
            break;
          }
          policy.revision = current.revision;
          if (policy.executors.length > 0 || policy.members.length > 0 || policy.reshareExecutors?.length || policy.reshareGrants?.length) {
            await ports.rememberShare(share.shareId, share.providerId);
            assertScope();
          }
          const published = await ports.request<{ revision?: unknown }>(share.shareId, 'publish', { policy }, probeOptions);
          assertScope();
          if (typeof published?.revision === 'number' && Number.isSafeInteger(published.revision)) {
            setStandbyPublishedPolicy(key, published.revision, fingerprint);
          } else {
            clearStandbyPublishedPolicy(key);
          }
          standbyPublishBackoff.success(key);
          break;
        } catch (error) {
          assertScope();
          const kind = (disabling && lastEnabled) ? null : classifyStandbySyncFailure(error);
          if (!disabling && kind === 'conflict' && attempt === 0 && previousRevision !== undefined) {
            clearStandbyPublishedPolicy(key);
            continue;
          }
          if (!kind) throw error;
          clearStandbyPublishedPolicy(key);
          if (isShareAvailabilityNotFoundError(error) && !lastEnabled) {
            markStandbyDisabledConverged(key);
            standbyPublishBackoff.success(key);
            ports.log.debug('shared standby policy absent while locally disabled', { kind });
            break;
          }
          const state = standbyPublishBackoff.fail(key, kind, { disabledRevocation: !lastEnabled });
          const details = { kind: state.kind, failures: state.failures, backoffMs: state.delayMs, error: String(error) };
          if (state.firstFailure) ports.log.warn('shared standby synchronization unavailable', details);
          else ports.log.debug('shared standby synchronization still unavailable', details);
          break;
        }
      }
    }
  }

  return shares => shares.length ? ports.withLock(() => publishUnlocked(shares)) : Promise.resolve();
}
