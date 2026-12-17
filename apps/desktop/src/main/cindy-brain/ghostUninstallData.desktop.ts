import { ownerScopedUserDataPath } from '../appSessionState.js';
import type { Logger } from '../logger.js';
import { forgetPluginEngineAccountsOfPlugin } from '../plugin-engine-accounts/store.js';
import { removeGhostSecrets } from '../secrets/providerSecretStore.js';
import { createGhostKvStore, type GhostKvStore } from './ghostKvStore.js';
import { createMailDraftRecordStore } from './mailRecordStore.js';
import { createGhostUninstallDataCleanup } from './ghostUninstallDataCore.js';

export function createDesktopGhostUninstallDataCleanup(ports: {
  withCredentialMutation(id: string, remove: () => void): Promise<void>;
  publishedModels(): GhostKvStore;
  publishedHarnesses(): GhostKvStore;
  removeDownloads(id: string, assertCurrent: () => void): Promise<void>;
  removeHandoff(id: string, assertCurrent: () => void): Promise<void>;
  log: Logger;
}) {
  const kv = createGhostKvStore({ getRootDir: () => ownerScopedUserDataPath('ghost-kv'), log: ports.log });
  const mailRecords = createMailDraftRecordStore({ getRootDir: () => ownerScopedUserDataPath('ghost-mail-records'), log: ports.log });
  return createGhostUninstallDataCleanup({
    withCredentialMutation: (id, remove) => ports.withCredentialMutation(id, remove),
    removeSecrets: id => removeGhostSecrets(id, { requireRemoved: true }),
    stores: () => ({ kv, 'published-models': ports.publishedModels(), 'published-harnesses': ports.publishedHarnesses(), 'mail-records': mailRecords }),
    removeDownloads: (id, assertCurrent) => ports.removeDownloads(id, assertCurrent),
    privateFiles: id => ownerScopedUserDataPath('ghost-fs', id),
    removeHandoff: (id, assertCurrent) => ports.removeHandoff(id, assertCurrent),
    removeEngineAccounts: (id, assertCurrent) => forgetPluginEngineAccountsOfPlugin(id, assertCurrent),
    warn: (message, details) => ports.log.warn(message, details),
  });
}
