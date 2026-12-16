import path from 'node:path';

import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';
import {
  readCustomProviderKey,
  removeCustomProviderKey,
  storeCustomProviderKey,
} from '../secrets/providerSecretStore.js';
import {
  createCustomProvider,
  deleteCustomProvider,
  listCustomProviders,
  updateCustomProvider,
} from './custom-provider-store.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  migrateLegacyMagpieProviderId,
  type MigrateLegacyMagpieProviderResult,
} from './magpie-provider-migration.js';

const log = desktopMakerLogger.child('magpie-provider-startup-migration');

export async function runLegacyMagpieProviderMigrationForCurrentOwner(
  assertWritable?: () => void,
): Promise<MigrateLegacyMagpieProviderResult> {
  try {
    const ownerRoot = path.dirname(ownerScopedUserDataPath('model-disable-prefs.json'));
    const result = await migrateLegacyMagpieProviderId({
      ownerRoot,
      listProviders: listCustomProviders,
      saveProvider: async (config) => {
        await createCustomProvider(config, Date.now(), assertWritable ? { assertWritable } : undefined);
      },
      updateProvider: async (config) => {
        await updateCustomProvider(config.id, config, Date.now(), assertWritable ? { assertWritable } : undefined);
      },
      deleteProvider: async (providerId) => {
        await deleteCustomProvider(providerId, assertWritable ? { assertWritable } : undefined);
      },
      readSecret: async (providerId, agent) => readCustomProviderKey(providerId, agent),
      writeSecret: async (providerId, agent, secret) => {
        storeCustomProviderKey(providerId, agent, secret);
      },
      deleteSecret: async (providerId, agent) => {
        removeCustomProviderKey(providerId, agent);
      },
    });
    if (result.migrated) {
      log.info('migrated legacy Magpie provider to canonical id', {
        fromId: result.fromId,
        toId: result.toId,
        remappedFiles: result.remappedFiles,
      });
    }
    return result;
  } catch (err) {
    log.warn('legacy Magpie provider startup migration failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { migrated: false, remappedFiles: [] };
  }
}
