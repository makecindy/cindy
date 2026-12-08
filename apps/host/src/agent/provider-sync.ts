import {
  AccountPreferenceError,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { createLocalProviderReader, type LocalProviderSources } from '../../../desktop/src/main/provider-sync/localProviderFacts.js';
import { createProviderSync, type ProviderSync } from '../../../desktop/src/main/provider-sync/providerSyncCore.js';
import {
  createProviderSyncFileStorage,
  createProviderUseRecordFileStorage,
  providerSyncFileName,
  providerUseRecordFileName,
} from '../../../desktop/src/main/provider-sync/providerSyncStorage.js';
import { createProviderUseRecorder } from '../../../desktop/src/main/provider-sync/providerUseRecorderCore.js';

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
}

export function createHostProviderUse(ports: {
  sync: ProviderSync;
  facts(): HostProviderSyncFacts;
  assertWritable(): void;
  deviceName(): string;
  localProviders: LocalProviderSources;
  onLocalChange(listener: () => void): () => void;
  log: Log;
}): HostProviderUse {
  const account = () => hostAccount(ports.facts());
  const recorder = createProviderUseRecorder({
    sync: ports.sync,
    storage: createProviderUseRecordFileStorage({
      account,
      filePath: () => ownerScopedPath('provider-sync', providerUseRecordFileName(ports.facts().endpoint || null)),
      assertWritable: () => ports.assertWritable(),
      log: ports.log,
    }),
    account,
    deviceId: () => {
      const facts = ports.facts();
      return facts.signedIn ? facts.deviceId : null;
    },
    device: () => ({ name: ports.deviceName(), platform: process.platform }),
    readLocalProviders: createLocalProviderReader(ports.localProviders, ports.log),
    log: ports.log,
    now: () => Date.now(),
  });
  let offLocalChange: (() => void) | null = null;
  return {
    start() {
      if (offLocalChange) return;
      ports.sync.start();
      recorder.start();
      offLocalChange = ports.onLocalChange(() => recorder.schedule());
    },
    stop() {
      offLocalChange?.();
      offLocalChange = null;
      recorder.stop();
      ports.sync.stop();
    },
    resumed(missed) {
      try {
        ports.sync.resumed(missed);
        recorder.schedule();
      } catch {
        ports.log.warn('provider use could not resume');
      }
    },
  };
}
