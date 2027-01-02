import { AsyncLocalStorage } from 'node:async_hooks';

import { isOrganizationManagedProvider, runtimeCustomProviderId, storedCustomProviderId } from '@cindy/model-providers';

import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import {
  createProviderMutationCore,
  VALID_AGENTS,
  type ProviderMutationCore,
} from '../../../desktop/src/main/maker-ipc/providerMutationCore.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import {
  codexCustomProviderConfigSignature,
  hasCodexAppliedCustomProviderCapability,
} from '../../../desktop/src/main/maker-host/codex-custom-provider-route.js';
import * as store from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { CustomProviderMigrationHeldError } from '../../../desktop/src/main/maker-host/customProviderHeaderService.js';
import { bindGeminiImageConnection, geminiImageConnectionId } from '../../../desktop/src/main/maker-host/gemini-image-connection.js';
import { createGenericOAuthService } from '../../../desktop/src/main/maker-host/generic-oauth.js';
import { createProviderModelFetch } from '../../../desktop/src/main/maker-host/providerModelFetchCore.js';
import { stageProviderModelCompactionClear } from '../../../desktop/src/main/maker-host/model-context-limit-store.js';
import { stageProviderDisableOverridesClear } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { stageProviderOrderClear } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import {
  readProviderConnectionIcons,
  readProviderPresentation,
  setProviderConnectionIcon,
  setProviderPresentation,
} from '../../../desktop/src/main/maker-host/provider-presentation-store.js';
import { beginProviderRouteMutation } from '../../../desktop/src/main/maker-host/provider-route.js';
import { subscriptionAccountKind } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { detachRemovedProviders } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { stageProviderModelPriceOverridesClear } from '../../../desktop/src/main/usage/modelPriceOverrideStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { CUSTOM_PROVIDER_HEADER_SECRET_PREFIX } from '../../../desktop/src/shared/providerSecrets.js';
import type { createHostProviderConfig } from './provider-config.js';

const log = createLogger('host-provider-admin');
const SWEEP_LIMIT = 32;
const unavailableFetch: typeof fetch = () => Promise.reject(new Error('Host provider admin does not fetch models'));
const { buildModelsFetchRequest: buildHostModelsFetchRequest } = createProviderModelFetch({
  ...createGenericOAuthService({ fetchImpl: unavailableFetch }),
  outboundFetch: unavailableFetch,
});

type HostProviderConfig = ReturnType<typeof createHostProviderConfig>;

export interface ProviderWriteAdmission {
  config: Pick<HostProviderConfig, 'list' | 'publicViewsReadOnly' | 'oauth' | 'grok' | 'removeXaiLoginReversibly' | 'codexAccounts' | 'mutationSecrets' | 'customProviderHeaders'>;
  admitWrite(): void;
}

interface PreparedCodexHostChange {
  finalize(): Promise<void>;
  cancel(): void;
}

export interface HostCodexCustomProviderHostChange {
  prepare(assertWritable: () => void): Promise<PreparedCodexHostChange>;
  listBusyLocalSessionIds(): string[];
}

export interface HostProviderAdminDeps {
  enqueueDisableWrite<T>(run: () => T | Promise<T>): Promise<T>;
  withAvailabilityPolicyMutation<T>(providerId: string, run: () => Promise<T>): Promise<T>;
  stageClearRemoteProviderAccess(providerId: string): () => boolean;
  codexHostChange(): HostCodexCustomProviderHostChange | null;
  hasProviderGroup(providerId: string): boolean;
  withProviderGroupMutation<T>(run: () => Promise<T>, options: { assertWritable: () => void }): Promise<T>;
  pruneProviderGroupBindings(providerId: string, assertWritable: () => void): Promise<void>;
  broadcastProviderChanged(): void;
  broadcastReferenceModelPricingChanged(): void;
}

export interface HostProviderAdmin {
  run<T>(admission: ProviderWriteAdmission, work: (core: ProviderMutationCore) => Promise<T>): Promise<T>;
  sweep(admission: ProviderWriteAdmission): Promise<void>;
}

