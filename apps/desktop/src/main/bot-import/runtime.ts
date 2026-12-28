import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { botEnvironmentSecretIo } from '../secrets/providerSecretStore.js';
import { companionEnvironmentKey, createCompanionEnvironmentStore } from './environment.js';
import { removeImportedMemoryMedia } from './memoryMedia.js';
import { createCompanionRuntime } from './runtimeCore.js';
import { CompanionImportError } from './types.js';

export const companionEnvironmentStore = createCompanionEnvironmentStore({
  has: key => botEnvironmentSecretIo.has(key),
  read: (key, assertOwner) => botEnvironmentSecretIo.read(key, assertOwner),
  write: (key, value, assertOwner) => botEnvironmentSecretIo.write(key, value, assertOwner),
  remove: key => botEnvironmentSecretIo.remove(key),
  writeResource: (key, id, chunks, assertOwner) => botEnvironmentSecretIo.writeResource(key, id, chunks, assertOwner),
  readResource: (key, id, digest, assertOwner) => botEnvironmentSecretIo.readResource(key, id, digest, assertOwner),
  async removeResources(botId, assertOwner) {
    await removeImportedMemoryMedia(botId, assertOwner);
    await botEnvironmentSecretIo.removeResourceFiles(companionEnvironmentKey(botId), assertOwner);
  },
});

export const {
  finishCompanionEnvironmentRemoval, recoverCompanionEnvironmentRemovals, readCompanionSessionScope,
  readCompanionSessionEnvironment, readCompanionSessionDiscovery, resolveCompanionRuntimeEnvironment,
} = createCompanionRuntime({
  environment: () => companionEnvironmentStore,
  captureOwner() {
    const scope = activeOwnerScopeKey();
    const assert = () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) throw new CompanionImportError('OWNER_CHANGED');
    };
    assert();
    return { scope, root: ownerScopedUserDataPath(), assert };
  },
});
