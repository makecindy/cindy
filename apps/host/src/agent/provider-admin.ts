/**
 * Host ports of the custom provider mutation core (desktop maker-ipc/providerMutationCore.ts).
 *
 * The core is shared with the desktop and keeps its queues, OAuth generations and staging in
 * one instance per Host. Every port that writes to the profile (SQLite rows, encrypted
 * credentials, the owner-scoped override stores, OAuth blobs) first runs the admission of the
 * call that reached it. A call carries its admission through AsyncLocalStorage, so a write that
 * waited in a queue is still checked against the owner, database and hold cycle that the call
 * entered with, in the same synchronous step as the write. A write without an admission is
 * refused. Credentials only go through the owner-bound encrypted store of the provider config
 * the call captured, never through logs or error messages.
 *
 * A port that waits for a file lock carries the call's admission into every lock attempt and
 * checks it again under the lock, right before the write.
 *
 * A desktop hold refuses every later write of a call, its rollback included, and nothing is
 * written for the call afterwards. The core clears the old value of a changed credential before
 * the row commit and writes the new one after it, so a stopped call leaves a connection without
 * that credential at worst, never a row next to another version's key. A call stopped after it
 * wrote fails with PRECONDITION_FAILED `credentials-not-written` and the window lists the
 * connection as it is; a deletion stopped after its row commit stands and succeeds. Credentials
 * left without a connection row are swept, bounded, for the current owner when the desktop
 * releases the profile and when the Host starts unheld; a new connection of an id clears what an
 * earlier one left (credentials, icon, display name) first.
 *
 * Not served on the Host (refused with UNSUPPORTED_CAPABILITY before any write, see ipc-bindings/
 * provider-custom.ts): managed local model connections, subscription account connections and
 * deleting a connection that has a provider group, because the Host has no group reshare
 * service yet. A deletion re-reads the group in the group lock right before its first write.
 * Listing receipts are never issued on the Host, so a request signature for a saved listing
 * cannot be rebuilt and submitted listing markers are dropped (fail closed).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { isOrganizationManagedProvider, runtimeCustomProviderId, storedCustomProviderId, type ProviderView } from '@cindy/model-providers';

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
import { stageProviderModelPriceOverridesClear } from '../../../desktop/src/main/usage/modelPriceOverrideStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { CUSTOM_PROVIDER_HEADER_SECRET_PREFIX } from '../../../desktop/src/shared/providerSecrets.js';
import type { createHostProviderConfig } from './provider-config.js';

const log = createLogger('host-provider-admin');
/** Connection ids one sweep may clear. */
const SWEEP_LIMIT = 32;

type HostProviderConfig = ReturnType<typeof createHostProviderConfig>;

/** What one call may write to: its provider config and its write admission. */
export interface ProviderWriteAdmission {
  config: Pick<HostProviderConfig, 'list' | 'oauth' | 'codexAccounts' | 'mutationSecrets' | 'customProviderHeaders'>;
  /** Throws unless the call's owner, database and hold cycle are still current and the profile is writable. */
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
  listProviderViews(): Promise<ProviderView[]>;
  /** The settings-wide queue the model settings family uses for disable, order and presentation writes. */
  enqueueDisableWrite<T>(run: () => T | Promise<T>): Promise<T>;
  withAvailabilityPolicyMutation<T>(providerId: string, run: () => Promise<T>): Promise<T>;
  /** The agent graph's local Codex Host switch; null while no agent runtime is running. */
  codexHostChange(): HostCodexCustomProviderHostChange | null;
  hasProviderGroup(providerId: string): boolean;
  /** The provider group store's cross-process write lock; `assertWritable` runs at each attempt and under the lock. */
  withProviderGroupMutation<T>(run: () => Promise<T>, options: { assertWritable: () => void }): Promise<T>;
  pruneProviderGroupBindings(providerId: string, assertWritable: () => void): Promise<void>;
  broadcastProviderChanged(): void;
  broadcastReferenceModelPricingChanged(): void;
}

export interface HostProviderAdmin {
  /** Runs one call's transaction with its admission bound to every write port. */
  run<T>(admission: ProviderWriteAdmission, work: (core: ProviderMutationCore) => Promise<T>): Promise<T>;
  /** Clears, bounded, the admission owner's credentials that have no connection row. */
  sweep(admission: ProviderWriteAdmission): Promise<void>;
}

export function createHostProviderAdmin(deps: HostProviderAdminDeps): HostProviderAdmin {
  /** A call, and whether a write of it was admitted (it may have written). */
  type Call = { admission: ProviderWriteAdmission; admitted: boolean; prepared?: PreparedCodexHostChange };
  const calls = new AsyncLocalStorage<Call>();
  /** Refusals that stopped a call after it was admitted to write. */
  const stoppedAfterWrite = new WeakSet<object>();
  const currentCall = (): Call => {
    const call = calls.getStore();
    if (!call) throwIpcError('INTERNAL', 'Provider write outside an admitted call');
    return call;
  };
  const current = () => currentCall().admission;
  const admitFor = (call: Call, writes = true) => () => {
    try { call.admission.admitWrite(); } catch (error) {
      // A hold (not an account switch, which answers OWNER_CHANGED as before) stopped a call that wrote.
      if (call.admitted && error && typeof error === 'object' && (error as { code?: unknown }).code !== 'OWNER_CHANGED') {
        stoppedAfterWrite.add(error);
      }
      throw error;
    }
    if (writes) call.admitted = true;
  };
  const admit = () => admitFor(currentCall())();
  /** The call's admission, for a lock that is attempted and taken later (a lock attempt writes nothing). */
  const captured = () => admitFor(currentCall(), false);
  const secrets = () => current().config.mutationSecrets;
  /** A staged clear and its restore are both writes. */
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
    listProviders: () => deps.listProviderViews(),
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
    listPresets: () => getActiveCatalog().presets ?? [],
    getModelCatalog: () => getActiveCatalog(),
    oauthCancel: providerId => {
      const { codexAccounts, oauth } = current().config;
      if (codexAccounts.isCodexAccountProvider(providerId)) codexAccounts.cancelCodexAccountLogin(providerId);
      else oauth.cancelGenericOAuthLogin(storedCustomProviderId(providerId));
    },
    removeOAuthCredentials: providerId => {
      admit();
      const { codexAccounts, oauth } = current().config;
      const restore = codexAccounts.isCodexAccountProvider(providerId)
        ? codexAccounts.removeCodexAccountCredentialsReversibly(providerId)
        : oauth.removeGenericOAuthCredentialsReversibly(storedCustomProviderId(providerId));
      return restore && (() => { admit(); return restore(); });
    },
    readCustomProviderKeyForMutation: (providerId, agent) => secrets().readKey(providerId, agent),
    storeCustomProviderKey: (providerId, agent, value) => written(() => secrets().writeKey(providerId, agent, value)),
    removeCustomProviderKey: (providerId, agent) => removed(() => secrets().removeKey(providerId, agent)),
    readCustomProviderHeadersForMutation: (providerId, agent) => secrets().readHeaders(providerId, agent),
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
    buildModelsFetchRequest: () => { throw new Error('Listing receipts are not issued on the Host'); },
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
    // Deletion is the only caller: it clears the group of the deleted connection.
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
    withDeletionPrecondition: (providerId, run) => {
      const guard = captured();
      return deps.withProviderGroupMutation(async () => {
        // Read in the lock the group store writes under, so a group written meanwhile is seen.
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