export function createHostProviderAdmin(deps: HostProviderAdminDeps): HostProviderAdmin {
  type Call = { admission: ProviderWriteAdmission; admitted: boolean; prepared?: PreparedCodexHostChange };
  const calls = new AsyncLocalStorage<Call>();
  const stoppedAfterWrite = new WeakSet<object>();
  const currentCall = (): Call => {
    const call = calls.getStore();
    if (!call) throwIpcError('INTERNAL', 'Provider write outside an admitted call');
    return call;
  };
  const current = () => currentCall().admission;
  const admitFor = (call: Call, writes = true) => () => {
    try { call.admission.admitWrite(); } catch (error) {
      if (call.admitted && error && typeof error === 'object' && (error as { code?: unknown }).code !== 'OWNER_CHANGED') {
        stoppedAfterWrite.add(error);
      }
      throw error;
    }
    if (writes) call.admitted = true;
  };
  const admit = () => admitFor(currentCall())();
  const captured = () => admitFor(currentCall(), false);
  const secrets = () => current().config.mutationSecrets;
  const staged = (stage: (providerId: string) => () => boolean) => (providerId: string) => {
    admit();
    const restore = stage(providerId);
    return () => { admit(); return restore(); };
  };
  const written = (write: () => void): boolean => {
    admit();
    try { write(); return true; } catch { return false; }
  };
  const removed = (remove: () => void) => (written(remove) ? { success: true } : { success: false, error: 'remove_failed' });
  const cancelPrepared = (call: Call) => {
    const prepared = call.prepared;
    call.prepared = undefined;
    prepared?.cancel();
  };

  const core = createProviderMutationCore({
    listProviders: () => current().config.publicViewsReadOnly(),
    isOrganizationManagedProviderId: providerId => getActiveCatalog().providers.some(
      provider => provider.id === providerId && isOrganizationManagedProvider(provider)),
    refreshCatalog: async (options) => {
      const { config, admitWrite } = current();
      await config.list({ ...options, assertWritable: () => {
        try { admitWrite(); } catch (error) {
          if ((error as { code?: unknown })?.code === 'PRECONDITION_FAILED') {
            throw new CustomProviderMigrationHeldError();
          }
          throw error;
        }
      } });
    },
    beginRouteMutation: providerId => beginProviderRouteMutation(providerId),
    broadcastChanged: () => deps.broadcastProviderChanged(),
    codexCustomProviderConfigSignature: config => codexCustomProviderConfigSignature(config),
    hasAppliedCodexCustomProviderImageGeneration: providerId =>
      hasCodexAppliedCustomProviderCapability(providerId, 'imageGeneration'),
    listBusyLocalCodexSessionIds: () => deps.codexHostChange()?.listBusyLocalSessionIds() ?? [],
    prepareCodexCustomProviderHostChange: async () => {
      const call = currentCall();
      const assertWritable = admitFor(call, false);
      assertWritable();
      call.prepared = await deps.codexHostChange()?.prepare(assertWritable);
    },
    finalizeCodexCustomProviderHostChange: async () => {
      const call = currentCall();
      await call.prepared?.finalize();
      call.prepared = undefined;
    },
    cancelCodexCustomProviderHostChange: () => cancelPrepared(currentCall()),
    retireCodexAccount: providerId => { admit(); return current().config.codexAccounts.retireCodexAccount(providerId); },
    stageClearProviderOrder: staged(stageProviderOrderClear),
    stageClearRemoteProviderAccess: staged(providerId => deps.stageClearRemoteProviderAccess(providerId)),
    listPresets: () => getActiveCatalog().presets ?? [],
    getModelCatalog: () => getActiveCatalog(),
    oauthCancel: providerId => {
      const { codexAccounts, grok, oauth } = current().config;
      if (subscriptionAccountKind(providerId) === 'xai') grok.cancelGrokOAuthLogin(providerId);
      else if (codexAccounts.isCodexAccountProvider(providerId)) codexAccounts.cancelCodexAccountLogin(providerId);
      else oauth.cancelGenericOAuthLogin(storedCustomProviderId(providerId));
    },
    removeOAuthCredentials: providerId => {
      admit();
      const { codexAccounts, oauth, removeXaiLoginReversibly } = current().config;
      const restore = subscriptionAccountKind(providerId) === 'xai' ? removeXaiLoginReversibly(providerId)
        : codexAccounts.isCodexAccountProvider(providerId) ? codexAccounts.removeCodexAccountCredentialsReversibly(providerId)
        : oauth.removeGenericOAuthCredentialsReversibly(storedCustomProviderId(providerId));
      return restore && (() => { admit(); return restore(); });
    },
    readCustomProviderKeyForMutation: (providerId, agent) => secrets().readKey(providerId, agent),
    storeCustomProviderKey: (providerId, agent, value) => written(() => secrets().writeKey(providerId, agent, value)),
    removeCustomProviderKey: (providerId, agent) => removed(() => secrets().removeKey(providerId, agent)),
    readCustomProviderHeadersForMutation: (providerId, agent) => secrets().readHeaders(providerId, agent),
    logUnrecoverableHeaderRead: true,
    storeCustomProviderHeaders: (providerId, agent, headers) => written(() => secrets().writeHeaders(providerId, agent, headers)),
    removeCustomProviderHeaders: (providerId, agent) => removed(() => secrets().removeHeaders(providerId, agent)),
    stageClearProviderDisableOverrides: staged(stageProviderDisableOverridesClear),
    currentOwnerSession: () => getActiveAppSession(),
    stageClearProviderModelPriceOverrides: staged(stageProviderModelPriceOverridesClear),
    broadcastPricingChanged: () => deps.broadcastReferenceModelPricingChanged(),
    stageClearProviderModelCompaction: staged(stageProviderModelCompactionClear),
  }, {
    store: {
      customProviderExists: id => store.customProviderExists(id),
      getCustomProvider: id => store.getCustomProvider(id),
      createCustomProvider: (config, now) => store.createCustomProvider(config, now, { assertWritable: admit }),
      updateCustomProvider: (id, config, now, options) =>
        store.updateCustomProvider(id, config, now, { ...options, assertWritable: admit }),
      updateCustomProviderIfUnchanged: (id, expected, config, now, options) =>
        store.updateCustomProviderIfUnchanged(id, expected, config, now, { ...options, assertWritable: admit }),
      deleteCustomProvider: id => store.deleteCustomProvider(id, { assertWritable: admit }),
    },
    customProviderRuntimeAgents: ['claude-code', 'codex', 'pi'],
    splitCustomProviderHeaders: config => current().config.customProviderHeaders.splitCustomProviderHeaders(config),
    buildModelsFetchRequest: buildHostModelsFetchRequest,
    withAvailabilityPolicyMutation: (providerId, work) => {
      if (providerId === undefined) throwIpcError('INTERNAL', 'Provider availability lock needs a provider');
      return deps.withAvailabilityPolicyMutation(providerId, work);
    },
    enqueueDisableWrite: run => deps.enqueueDisableWrite(run),
    bindGeminiImageConnection: async (providerId) => {
      const guard = captured();
      guard();
      return bindGeminiImageConnection(providerId, { assertWritable: guard });
    },
    geminiImageConnectionId: () => geminiImageConnectionId(),
    notifyManagedOllamaRemoved: () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Local model connections are not changed on the Host'),
    stopManagedLlamaCppService: async () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Local model connections are not changed on the Host'),
    readProviderConnectionIcons: () => readProviderConnectionIcons(),
    setProviderConnectionIcon: async (providerId, icon) => {
      const guard = captured();
      guard();
      return setProviderConnectionIcon(providerId, icon, { assertWritable: guard });
    },
    readProviderPresentation: (...args) => readProviderPresentation(...args),
    setProviderPresentation: async (providerId, patch) => {
      const guard = captured();
      guard();
      return setProviderPresentation(providerId, patch, { assertWritable: guard });
    },
    writeProviderGroup: async (providerId, config) => {
      if (config !== null || deps.hasProviderGroup(providerId)) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider groups are not changed on the Host');
      }
      return null;
    },
    pruneProviderGroupBindings: async providerId => {
      const guard = captured();
      guard();
      await deps.pruneProviderGroupBindings(providerId, guard);
    },
    detachRemovedProviders: async (isRemoved, assertCurrent) => {
      const guard = captured();
      guard();
      await detachRemovedProviders(isRemoved, () => { guard(); assertCurrent(); });
    },
    withDeletionPrecondition: (providerId, run) => {
      const guard = captured();
      return deps.withProviderGroupMutation(async () => {
        if ([providerId, runtimeCustomProviderId(providerId)].some(id => deps.hasProviderGroup(id))) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider groups are not changed on the Host');
        }
        return run();
      }, { assertWritable: guard });
    },
    holdStopsWrites: { refusedAfterWrite: error => !!error && typeof error === 'object' && stoppedAfterWrite.has(error) },
  });

  const admits = (admission: ProviderWriteAdmission) => {
    try { admission.admitWrite(); return true; } catch { return false; }
  };
  const sweepOrphans = async (admission: ProviderWriteAdmission) => {
    const ids = new Set<string>();
    for (const prefix of ['provider_key_', CUSTOM_PROVIDER_HEADER_SECRET_PREFIX]) {
      for (const name of admission.config.mutationSecrets.listRecords(prefix)) {
        const agent = VALID_AGENTS.find(candidate => name.endsWith(`_${candidate}`));
        if (agent && name.length > prefix.length + agent.length + 1) ids.add(name.slice(prefix.length, -agent.length - 1));
      }
    }
    let cleared = 0;
    for (const id of ids) {
      if (cleared >= SWEEP_LIMIT || !admits(admission)) return;
      if (await store.customProviderExists(id)) continue;
      cleared += 1;
      try {
        await calls.run({ admission, admitted: false }, () => core.clearOrphanCredentials(id));
      } catch { log.warn('orphaned provider credential sweep failed'); }
    }
  };
  let sweeping: Promise<void> = Promise.resolve();

  return {
    run: (admission, work) => {
      const call: Call = { admission, admitted: false };
      return calls.run(call, async () => {
        try { return await work(core); } finally { cancelPrepared(call); }
      });
    },
    sweep: (admission) => {
      sweeping = sweeping.then(() => sweepOrphans(admission)).catch(() => { log.warn('provider orphan sweep failed'); });
      return sweeping;
    },
  };
}
