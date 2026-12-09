import {
  AccountPreferenceError,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import {
  createLocalProviderReader,
  type LocalProviderFact,
  type LocalProviderSources,
} from '../../../desktop/src/main/provider-sync/localProviderFacts.js';
import { createProviderSync, type ProviderSync } from '../../../desktop/src/main/provider-sync/providerSyncCore.js';
import {
  createProviderSyncFileStorage,
  createProviderSyncSwitchFileStorage,
  createProviderUseRecordFileStorage,
  providerSyncFileName,
  providerSyncSwitchFileName,
  providerUseRecordFileName,
} from '../../../desktop/src/main/provider-sync/providerSyncStorage.js';
import { createProviderSyncSwitch, providerSyncForcedByEnv } from '../../../desktop/src/main/provider-sync/providerSyncSwitchCore.js';
import { createProviderUse } from '../../../desktop/src/main/provider-sync/providerUseCore.js';
import { createProviderUseRecorder } from '../../../desktop/src/main/provider-sync/providerUseRecorderCore.js';
import {
  providerListingAllowed,
  providerUseDecisionFor,
  type ProviderUseRoutingDecision,
} from '../../../desktop/src/main/provider-sync/providerUseViewCore.js';
import type { ProviderUseChoice } from '@cindy/model-providers/provider-use';

type ChatRequest = (
  baseUrl: string,
  route: string,
  signal: AbortSignal,
  method?: string,
  body?: unknown,
  actorId?: string,
  assertCurrent?: () => void,
) => Promise<unknown>;

interface Log {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export function createHostAccountPreferenceRequest(ports: {
  endpoint(): string | null | undefined;
  request: ChatRequest;
}): AccountPreferenceRequest {
  return async (path, init) => {
    const endpoint = ports.endpoint();
    if (!endpoint) throw new AccountPreferenceError('UNAVAILABLE');
    try {
      return await ports.request(
        endpoint, path, new AbortController().signal, init.method, init.body, undefined, init.assertCurrent,
      );
    } catch (error) {
      if (error instanceof ChatResponseError) throw new AccountPreferenceError(error.message, error.status);
      throw error;
    }
  };
}

export interface HostProviderSyncFacts {
  owner: string;
  realm: string;
  endpoint: string | null | undefined;
  signedIn: boolean;
  deviceId: string | null;
  appVersion: string;
}

function hostAccount(facts: HostProviderSyncFacts): string | null {
  return facts.signedIn && facts.endpoint ? JSON.stringify([facts.owner, facts.realm, facts.endpoint]) : null;
}

export function createHostProviderSync(ports: {
  facts(): HostProviderSyncFacts;
  request: ChatRequest;
  assertWritable(): void;
  log: Log;
}): ProviderSync {
  const endpoint = () => ports.facts().endpoint || null;
  const account = () => hostAccount(ports.facts());
  return createProviderSync({
    preferences: createAccountPreferences({
      request: createHostAccountPreferenceRequest({ endpoint, request: (...args) => ports.request(...args) }),
      operationPrefix: 'providers',
    }),
    storage: createProviderSyncFileStorage({
      account,
      filePath: () => ownerScopedPath('provider-sync', providerSyncFileName(endpoint())),
      assertWritable: () => ports.assertWritable(),
      log: ports.log,
    }),
    account,
    deviceId: () => {
      const facts = ports.facts();
      return facts.signedIn ? facts.deviceId : null;
    },
    appVersion: () => ports.facts().appVersion,
    now: () => Date.now(),
    log: ports.log,
  });
}

export interface HostProviderUse {
  start(): void;
  stop(): void;
  resumed(missed: boolean): void;
  notifyPreferenceChanged(key: string): void;
  listingAllowed(requesterDeviceId: string, providerId: string): boolean;
  decisionFor(providerId: string, agentDeviceId?: string | null): ProviderUseRoutingDecision | null;
  refreshBeforeTask(): Promise<void>;
}

export interface HostProviderUseLocal {
  apply(fact: LocalProviderFact, choice: ProviderUseChoice): Promise<void>;
  remoteAllowed(fact: LocalProviderFact): boolean;
  remoteDepended?(fact: LocalProviderFact): boolean;
  setRemoteAllowed(fact: LocalProviderFact, enabled: boolean): Promise<void>;
}

export function createHostProviderUse(ports: {
  sync: ProviderSync;
  facts(): HostProviderSyncFacts;
  request: ChatRequest;
  assertWritable(): void;
  deviceName(): string;
  localProviders: LocalProviderSources;
  local?: HostProviderUseLocal;
  onLocalChange(listener: () => void): () => void;
  log: Log;
}): HostProviderUse {
  const account = () => hostAccount(ports.facts());
  const endpoint = () => ports.facts().endpoint || null;
  const deviceId = () => {
    const facts = ports.facts();
    return facts.signedIn ? facts.deviceId : null;
  };
  const switchControl = createProviderSyncSwitch({
    preferences: createAccountPreferences({
      request: createHostAccountPreferenceRequest({ endpoint, request: (...args) => ports.request(...args) }),
      operationPrefix: 'providers',
    }),
    storage: createProviderSyncSwitchFileStorage({
      account,
      filePath: () => ownerScopedPath('provider-sync', providerSyncSwitchFileName(endpoint())),
      assertWritable: () => ports.assertWritable(),
      log: ports.log,
    }),
    account,
    deviceId,
    forced: () => providerSyncForcedByEnv(process.env.CINDY_PROVIDER_SYNC),
    now: () => Date.now(),
    log: ports.log,
  });
  const local = ports.local;
  const recorder = createProviderUseRecorder({
    sync: ports.sync,
    storage: createProviderUseRecordFileStorage({
      account,
      filePath: () => ownerScopedPath('provider-sync', providerUseRecordFileName(ports.facts().endpoint || null)),
      assertWritable: () => ports.assertWritable(),
      log: ports.log,
    }),
    account,
    deviceId,
    device: () => ({ name: ports.deviceName(), platform: process.platform }),
    readLocalProviders: createLocalProviderReader(ports.localProviders, ports.log),
    ...(local ? {
      applyLocal: (fact: LocalProviderFact, choice: ProviderUseChoice) => local.apply(fact, choice),
      remoteAccess: {
        allowed: (fact: LocalProviderFact) => local.remoteAllowed(fact),
        ...(local.remoteDepended ? { depended: (fact: LocalProviderFact) => local.remoteDepended!(fact) } : {}),
        set: (fact: LocalProviderFact, enabled: boolean) => local.setRemoteAllowed(fact, enabled),
      },
    } : {}),
    log: ports.log,
    now: () => Date.now(),
  });
  const use = createProviderUse({
    sync: ports.sync,
    recorder,
    switch: switchControl,
    onLocalChange: listener => ports.onLocalChange(listener),
  });
  return {
    start: () => use.start(),
    stop: () => use.stop(),
    notifyPreferenceChanged: key => switchControl.notifyPreferenceChanged(key),
    listingAllowed: (requesterDeviceId, providerId) => providerListingAllowed(
      { sync: ports.sync, recorder, use, deviceId },
      requesterDeviceId,
      providerId,
    ),
    decisionFor: (providerId, agentDeviceId) => providerUseDecisionFor(
      { sync: ports.sync, recorder, use, deviceId },
      providerId,
      agentDeviceId,
    ),
    async refreshBeforeTask() {
      if (!use.running()) return;
      try {
        await Promise.race([
          ports.sync.sync(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref?.()),
        ]);
      } catch {
        ports.log.warn('provider use could not refresh before task');
      }
    },
    resumed(missed) {
      try {
        use.resumed(missed);
      } catch {
        ports.log.warn('provider use could not resume');
      }
    },
  };
}
