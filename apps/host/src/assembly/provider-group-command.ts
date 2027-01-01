import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { parseRemoteAgentCaps, type RemoteAgentFastPolicy } from '@cindy/device-link';
import { supportsSubscriptionFastPolicy } from '@cindy/model-providers';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { PROVIDER_GROUP_IPC } from '../../../desktop/src/shared/providerGroup.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { groupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { createGroupFastPolicySync, type GroupFastPolicySyncPorts } from '../../../desktop/src/main/provider-group/fastPolicySyncCore.js';
import { captureProviderManagementScope } from '../../../desktop/src/main/provider-group/managementScope.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createProviderGroupCommandCore, type ProviderGroupCommandPorts } from '../agent/wave4/providerGroup/commandCore.js';
import type { ProviderGroupInboundFastPolicyPorts } from '../agent/wave4/providerGroup/inboundFastPolicyCore.js';
import type { createHostOpenAiAccountSources } from '../agent/wave4/providerGroup/openAiAccountSourcesCore.js';
import type { ProviderGroupHostQuotaRefresh } from '../agent/wave4/providerGroup/quotaRefreshCore.js';
import type { ProviderGroupHostRebalance } from '../agent/wave4/providerGroup/rebalanceCore.js';
import { createProviderGroupHostReadDeps, type ProviderGroupHostReadDeps } from '../ipc-bindings/provider-group.js';
import type { createHostGroupStorage } from './provider-group-storage.js';
import {
  boundedProviderGroupSource, PROVIDER_GROUP_REAL_TIMERS, PROVIDER_GROUP_SOURCE_BOUNDS, type ProviderGroupBoundTimers,
} from '../agent/wave4/providerGroup/boundedSourceCore.js';

type Ports = ProviderGroupCommandPorts;
type Config = Ports['config'];

export interface HostProviderGroupCutoverPorts {
  reshare: Config['reshare'];
  notifyShareCatalogChanged: Config['notifyShareCatalogChanged'];
  remote: Ports['remote'];
}

export interface HostProviderGroupCommandSources {
  profileDir: string;
  readonly boundTimers?: ProviderGroupBoundTimers;
  storage: ReturnType<typeof createHostGroupStorage>;
  runtime: ProviderGroupHostReadDeps['runtime'];
  reads: Omit<ProviderGroupHostReadDeps, 'groups' | 'runtime'>;
  accounts: ReturnType<typeof createHostOpenAiAccountSources>;
  admission: Config['admission'];
  assertWritable(): void;
  isHeldForDesktop(): boolean;
  profileHoldGeneration(): number;
  captureDocument: Ports['captureDocument'];
  publish(channel: string, payload: unknown, ownerStamp: HostIpcOwnerStamp): void;
  tapBroadcast(channel: string, payload: unknown, ownerStamp: HostIpcOwnerStamp): void;
  invokeRemoteAgent: GroupFastPolicySyncPorts['invoke'];
  selfDeviceId(): string | null;
  notifyFastPolicyChanged(): Promise<unknown>;
  shareChanged?(providerId: string): void;
  rebalance: Pick<ProviderGroupHostRebalance, 'suggestion' | 'decision' | 'preference'>;
  quota: ProviderGroupHostQuotaRefresh;
  cutover: HostProviderGroupCutoverPorts;
}

const eligible = (group: string) => supportsSubscriptionFastPolicy(getActiveCatalog().providers.find(provider => provider.id === group));

