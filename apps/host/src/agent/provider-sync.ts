import {
  AccountPreferenceError,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { createModelGroupAccountSync } from '../../../desktop/src/main/model-groups/modelGroupAccountSync.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import {
  createLocalProviderReader,
  type LocalProviderFact,
  type LocalProviderSources,
} from '../../../desktop/src/main/provider-sync/localProviderFacts.js';
import {
  createProviderKeySync,
  type KeySyncCodec,
  type KeySyncLink,
  type ProviderKeySync,
} from '../../../desktop/src/main/provider-keys/keySyncAccount.js';
import type { KeySyncLocalSources } from '../../../desktop/src/main/provider-keys/keySyncLocal.js';
import { createProviderSync, type ProviderSync } from '../../../desktop/src/main/provider-sync/providerSyncCore.js';
import {
  createModelGroupSyncFileStorage,
  createProviderKeySyncFileStorage,
  createProviderSyncFileStorage,
  createProviderSyncSwitchFileStorage,
  createProviderUseRecordFileStorage,
  modelGroupSyncFileName,
  providerKeySyncFileName,
  providerSyncFileName,
  providerSyncSwitchFileName,
  providerUseRecordFileName,
} from '../../../desktop/src/main/provider-sync/providerSyncStorage.js';
import { createProviderSyncSwitch, providerSyncForcedByEnv } from '../../../desktop/src/main/provider-sync/providerSyncSwitchCore.js';
import { createProviderUse } from '../../../desktop/src/main/provider-sync/providerUseCore.js';
import { createProviderUseViewChanges, type ProviderUseService } from '../../../desktop/src/main/provider-sync/providerUseIpcCore.js';
import { createProviderUseRecorder } from '../../../desktop/src/main/provider-sync/providerUseRecorderCore.js';
import {
  buildProviderUseView,
  providerListingAllowed,
  providerUseDecisionFor,
  setProviderUseCell,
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

export interface HostProviderUse extends ProviderUseService {
  start(): void;
  stop(): void;
  resumed(missed: boolean): void;
  notifyPreferenceChanged(key: string): void;
  listingAllowed(requesterDeviceId: string, providerId: string): boolean;
  decisionFor(providerId: string, agentDeviceId?: string | null): ProviderUseRoutingDecision | null;
  refreshBeforeTask(): Promise<void>;
  keys: Pick<ProviderKeySync, 'channel' | 'peerOnline'> | null;
}

export interface HostProviderUseLocal {
  apply(fact: LocalProviderFact, choice: ProviderUseChoice): Promise<void>;
  remoteAllowed(fact: LocalProviderFact): boolean;
  remoteDepended?(fact: LocalProviderFact): boolean;
  remoteInUse?(fact: LocalProviderFact): boolean;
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
  keys?: { codec: KeySyncCodec; sources: KeySyncLocalSources; link: KeySyncLink };
  onLocalChange(listener: () => void): () => void;
  onViewChanged?(): void;
  log: Log;
}): HostProviderUse {
  const account = () => hostAccount(ports.facts());
  const endpoint = () => ports.facts().endpoint || null;
  const deviceId = () => {
    const facts = ports.facts();
    return facts.signedIn ? facts.deviceId : null;
  };
  const preferences = (operationPrefix: string) => createAccountPreferences({
    request: createHostAccountPreferenceRequest({ endpoint, request: (...args) => ports.request(...args) }),
    operationPrefix,
  });
  const switchControl = createProviderSyncSwitch({
    preferences: preferences('providers'),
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
  const view = createProviderUseViewChanges(() => {
    try { ports.onViewChanged?.(); } catch { ports.log.warn('provider use view listener failed'); }
  });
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
      applyLocal: async (fact: LocalProviderFact, choice: ProviderUseChoice) => {
        await local.apply(fact, choice);
        view.changed();
      },
      remoteAccess: {
        allowed: (fact: LocalProviderFact) => local.remoteAllowed(fact),
        ...(local.remoteInUse ? { inUse: (fact: LocalProviderFact) => local.remoteInUse!(fact) } : {}),
        ...(local.remoteDepended ? { depended: (fact: LocalProviderFact) => local.remoteDepended!(fact) } : {}),
        set: async (fact: LocalProviderFact, enabled: boolean) => {
          await local.setRemoteAllowed(fact, enabled);
          view.changed();
        },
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
  const modelGroups = createModelGroupAccountSync({
    use,
    recorder,
    localProviders: ports.localProviders,
    preferences: preferences('model-groups'),
    storage: createModelGroupSyncFileStorage({
      account,
      filePath: () => ownerScopedPath('provider-sync', modelGroupSyncFileName(endpoint())),
      assertWritable: () => ports.assertWritable(),
      log: ports.log,
    }),
    account,
    deviceId,
    deviceName: () => ports.deviceName(),
    assertWritable: () => ports.assertWritable(),
    onApplied: view.changed,
    log: ports.log,
  });
  const keys = ports.keys ? createProviderKeySync({
    ...ports.keys,
    use,
    sync: ports.sync,
    recorder,
    preferences: preferences('provider-keys'),
    storage: createProviderKeySyncFileStorage({
      account,
      filePath: () => ownerScopedPath('provider-sync', providerKeySyncFileName(endpoint())),
      assertWritable: () => ports.assertWritable(),
      log: ports.log,
    }),
    account,
    deviceId,
    onLocalChange: listener => ports.onLocalChange(listener),
    onChanged: view.changed,
    log: ports.log,
  }) : null;
  const viewPorts = { sync: ports.sync, recorder, switch: switchControl, use, deviceId, ...(keys ? { keys } : {}) };
  let offView: Array<() => void> = [];
  const stop = () => {
    for (const off of offView) off();
    offView = [];
    modelGroups.stop();
    keys?.stop();
    use.stop();
    view.stop();
  };
  return {
    start() {
      if (offView.length > 0) return;
      offView = [
        switchControl.subscribe(view.changed),
        ports.sync.subscribe(view.changed),
        use.onRunningChange(view.changed),
      ];
      modelGroups.start();
      keys?.start();
      use.start();
      view.changed();
    },
    stop,
    view: () => buildProviderUseView(viewPorts),
    setCell: (input, assertCurrent) => setProviderUseCell(viewPorts, input, assertCurrent),
    async setEnabled(enabled, assertCurrent) {
      await switchControl.set(enabled, assertCurrent);
      return buildProviderUseView(viewPorts);
    },
    async keysAct(action, assertCurrent) {
      if (!keys) throw new Error('provider key sync is not wired');
      await keys.act(action, assertCurrent);
      return buildProviderUseView(viewPorts);
    },
    keys,
    notifyPreferenceChanged(key) {
      switchControl.notifyPreferenceChanged(key);
      modelGroups.notifyPreferenceChanged(key);
      keys?.notifyPreferenceChanged(key);
    },
    listingAllowed: (requesterDeviceId, providerId) => providerListingAllowed(
      viewPorts,
      requesterDeviceId,
      providerId,
    ),
    decisionFor: (providerId, agentDeviceId) => providerUseDecisionFor(
      viewPorts,
      providerId,
      agentDeviceId,
    ),
    async refreshBeforeTask() {
      if (!use.running()) return;
      try {
        await Promise.race([
          Promise.all([ports.sync.sync(), modelGroups.sync()]),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref?.()),
        ]);
      } catch {
        ports.log.warn('provider use could not refresh before task');
      }
    },
    resumed(missed) {
      try {
        use.resumed(missed);
        modelGroups.resumed(missed);
        keys?.resumed();
      } catch {
        ports.log.warn('provider use could not resume');
      }
    },
  };
}
