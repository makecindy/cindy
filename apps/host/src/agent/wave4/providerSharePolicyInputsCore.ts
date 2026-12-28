import type { ProviderView } from '@cindy/model-providers';
import { memberTokenLimitStatus } from '../../../../desktop/src/main/device-link/providerShareBudgetCalculation.js';
import { isShareableProviderId } from '../../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { ProviderPartyUsageStore } from '../../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RemoteAgentLimitUsage } from '../../../../desktop/src/shared/remoteAgentLimits.js';
import { createShareExecutionBudget } from './providerShareExecutionBudgetCore.js';
import type { createShareLifecycleCore } from './providerShareLifecycleCore.js';
import { readableOwnerLimit, type ProviderShareLocalMemberPorts, type ShareOwnerLimitSource } from './providerShareLocalPolicyCore.js';

type Lifecycle = Pick<ReturnType<typeof createShareLifecycleCore>,
  'complete' | 'refresh' | 'memberExists' | 'captureMemberWrite'> & { runtimeKey(): string | null };
type MemberUsage = Pick<ProviderShareUsageStore, 'preload' | 'memberTokenSnapshot'>;
type PartyUsage = Pick<ProviderPartyUsageStore, 'tokenSnapshot'>;
type RunHost = { limitUsage(): RemoteAgentLimitUsage };

export interface SharePolicyAuthority {
  lifecycle(): Lifecycle | null;
  capture(): { readonly scope: string; check(): void };
}

type PluginEngineEntries = readonly { providerId: string; name: string; models: readonly { id: string; displayName?: string }[] }[];

export interface SharePolicyInputs extends SharePolicyAuthority {
  remoteModelAccess: Pick<ReturnType<typeof createRemoteModelAccessStore>,
    'read' | 'allows' | 'set' | 'setTokenLimit' | 'setOwnerTokenLimit'>;
  partyUsage(): PartyUsage | null;
  memberUsage(): MemberUsage | null;
  runHost(): RunHost | null;
  providers: { listProviders(options: { allowSideEffects: false }): Promise<readonly ProviderView[]> };
  pluginEngines(providerId: string): PluginEngineEntries | Promise<PluginEngineEntries>;
  modelAvailable(providerId: string, model: string): boolean;
  revalidateRemoteModelAccess(assertCurrent: () => void): Promise<void>;
  ownedChanged(): void;
  catalogChanged(providerId: string): void;
  providerChanged(): void;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider sharing policy or usage is unavailable');
}

export function captureSharePolicyRuntime(inputs: SharePolicyAuthority) {
  const grant = inputs.capture();
  const lifecycle = inputs.lifecycle() ?? unavailable();
  const check = () => {
    grant.check();
    if (!grant.scope || inputs.lifecycle() !== lifecycle || lifecycle.runtimeKey() !== grant.scope) unavailable();
  };
  check();
  return { check, lifecycle, key: grant.scope };
}