export function createHostGroupFastPolicy(sources: Pick<HostProviderGroupCommandSources,
  'storage' | 'invokeRemoteAgent' | 'selfDeviceId' | 'notifyFastPolicyChanged' | 'assertWritable' | 'isHeldForDesktop' | 'profileHoldGeneration'
  | 'boundTimers'>) {
  const { groups } = sources.storage;
  const timers = sources.boundTimers ?? PROVIDER_GROUP_REAL_TIMERS;
  const writing = new Set<Promise<unknown>>();
  function withWriter<T>(task: () => Promise<T>): Promise<T> {
    const work = sources.storage.withWriter(task);
    const settled: Promise<unknown> = work.catch(() => {}).finally(() => { writing.delete(settled); });
    writing.add(settled);
    return work;
  }
  const refused = (): never => throwIpcError('PRECONDITION_FAILED', 'Host provider group writer unavailable');
  function captureScope() {
    const scope = captureProviderManagementScope();
    const writer = sources.storage.writer() ?? refused();
    const generation = sources.profileHoldGeneration();
    const assertCurrent = () => {
      scope();
      writer.assertCurrent();
      sources.assertWritable();
      if (sources.isHeldForDesktop() || sources.profileHoldGeneration() !== generation) refused();
    };
    assertCurrent();
    return assertCurrent;
  }
  const store: GroupFastPolicySyncPorts['store'] = {
    outgoing: () => groupFastPolicyStore.outgoing(),
    prepare: (...args) => withWriter(() => groupFastPolicyStore.prepare(...args)),
    acknowledge: (...args) => withWriter(() => groupFastPolicyStore.acknowledge(...args)),
  };
  const selfDevice = () => sources.selfDeviceId()
    ?? throwIpcError('PRECONDITION_FAILED', '[REMOTE_AGENT_UNAVAILABLE] Computer identity is not ready');
  async function accept(origin: string, command: RemoteAgentFastPolicy, self: string, check: () => void) {
    const scope = captureScope();
    const assertCurrent = () => { scope(); check(); };
    const result = await withWriter(() => groupFastPolicyStore.receive(origin, command, self, assertCurrent, undefined, false, origin === self));
    await sources.notifyFastPolicyChanged();
    assertCurrent();
    return { revision: result.revision, allowFast: result.allowFast };
  }
  const receiveLocal = async (command: RemoteAgentFastPolicy, check: () => void) => {
    const self = selfDevice();
    return accept(self, command, self, check);
  };
  async function receive(origin: string, command: RemoteAgentFastPolicy) {
    if (command.binding?.providerShareGuest) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] This computer cannot run shared tasks directly yet');
    }
    return accept(origin, command, selfDevice(), () => {});
  }
  async function forget(hostSessionIds: readonly string[]): Promise<void> {
    const assertCurrent = captureScope();
    await withWriter(() => groupFastPolicyStore.forgetSessions(hostSessionIds, assertCurrent));
  }
  const sync = createGroupFastPolicySync({
    store, eligible, ownerKey: activeOwnerScopeKey, captureScope,
    readGroup: id => groups.readProviderGroup(id), listGroups: () => groups.listProviderGroups(),
    invoke: sources.invokeRemoteAgent, receiveLocal, notify: sources.notifyFastPolicyChanged,
  });
  const bind: ProviderGroupInboundFastPolicyPorts = {
    eligible,
    readGroup: id => groups.readProviderGroup(id),
    selfDeviceId: () => sources.selfDeviceId(),
    store: {
      prepare: (...args) => withWriter(() => groupFastPolicyStore.prepare(...args)),
      receive: (...args) => withWriter(() => groupFastPolicyStore.receive(...args)),
      acknowledge: (...args) => withWriter(() => groupFastPolicyStore.acknowledge(...args)),
    },
    send: (device, command, assertCurrent, background) => boundedProviderGroupSource({ name: 'Fast policy send',
      ms: PROVIDER_GROUP_SOURCE_BOUNDS.fastPolicyMs, timers, check: assertCurrent },
    () => sync.send(device, command, assertCurrent, background)),
    async peerCachesPolicy(device, assertCurrent) {
      const caps = await boundedProviderGroupSource({ name: 'Fast policy capability check',
        ms: PROVIDER_GROUP_SOURCE_BOUNDS.fastPolicyMs, timers, check: assertCurrent },
      () => sources.invokeRemoteAgent(device, { op: 'caps' }));
      assertCurrent();
      return caps.ok && parseRemoteAgentCaps(caps.result).subscriptionFastPolicyCache === true;
    },
    notify: async () => { await sources.notifyFastPolicyChanged(); },
  };
  return Object.assign(sync, {
    bind, receive, forget,
    async settled() { while (writing.size) await Promise.all([...writing]); },
  });
}

export function createHostProviderGroupCommand(sources: HostProviderGroupCommandSources) {
  const { storage, cutover } = sources;
  const reads = createProviderGroupHostReadDeps({ ...sources.reads, groups: storage.groups, runtime: sources.runtime });
  const fastPolicy = createHostGroupFastPolicy(sources);
  const changed = (providerId: string) => {
    const stamp = getActiveDataOwnerPushStamp();
    const fast = eligible(providerId);
    cutover.reshare.kick('group');
    if (fast) cutover.notifyShareCatalogChanged(providerId);
    sources.publish(PROVIDER_GROUP_IPC.CHANGED, { providerId }, stamp);
    if (fast) sources.publish(MAKER_PUSH.PROVIDER_CHANGED, {}, stamp);
    sources.tapBroadcast(PROVIDER_GROUP_IPC.CHANGED, { refreshProviders: true }, stamp);
  };
  const ports: Ports = {
    captureDocument: sources.captureDocument,
    writer: storage.writer,
    keyChecks: () => sources.accounts.keyChecks(),
    fastPolicy: fastPolicy.bind,
    reads: {
      router: reads.router, directory: reads.directory, sessionGroup: reads.sessionGroup,
      rebalanceSuggestion: sessionId => sources.rebalance.suggestion(sessionId), accountResult: row => sources.accounts.accountResult(row),
    },
    config: {
      profileDir: sources.profileDir, groups: storage.groups, bindings: storage.bindings,
      withAvailabilityPolicyMutation: storage.withAvailabilityPolicyMutation,
      admission: sources.admission, assertWritable: sources.assertWritable,
      isHeldForDesktop: sources.isHeldForDesktop, profileHoldGeneration: sources.profileHoldGeneration,
      listLocalAccounts: sources.reads.listProviderViews,
      broadcast: sources.publish, tapBroadcast: sources.tapBroadcast,
      supportsFastPolicy: eligible,
      syncFastPolicy: (providerId, assertWritable) => fastPolicy.sync(providerId, assertWritable),
      fastPolicyPending: providerId => fastPolicy.pending(providerId),
      notifyShareCatalogChanged: cutover.notifyShareCatalogChanged,
      reshare: cutover.reshare,
      ...(sources.shareChanged ? { onGroupChanged: sources.shareChanged } : {}),
    },
    accounts: {
      probeAccount: (id, agent, control) => sources.accounts.probeAccount(id, agent, control),
      refreshAccountQuota: (providerId, forceUsage, control) => sources.quota.refreshAccountQuota(providerId, forceUsage, control),
      rebalanceDecision: (sessionId, memberKey, remember, clientId, control) => sources.rebalance.decision(sessionId, memberKey, remember, clientId, control),
      rebalancePreference: (sessionId, enabled, control) => sources.rebalance.preference(sessionId, enabled, control),
      changed,
      withWriter: storage.withWriter,
    },
    remote: cutover.remote,
  };
  const core = createProviderGroupCommandCore(ports);
  let stopRefresh = () => {};
  return {
    ...core,
    receiveFastPolicy: fastPolicy.receive,
    forgetFastPolicy: fastPolicy.forget,
    startFastPolicyRefresh() { stopRefresh(); stopRefresh = fastPolicy.start(); },
    async close() {
      stopRefresh();
      await core.close();
      await fastPolicy.settled();
    },
  };
}
