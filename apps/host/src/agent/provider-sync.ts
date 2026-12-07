import {
  AccountPreferenceError,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { createProviderSync, type ProviderSync } from '../../../desktop/src/main/provider-sync/providerSyncCore.js';
import { createProviderSyncFileStorage, providerSyncFileName } from '../../../desktop/src/main/provider-sync/providerSyncStorage.js';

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
}

export function createHostProviderSync(ports: {
  facts(): HostProviderSyncFacts;
  request: ChatRequest;
  assertWritable(): void;
  log: Log;
}): ProviderSync {
  const endpoint = () => ports.facts().endpoint || null;
  const account = () => {
    const facts = ports.facts();
    return facts.signedIn && facts.endpoint ? JSON.stringify([facts.owner, facts.realm, facts.endpoint]) : null;
  };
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
    now: () => Date.now(),
    log: ports.log,
  });
}
