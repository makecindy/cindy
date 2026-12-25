import { pluginGroupDirectoryPorts, type PluginGroupLocalPorts } from './pluginGroupRuntime.js';
import { createLocalAgentLoadRegistry } from '../local-agent/load.js';
import { REMOTE_AGENT_CHANNEL, parseRemoteAgentCaps } from '@cindy/device-link';
import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage.js';
import type { ProviderView } from '@cindy/model-providers';
import { isMobilePlatform } from '../device-link/controllerPlatform.js';
import { readDeviceProviderCatalog, readDeviceProviderViews } from '../remote-agent/controller/deviceCatalog.js';
import { PLUGIN_ENGINES_INVOKE, PLUGIN_ENGINES_PUSH, parseOfferedPluginEngines } from '../../shared/pluginEngines.js';
import type { ProviderGroupBinding } from './bindings.js';
import type { ProviderGroupPersistedCooling } from './cooling.js';
import { createProviderGroupDirectory, type ProviderGroupDirectory, type ProviderGroupDirectoryDeps } from './directory.js';
import { createProviderGroupExternalLoad, type ProviderGroupExternalLoad } from './externalLoad.js';
import { createProviderGroupRemoteClient, type ProviderGroupRemoteClient } from './remoteClient.js';
import { createProviderGroupRouter, type ProviderGroupRouter } from './router.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../shared/providerGroup.js';
import { isSubscriptionProvider, parseSubscriptionPoolScheduling, type SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { providerWeeklyQuotaSource } from '../../shared/providerQuotaSource.js';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc.js';
import { isModelCatalogSourceChange } from '../../shared/controlledModelCatalog.js';
import { createProviderGroupUsageReader, providerGroupUsageMatches, providerGroupUsageSnapshot, providerGroupCodexUsageSnapshot, providerGroupCodexUsageFromReads, providerGroupShareQuotaFromInsights, providerGroupShareQuotaSnapshot, type ProviderGroupCodexUsageSnapshot } from './usage.js';
import { createLogger } from '../logger.js';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';

const log = createLogger('provider-group');

type RemoteBackgroundInvoke = typeof import('../device-link/index.js').remoteBackgroundInvoke;
type SubscriptionRuntime = typeof import('../subscription-accounts/runtime.js');
type ReceivedShares = typeof import('../device-link/providerShareGuest.js');

export interface ProviderGroupRuntimePorts {
  ownerKey(): string;
  isBoundaryPending(): boolean;
  onSubscriptionAccountsChanged: SubscriptionRuntime['onSubscriptionAccountsChanged'];
  onRemotePushChannel: typeof import('../device-link/index.js').onRemotePushChannel;
  remoteBackgroundInvoke: RemoteBackgroundInvoke;
  getRemoteLinkCloseEpoch(deviceId: string): number;
  readSubscriptionPoolUsage: SubscriptionRuntime['readSubscriptionPoolUsage'];
  readSubscriptionPoolScheduling: SubscriptionRuntime['readSubscriptionPoolScheduling'];
  readSubscriptionPoolModelAvailability: SubscriptionRuntime['readSubscriptionPoolModelAvailability'];
  getReceivedShares: ReceivedShares['getReceivedShares'];
  providerShareAccessEpoch: ReceivedShares['providerShareAccessEpoch'];
  receivedShareRemoved(shareId: string): boolean;
  captureCatalogAccess: NonNullable<ProviderGroupDirectoryDeps['captureCatalogAccess']> | null;
  listLocalProviders(): Promise<ProviderView[]>;
  pluginGroups: PluginGroupLocalPorts | null;
  localDeviceName(): string;
  localAppVersion(): string;
  listDevices: ProviderGroupDirectoryDeps['listDevices'];
  deviceLinkEndpoint(): string | undefined;
  prepareGroup: typeof import('../subscription-accounts/openAiPoolMerge.js').prepareLegacyOpenAiPool;
  readGroup(providerId: string): ProviderGroupConfig | null;
  listBindings(): Record<string, ProviderGroupBinding>;
  readCooling(): ProviderGroupPersistedCooling;
  writeCooling(value: ProviderGroupPersistedCooling): void;
  captureShareRecovery?(): (agentDeviceIds: readonly string[]) => Promise<void>;
}

export interface ProviderGroupOwnerScope {
  router: ProviderGroupRouter;
  externalLoad: ProviderGroupExternalLoad;
  isCurrent(): boolean;
}

export interface ProviderGroupRuntime {
  directory: ProviderGroupDirectory;
  router: ProviderGroupRouter;
  ownerScope(): ProviderGroupOwnerScope;
  applicationLoad(): ReturnType<typeof createLocalAgentLoadRegistry>;
  setApplicationLoadListener(listener: (sessionId: string) => void): void;
  setTurnProbe(probe: (sessionId: string) => boolean): void;
  setLocalLoad(probe: (() => Promise<ReadonlyMap<string, number>>) | null): void;
  setClaudeUsageReader(reader: ((providerId: string, options?: { fresh?: boolean }) => Promise<ClaudeSubscriptionUsageSnapshot | null>) | null): void;
  setShareQuotaReader(reader: ((shareId: string) => Promise<unknown>) | null): void;
  setCodexUsageReader(reader: ((providerId: string) => Promise<unknown>) | null,
    rateLimits?: ((providerId: string) => Promise<unknown>) | null): void;
  readRunningTurnsByProvider(): Promise<ReadonlyMap<string, number> | null>;
  remoteClient(): ProviderGroupRemoteClient;
}

export function createProviderGroupRuntime(ports: ProviderGroupRuntimePorts): ProviderGroupRuntime {
  interface OwnerRuntime {
    owner: string;
    directory: ReturnType<typeof createProviderGroupDirectory>;
    router: ReturnType<typeof createProviderGroupRouter>;
    externalLoad: ProviderGroupExternalLoad;
    applicationLoad: ReturnType<typeof createLocalAgentLoadRegistry>;
    accountsChanged(deviceId: string, providerId?: SubscriptionProvider, change?: unknown): void;
  }

  let current: OwnerRuntime | null = null;
  let accountPushSubscribed = false;
  let applicationLoadListener: ((sessionId: string) => void) | null = null;
  let isTurnRunning: (sessionId: string) => boolean = () => false;
  let localLoad: (() => Promise<ReadonlyMap<string, number>>) | null = null;
  let claudeUsageReader: ((providerId: string, options?: { fresh?: boolean }) => Promise<ClaudeSubscriptionUsageSnapshot | null>) | null = null;
  let codexUsageReader: ((providerId: string) => Promise<unknown>) | null = null;
  let codexRateLimitsReader: ((providerId: string) => Promise<unknown>) | null = null;
  let shareQuotaReader: ((shareId: string) => Promise<unknown>) | null = null;
  let remoteClient: ProviderGroupRemoteClient | null = null;

  async function readProviderRunningTurnsByProvider(): Promise<ReadonlyMap<string, number> | null> {
    if (!localLoad) return null;
    try {
      return await localLoad();
    } catch {
      return null;
    }
  }

  function runtimeForActiveOwner(): OwnerRuntime {
    if (!accountPushSubscribed) {
      accountPushSubscribed = true;
      ports.onSubscriptionAccountsChanged((providerId, _resetAccountId, change) => {
        if (current?.owner === ports.ownerKey()) current.accountsChanged('', providerId, change);
      });
      ports.onRemotePushChannel((deviceId, channel, payload) => {
        if (current?.owner !== ports.ownerKey()) return;
        if (channel === PLUGIN_ENGINES_PUSH.CHANGED) {
          current.directory.invalidatePluginGroups(deviceId);
          return;
        }
        if (channel === DEVICE_LINK_PUSH.ACCESS_REVOKED || isModelCatalogSourceChange(channel)) {
          current.directory.invalidate(deviceId);
          return;
        }
        if (channel !== 'subscription-accounts:changed') return;
        const event = payload && typeof payload === 'object' ? payload as { providerId?: unknown; change?: unknown } : null;
        current.accountsChanged(deviceId, isSubscriptionProvider(event?.providerId) ? event.providerId : undefined, event?.change);
      });
    }
    const owner = ports.ownerKey();
    if (current?.owner === owner) return current;
    type PoolQuota = Awaited<ReturnType<ProviderGroupRuntimePorts['readSubscriptionPoolUsage']>>;
    const isCurrent = () => !ports.isBoundaryPending() && ports.ownerKey() === owner && current?.directory === directory;
    const captureCurrent = (member: { agentDeviceId?: string | null; providerId?: string }) => {
      const deviceId = member.agentDeviceId;
      const epoch = deviceId ? ports.getRemoteLinkCloseEpoch(deviceId) : 0;
      const identity = member.providerId ? poolProviders.get(deviceId ?? '')?.get(member.providerId)?.identity : undefined;
      return () => isCurrent() && identity?.valid !== false && (!deviceId || ports.getRemoteLinkCloseEpoch(deviceId) === epoch);
    };
    const poolProviders = new Map<string, Map<string, {
      pooled: boolean; family: SubscriptionProvider | null; identity: { valid: boolean };
    }>>();
    const rememberPools = (deviceId: string, providers: ProviderView[]) => {
      if (!isCurrent()) return [];
      const previous = poolProviders.get(deviceId);
      const ids = new Set(providers.filter(provider => provider.connected && !provider.suspended).map(provider => provider.id));
      for (const [id, metadata] of previous ?? []) if (!ids.has(id)) metadata.identity.valid = false;
      poolProviders.set(deviceId, new Map(providers.map(provider => {
        const source = providerWeeklyQuotaSource(provider);
        const previousIdentity = previous?.get(provider.id)?.identity;
        return [provider.id, { pooled: !!(provider.subscriptionPool || provider.subscriptionAccountPool),
          family: provider.subscriptionAccountPool ?? provider.subscriptionPool
            ?? (source === 'codex' ? 'openai' : source === 'claude' ? 'anthropic' : null),
          identity: previousIdentity?.valid ? previousIdentity
            : { valid: provider.connected && !provider.suspended } }];
      })));
      return providers;
    };
    const hasPool = (providerId: string, deviceId = '') =>
      isSubscriptionProvider(providerId) || poolProviders.get(deviceId)?.get(providerId)?.pooled === true;
    const poolScheduling = new Map<string, () => boolean>();
    const poolQuotaReads = new Map<string, { at: number; pending: boolean; result: Promise<unknown>; current: () => boolean }>();
    function readPoolRequest<T>(deviceId: string, providerId: string, model: string | undefined,
      request: () => Promise<T>): Promise<T | null> {
      const key = JSON.stringify([deviceId, providerId, model]);
      const cached = poolQuotaReads.get(key);
      if (cached?.current() && (cached.pending || (model === undefined && Date.now() - cached.at < 30_000)))
        return cached.result as Promise<T | null>;
      const current = captureCurrent({ agentDeviceId: deviceId, providerId });
      const entry = { at: Date.now(), pending: true, result: null! as Promise<T | null>, current };
      entry.result = Promise.resolve().then(() => isCurrent() ? request() : null).catch(() => null).then(result => {
        if (!current() || poolQuotaReads.get(key) !== entry) return null;
        return result;
      }).finally(() => {
        entry.pending = false;
        if (model !== undefined && poolQuotaReads.get(key) === entry) poolQuotaReads.delete(key);
      });
      poolQuotaReads.set(key, entry);
      return entry.result;
    }
    const readPoolQuota = async (providerId: string, deviceId?: string, fresh?: boolean): Promise<PoolQuota> => {
      if (!hasPool(providerId, deviceId)) return undefined;
      if (!deviceId) return ports.readSubscriptionPoolUsage(providerId);
      if (fresh) poolQuotaReads.delete(JSON.stringify([deviceId, providerId, undefined]));
      return readPoolRequest(deviceId, providerId, undefined, async (): Promise<PoolQuota> => {
        const current = captureCurrent({ agentDeviceId: deviceId, providerId });
        const result = await ports.remoteBackgroundInvoke(deviceId, 'maker:subscription-pool:quota', [providerId], {
          preSend: () => { if (!isCurrent()) throw new Error('provider group account changed'); },
        }).catch(() => null);
        const raw = result?.ok ? result.result as { providerId?: string; pooled?: boolean; usage?: Record<string, unknown> | null; schedulingVersion?: unknown } : null;
        if (raw?.providerId !== providerId || raw.pooled !== true) return undefined;
        if (current()) {
          const key = JSON.stringify([deviceId, providerId]);
          if (raw.schedulingVersion === 1) poolScheduling.set(key, current);
          else poolScheduling.delete(key);
        }
        return raw.usage ? {
          claudeUsage: providerGroupUsageSnapshot(raw.usage.claudeUsage, Date.now()),
          codexUsage: providerGroupCodexUsageSnapshot(raw.usage.codexUsage),
        } : null;
      });
    };
    const usage = createProviderGroupUsageReader({
      parseSnapshot: providerGroupUsageSnapshot,
      cacheLocal: true,
      readLocal: async (providerId, options) => {
        const pooled = await readPoolQuota(providerId, undefined, options?.fresh);
        if (pooled !== undefined) return pooled?.claudeUsage ?? null;
        if (options?.fresh) return claudeUsageReader?.(providerId, { fresh: true }) ?? null;
        return claudeUsageReader?.(providerId) ?? null;
      },
      readRemote: async (deviceId, providerId, options) => {
        const pooled = await readPoolQuota(providerId, deviceId, options?.fresh);
        if (pooled !== undefined) return pooled?.claudeUsage ?? null;
        const result = await ports.remoteBackgroundInvoke(deviceId, 'maker:usage:claude-subscription',
          [providerId, ...(options?.fresh ? [true] : [])], {
          preSend: () => {
            if (ports.ownerKey() !== owner) throw new Error('provider group account changed');
          },
        });
        if (!result.ok) return null;
        const raw = result.result;
        if (!raw || typeof raw !== 'object') return null;
        const echoedProvider = (raw as { providerId?: unknown }).providerId;
        if (echoedProvider !== undefined ? echoedProvider !== providerId : providerId !== 'anthropic') return null;
        return raw;
      },
      isCurrent,
      captureCurrent,
      now: () => Date.now(),
    });
    const readRemoteCodexUsage = async (deviceId: string, providerId: string, channel: string, args: unknown[]) => {
      const pooled = await readPoolQuota(providerId, deviceId);
      if (pooled !== undefined) return channel === 'maker:usage:account' ? pooled?.codexUsage ?? null : null;
      const result = await ports.remoteBackgroundInvoke(deviceId, channel, args, {
        preSend: () => {
          if (ports.ownerKey() !== owner) throw new Error('provider group account changed');
        },
      });
      if (!result.ok) return null;
      const raw = result.result;
      if (!raw || typeof raw !== 'object') return null;
      const echoedProvider = (raw as { providerId?: unknown }).providerId;
      if (echoedProvider !== undefined ? echoedProvider !== providerId : providerId !== 'openai') return null;
      return raw;
    };
    const codexUsage = createProviderGroupUsageReader({
      parseSnapshot: providerGroupCodexUsageSnapshot,
      cacheLocal: true,
      readLocal: async (providerId) => {
        const pooled = await readPoolQuota(providerId);
        return pooled !== undefined ? pooled?.codexUsage ?? null : codexUsageReader?.(providerId) ?? null;
      },
      readRemote: (deviceId, providerId) => readRemoteCodexUsage(deviceId, providerId, 'maker:usage:account', ['codex', providerId]),
      isCurrent,
      captureCurrent,
      now: () => Date.now(),
    });
    const codexLimits = createProviderGroupUsageReader({
      parseSnapshot: providerGroupCodexUsageSnapshot,
      cacheLocal: true,
      readLocal: async (providerId) => {
        const pooled = await readPoolQuota(providerId);
        return pooled !== undefined ? pooled?.codexUsage ?? null : providerGroupCodexUsageFromReads(null, await codexRateLimitsReader?.(providerId), Date.now());
      },
      readRemote: async (deviceId, providerId) => providerGroupCodexUsageFromReads(null,
        await readRemoteCodexUsage(deviceId, providerId, 'maker:usage:codex-rate-limits', [providerId]), Date.now()),
      isCurrent,
      captureCurrent,
      now: () => Date.now(),
    });
    const receivedShare = (shareId: string) => ports.getReceivedShares().find((share) => share.shareId === shareId);
    const shareQuota = createProviderGroupUsageReader({
      parseSnapshot: providerGroupShareQuotaSnapshot,
      readShares: true,
      readLocal: async () => null,
      readRemote: async (agentDeviceId) => {
        const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
        const share = shareId ? receivedShare(shareId) : undefined;
        if (!share || share.status !== 'active' || !share.hostOnline || !share.hostCapable || !shareQuotaReader) return null;
        const providerKind = share.providerId === 'anthropic' || share.providerId.startsWith('anthropic-sub-')
          ? 'claude'
          : share.providerId === 'openai' || share.providerId.startsWith('openai-sub-')
            ? 'openai'
            : undefined;
        return providerGroupShareQuotaFromInsights(await shareQuotaReader(share.shareId), Date.now(),
          providerKind ? { providerKind } : undefined);
      },
      isCurrent,
      captureCurrent: (member) => {
        const shareId = providerShareIdOfAgentDeviceId(member.agentDeviceId);
        const share = shareId ? JSON.stringify(receivedShare(shareId) ?? null) : null;
        const epoch = shareId ? ports.providerShareAccessEpoch(shareId) : 0;
        return () => isCurrent() && shareId !== null && ports.providerShareAccessEpoch(shareId) === epoch
          && JSON.stringify(receivedShare(shareId) ?? null) === share;
      },
      now: () => Date.now(),
    });
    const refreshMemberUsage = async (member: ProviderGroupMember) => {
      if (member.kind === 'share') await shareQuota.refresh(member);
      else await usage.refresh(member);
    };
    const mergeCodexUsage = (account: ProviderGroupCodexUsageSnapshot | null, limits: ProviderGroupCodexUsageSnapshot | null) => {
      if (!isCurrent()) return null;
      return providerGroupCodexUsageSnapshot({
        appServerBuckets: limits?.appServerBuckets ?? account?.appServerBuckets,
        webSnapshot: account?.webSnapshot,
        nativeAccountPool: account?.nativeAccountPool || limits?.nativeAccountPool,
      });
    };
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => rememberPools('', await ports.listLocalProviders()),
      pluginGroups: pluginGroupDirectoryPorts(ports, isCurrent),
      localDeviceName: () => ports.localDeviceName(),
      localAppVersion: () => ports.localAppVersion(),
      listDevices: () => ports.listDevices(),
      captureCatalogAccess: ports.captureCatalogAccess ?? undefined,
      readDeviceProviders: async (agentDeviceId, options) => rememberPools(agentDeviceId,
        await readDeviceProviderViews(ports.remoteBackgroundInvoke, agentDeviceId,
          { groupMember: true, live: options?.live, ownFreshness: true })),
      readDeviceProviderCatalog: async (agentDeviceId, options) => {
        const catalog = await readDeviceProviderCatalog(ports.remoteBackgroundInvoke, agentDeviceId,
          { groupMember: true, live: options?.live, ownFreshness: true });
        rememberPools(agentDeviceId, catalog.views);
        return catalog;
      },
      readDevicePluginEngines: async (agentDeviceId, options) => {
        const reply = await ports.remoteBackgroundInvoke(
          agentDeviceId,
          PLUGIN_ENGINES_INVOKE.LIST,
          [],
          options?.live ? { liveProviderMetadata: true } : undefined,
        );
        if (!reply.ok) {
          throw Object.assign(new Error(reply.error?.message ?? 'plugin engines unavailable'), { code: reply.error?.code });
        }
        return parseOfferedPluginEngines(reply.result);
      },
      receivedShareRemoved: (shareId) => ports.receivedShareRemoved(shareId),
      listReceivedShares: (options) => ports.getReceivedShares(options?.retainUnavailable ? { retainUnavailable: true } : undefined),
      isMobilePlatform: (platform) => isMobilePlatform(platform),
      captureCandidateScope: () => {
        const endpoint = ports.deviceLinkEndpoint();
        return () => isCurrent() && ports.deviceLinkEndpoint() === endpoint;
      },
      captureLinkCloseEpoch: (agentDeviceId) => {
        if (isProviderShareAgentDeviceId(agentDeviceId)) return () => false;
        const epoch = ports.getRemoteLinkCloseEpoch(agentDeviceId);
        return () => ports.getRemoteLinkCloseEpoch(agentDeviceId) === epoch;
      },
      onCandidateReadFailed: (agentDeviceId, error) => {
        const row = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
        const code = typeof row.code === 'string' && row.code !== 'IPC_ERROR' ? row.code
          : typeof row.message === 'string' ? /^\[([A-Z0-9_]+)\]/.exec(row.message)?.[1] ?? 'unknown' : 'unknown';
        log.warn('add-computer list left out a computer it could not read', { device: agentDeviceId.slice(0, 8), code });
      },
      localRunning: async (providerId) => (await readProviderRunningTurnsByProvider())?.get(providerId) ?? null,
      readClaudeUsage: (member) => usage.read(member),
      readCodexUsage: async (member) => {
        const current = captureCurrent(member);
        const [account, limits] = await Promise.all([codexUsage.read(member), codexLimits.read(member)]);
        return current() ? mergeCodexUsage(account, limits) : null;
      },
      peekCodexUsage: (member) => mergeCodexUsage(codexUsage.peek(member), codexLimits.peek(member)),
      readShareQuota: (member) => shareQuota.read(member),
      invalidateUsage: (scope) => {
        if (!scope?.preservePending) router.invalidatePreviewSchedules(scope);
        if (!scope?.preservePending) for (const key of poolScheduling.keys())
          if (providerGroupUsageMatches(key, scope)) poolScheduling.delete(key);
        if (!scope?.preservePending) {
          for (const [deviceId, providers] of poolProviders) for (const [providerId, metadata] of providers) {
            if (!providerGroupUsageMatches(JSON.stringify([deviceId, providerId]), scope)) continue;
            metadata.identity.valid = false;
            metadata.identity = { valid: true };
          }
        }
        for (const [key, entry] of poolQuotaReads) {
          if (!providerGroupUsageMatches(key, scope)) continue;
          if (scope?.preservePending && entry.pending) entry.at = -Infinity;
          else poolQuotaReads.delete(key);
        }
        usage.invalidate(scope); codexUsage.invalidate(scope); codexLimits.invalidate(scope); shareQuota.invalidate(scope);
      },
      now: () => Date.now(),
      mono: () => performance.now(),
    });
    const externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
    const applicationLoad = createLocalAgentLoadRegistry();
    const router = createProviderGroupRouter({
      prepareGroup: (...args) => ports.prepareGroup(...args),
      directory,
      readPoolScheduling: async (member, model, options) => {
        if (!isCurrent() || !hasPool(member.providerId, member.agentDeviceId ?? '') || member.kind === 'share') return null;
        const route = JSON.stringify(['scheduling-v1', model, options.remote, options.ownComputer === true, options.capability, options.reservePercent]);
        return readPoolRequest(member.agentDeviceId ?? '', member.providerId, route, async () => {
          if (member.kind === 'local') return ports.readSubscriptionPoolScheduling(member.providerId, model, options);
          if (!member.agentDeviceId) return null;
          if (poolScheduling.get(JSON.stringify([member.agentDeviceId, member.providerId]))?.() !== true) return null;
          const result = await ports.remoteBackgroundInvoke(member.agentDeviceId, 'maker:subscription-pool:quota',
            [member.providerId, model, { scheduling: 1, ownComputer: options.ownComputer === true,
              ...(options.capability ? { capability: options.capability } : {}),
              ...(options.reservePercent ? { reservePercent: options.reservePercent } : {}) }], {
              preSend: () => { if (!isCurrent()) throw new Error('provider group account changed'); },
            });
          if (!isCurrent() || !result.ok) return null;
          const raw = result.result as { providerId?: unknown; model?: unknown; scheduling?: unknown } | null;
          return raw?.providerId === member.providerId && raw.model === model
            ? parseSubscriptionPoolScheduling(raw.scheduling) : null;
        });
      },
      refreshMemberUsage: (member) => refreshMemberUsage(member),
      readPoolModelAvailability: async (member, model, options) => {
        if (!isCurrent() || !hasPool(member.providerId, member.agentDeviceId ?? '') || member.kind === 'share') return null;
        const route = JSON.stringify([model, options.remote, options.ownComputer === true]);
        return readPoolRequest(member.agentDeviceId ?? '', member.providerId, route, async () => {
          if (member.kind === 'local') return ports.readSubscriptionPoolModelAvailability(member.providerId, model, options);
          if (!member.agentDeviceId) return null;
          const result = await ports.remoteBackgroundInvoke(member.agentDeviceId, 'maker:subscription-pool:quota', [member.providerId, model], {
            preSend: () => { if (!isCurrent()) throw new Error('provider group account changed'); },
          });
          if (!isCurrent() || !result.ok) return null;
          const raw = result.result as { providerId?: unknown; model?: unknown; available?: unknown } | null;
          return raw?.providerId === member.providerId && raw.model === model && typeof raw.available === 'boolean'
            ? raw.available : null;
        });
      },
      readCaps: async (member) => {
        if (ports.ownerKey() !== owner) throw new Error('The account changed');
        const reply = await ports.remoteBackgroundInvoke(member.agentDeviceId!, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }]);
        if (ports.ownerKey() !== owner) throw new Error('The account changed');
        if (!reply.ok) throw new Error('Could not read computer capabilities');
        return parseRemoteAgentCaps(reply.result);
      },
      readGroup: providerId => ports.readGroup(providerId),
      listBindings: () => ({ ...ports.listBindings(), ...Object.fromEntries(
        Object.entries(applicationLoad.bindings()).filter(([, binding]) => !binding.groupDeviceId),
      ) }),
      isTurnRunning: (sessionId) => applicationLoad.isTurnRunning(sessionId) || isTurnRunning(sessionId),
      externalRunning: (providerId, memberKey) => externalLoad.running(providerId, memberKey),
      externalPending: (providerId, memberKey) => externalLoad.pending(providerId, memberKey),
      externalResident: (providerId, memberKey) => externalLoad.idleRelays(providerId, memberKey),
      coolingStore: {
        read: () => ports.readCooling(),
        write: (value) => {
          if (ports.ownerKey() === owner) ports.writeCooling(value);
        },
      },
      now: () => Date.now(),
    });
    applicationLoad.subscribe((id) => {
      if (ports.ownerKey() === owner) applicationLoadListener?.(id);
    });
    const accountsChanged: OwnerRuntime['accountsChanged'] = (deviceId, providerId, change) => {
      const providerIds = providerId === undefined ? undefined : [providerId,
        ...[...poolProviders.get(deviceId) ?? []].filter(([, metadata]) => metadata.family === providerId).map(([id]) => id)];
      directory.invalidate(deviceId, { providerIds: change === 'load' && providerId ? [] : providerIds,
        preservePending: providerId !== undefined && (change === 'usage' || change === 'load') });
    };
    current = { owner, directory, router, externalLoad, applicationLoad, accountsChanged };
    return current;
  }

  const directoryFacade: ProviderGroupDirectory = {
    resolveMembers: (providerId, config, options) => runtimeForActiveOwner().directory.resolveMembers(providerId, config, options),
    listCandidates: (providerId, config, options) => runtimeForActiveOwner().directory.listCandidates(providerId, config, options),
    readDeviceCatalog: (agentDeviceId) => runtimeForActiveOwner().directory.readDeviceCatalog(agentDeviceId),
    readDeviceCatalogState: (agentDeviceId) => runtimeForActiveOwner().directory.readDeviceCatalogState!(agentDeviceId),
    probe: (agentDeviceId, providerId, options) => runtimeForActiveOwner().directory.probe(agentDeviceId, providerId, options),
    memberLabel: (member) => runtimeForActiveOwner().directory.memberLabel(member),
    offlineForMs: async (agentDeviceId) => (await runtimeForActiveOwner().directory.offlineForMs?.(agentDeviceId)) ?? null,
    invalidate: (agentDeviceId, options) => runtimeForActiveOwner().directory.invalidate(agentDeviceId, options),
  };


  const routerFacade: ProviderGroupRouter = {
    pick: (input) => runtimeForActiveOwner().router.pick(input),
    rebalanceCandidates: (input, resolved) => runtimeForActiveOwner().router.rebalanceCandidates(input, resolved),
    view: async (providerId, options) => {
      const runtime = runtimeForActiveOwner();
      const view = await runtime.router.view(providerId, options);
      return ports.ownerKey() === runtime.owner ? view : { providerId, config: null, members: [] };
    },
    memberViews: (providerId) => {
      const runtime = runtimeForActiveOwner();
      return new Map([...runtime.router.memberViews(providerId)].map(([key, read]) => [key, async () => {
        if (ports.ownerKey() !== runtime.owner) return { providerId, config: null, members: [] };
        const view = await read();
        return ports.ownerKey() === runtime.owner ? view : { providerId, config: null, members: [] };
      }]));
    },
    running: (providerId, memberKey) => runtimeForActiveOwner().router.running(providerId, memberKey),
    markCooling: (providerId, memberKey, until, model) => runtimeForActiveOwner().router.markCooling(providerId, memberKey, until, model),
    coolingUntil: (providerId, memberKey, model) => runtimeForActiveOwner().router.coolingUntil(providerId, memberKey, model),
    markTried: (sessionId, memberKey) => runtimeForActiveOwner().router.markTried(sessionId, memberKey),
    triedThisTurn: (sessionId) => runtimeForActiveOwner().router.triedThisTurn(sessionId),
    resetTurn: (sessionId) => runtimeForActiveOwner().router.resetTurn(sessionId),
  };

  function ownerScope(): ProviderGroupOwnerScope {
    const runtime = runtimeForActiveOwner();
    return {
      router: runtime.router,
      externalLoad: runtime.externalLoad,
      isCurrent: () => !ports.isBoundaryPending() && ports.ownerKey() === runtime.owner && current === runtime,
    };
  }

  return {
    directory: directoryFacade,
    router: routerFacade,
    ownerScope,
    applicationLoad: () => runtimeForActiveOwner().applicationLoad,
    setApplicationLoadListener: (listener) => { applicationLoadListener = listener; },
    setTurnProbe: (probe) => { isTurnRunning = probe; },
    setLocalLoad: (probe) => { localLoad = probe; },
    setClaudeUsageReader: (reader) => { claudeUsageReader = reader; },
    setShareQuotaReader: (reader) => { shareQuotaReader = reader; },
    setCodexUsageReader: (reader, rateLimits = null) => {
      codexUsageReader = reader;
      codexRateLimitsReader = rateLimits;
    },
    readRunningTurnsByProvider: readProviderRunningTurnsByProvider,
    remoteClient: () => {
      remoteClient ??= createProviderGroupRemoteClient(ports.remoteBackgroundInvoke,
        ports.captureShareRecovery ? { captureShareRecovery: () => ports.captureShareRecovery!() } : {});
      return remoteClient;
    },
  };

}