export function createSharePolicyInputs(inputs: SharePolicyInputs) {
  const access = inputs.remoteModelAccess;
  const current = () => captureSharePolicyRuntime(inputs);
  const shares = () => current().lifecycle.complete() ?? unavailable();
  const usage = () => inputs.memberUsage() ?? unavailable();
  const party = () => inputs.partyUsage() ?? unavailable();
  const service = createShareExecutionBudget(shares, {
    models: access,
    modelAvailable: (provider, model) => inputs.modelAvailable(provider, model),
    usage: { memberTokenSnapshot: (...args) => usage().memberTokenSnapshot(...args) },
  });

  function capturePolicy(providerId?: string, memberId?: string, action?: string) {
    const { lifecycle, check } = current();
    const run = providerId ? null : inputs.runHost() ?? unavailable();
    const store = memberId ? usage() : null;
    const ownerUsage = action === 'get-owner-token-limit' || action === 'set-owner-token-limit' ? party() : null;
    if (memberId && (!providerId || !lifecycle.memberExists(providerId, memberId))) {
      throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
    }
    const member = memberId && providerId ? lifecycle.captureMemberWrite(memberId, providerId) : null;
    const pinned = () => {
      check();
      if (run && run !== inputs.runHost()) unavailable();
      if (store && store !== inputs.memberUsage()) unavailable();
      if (ownerUsage && ownerUsage !== inputs.partyUsage()) unavailable();
      if (memberId && providerId && !lifecycle.memberExists(providerId, memberId)) unavailable();
      member?.();
      if (providerId && memberId && action === 'set-model-access') {
        if (service.status(providerId, memberId, true)?.state === 'unavailable') unavailable();
      }
      check();
    };
    pinned();
    return pinned;
  }

  async function refreshHost() {
    const { lifecycle, check } = current();
    await lifecycle.refresh('management');
    check();
    if (!lifecycle.complete()) unavailable();
  }

  function checkedOwnerUsage(providerId: string, forReplacement: boolean) {
    const { check } = current();
    if (!isShareableProviderId(providerId)) unavailable();
    const store = party();
    const rule = access.read(providerId);
    const policy = forReplacement ? null : readableOwnerLimit(rule);
    const status = memberTokenLimitStatus(store.tokenSnapshot(providerId, 30), policy);
    check();
    if (store !== party() || status.state === 'unavailable') unavailable();
    return status;
  }

  const ownerStatus = (providerId: string) => checkedOwnerUsage(providerId, false);

  const owner: ShareOwnerLimitSource = {
    assertUsageAvailable: providerId => { checkedOwnerUsage(providerId, true); },
    requireRunning: () => { current(); },
    refreshHost,
    async preloadUsage() { party(); },
    readStatus: ownerStatus,
  };

  const members: ProviderShareLocalMemberPorts = {
    requireRunning: () => { current(); },
    refreshHost,
    async preloadUsage() {
      const { check } = current();
      const store = usage();
      await store.preload();
      check();
      if (store !== usage()) unavailable();
    },
    captureMemberWrite: (member, provider) => current().lifecycle.captureMemberWrite(member, provider),
    memberExists: (provider, member) => current().lifecycle.memberExists(provider, member),
    tokenLimitStatus: (provider, member) => service.tokenLimitStatus(provider, member),
    budgetStatus(provider, member) {
      const status = service.status(provider, member);
      if (status?.state === 'unavailable') unavailable();
      return status;
    },
  };

  function runUsage(): RemoteAgentLimitUsage {
    const host = inputs.runHost() ?? unavailable();
    const { total, devices, largestDevice } = host.limitUsage();
    if (![total, devices, largestDevice].every(n => Number.isSafeInteger(n) && n >= 0)
      || devices > total || largestDevice > total || host !== inputs.runHost()) unavailable();
    return { total, devices, largestDevice };
  }

  async function afterSaved(change: { providerId: string; pluginEngine: boolean }, assertOwner: () => void) {
    assertOwner();
    await inputs.revalidateRemoteModelAccess(assertOwner);
    assertOwner();
    inputs.ownedChanged();
    assertOwner();
    if (change.pluginEngine) inputs.catalogChanged(change.providerId);
    else inputs.providerChanged();
  }

  function assertOwnerTokenLimit(providerId: string) {
    if (ownerStatus(providerId).blocked) {
      const code = 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED';
      throw Object.assign(new Error('[' + code + '] This provider account has reached its 30-day token usage limit.'), { code });
    }
  }

  function captureOwnerExecution(providerId: string) {
    const check = capturePolicy(providerId);
    const store = party();
    const beforeDispatch = () => {
      check();
      if (store !== party()) unavailable();
      assertOwnerTokenLimit(providerId);
      check();
    };
    beforeDispatch();
    return beforeDispatch;
  }

  return {
    policy: {
      capturePolicy,
      remoteModelAccess: access,
      pluginEngines: (providerId: string) => inputs.pluginEngines(providerId),
      listProviders: () => inputs.providers.listProviders({ allowSideEffects: false }),
      usage: runUsage,
      owner,
      members: () => members,
      shareLabel: (providerId: string) => shares().find(row => row.providerId === providerId)?.providerLabel,
      afterSaved,
    },
    execution: {
      readOwnerTokenLimitStatus: ownerStatus,
      ownerTokenLimitAllows(providerId: string) {
        try { return !ownerStatus(providerId).blocked; } catch { return false; }
      },
      assertOwnerTokenLimit,
      captureOwnerExecution,
    },
  };
}
