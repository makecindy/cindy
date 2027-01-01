import type { CustomProviderConfig } from '@cindy/model-providers';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { listCustomProviders, validateCustomProviderConfig } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { parseRuntimeKeys, type ProviderMutationCore } from '../../../desktop/src/main/maker-ipc/providerMutationCore.js';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import {
  isSharedByKeySync, readKeySyncKeys, type KeySyncLocalSources,
} from '../../../desktop/src/main/provider-keys/keySyncLocal.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { providerWriters, type WriterSource } from './wiring/profile-models.js';

type RuntimeKeys = NonNullable<ReturnType<typeof parseRuntimeKeys>>;

export function hostProviderKeySources(s: WriterSource, ports: {
  ready(): boolean;
  assertWritable(): void;
}): KeySyncLocalSources {
  const config = () => s.providerConfig ?? throwIpcError('PRECONDITION_FAILED', 'Provider settings are not ready');
  async function write(
    input: CustomProviderConfig,
    keyInput: Record<string, string>,
    creating: boolean,
    work: (core: ProviderMutationCore, keys: RuntimeKeys) => Promise<{ ok: boolean }>,
  ): Promise<boolean> {
    const validation = validateCustomProviderConfig(input, creating ? undefined : { allowLegacyXai: true });
    if (!validation.ok) throwIpcError(validation.code, validation.message);
    const keys = parseRuntimeKeys(keyInput) ?? throwIpcError('INVALID_PARAMS', 'invalid provider runtime keys');
    const current = config();
    const owner = activeOwnerScopeKey();
    const admitWrite = () => {
      ports.assertWritable();
      if (activeOwnerScopeKey() !== owner || s.providerConfig !== current) throwIpcError('OWNER_CHANGED', 'Active account changed');
    };
    admitWrite();
    const admin = providerWriters(s).admin ?? throwIpcError('PRECONDITION_FAILED', 'Provider settings are not ready');
    return (await admin.run({ config: current, admitWrite }, (core) => work(core, keys))).ok;
  }
  return {
    configs: async () => (ports.ready() ? listCustomProviders() : null),
    eligible: (provider) => isSharedByKeySync(provider, getActiveCatalog().providers),
    hydrate: (provider) => config().customProviderHeaders.hydrateCustomProviderHeaders(provider),
    keys: (providerId) => readKeySyncKeys((agent) => config().readKey(providerId, agent)),
    create: (provider, keys) => write(provider, keys, true, (core, parsed) => core.createCustomProvider(provider, parsed, {})),
    update: (provider, keys) => write(provider, keys, false, (core, parsed) => core.updateCustomProvider(provider, parsed, {})),
  };
}
