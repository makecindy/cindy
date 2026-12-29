import path from 'node:path';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientUserId, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { getBotAuthorizationService } from '../../../desktop/src/main/maker-ipc/botAuthorizationService.js';
import { relocatePluginTaskOwnership, clearArchivedPluginPageActivity } from '../../../desktop/src/main/maker-ipc/pluginTaskArchiveCore.js';
import { relocateGhostUserDataResources } from '../../../desktop/src/main/cindy-brain/ghostUserDataRelocation.js';
import { relocatePluginImBindings } from '../../../desktop/src/main/im/shared/pluginImConnectionStoreCore.js';
import { isValidGhostSourceStateArchiveId } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import { relocateLibraryMetaOwner } from '../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { relocateLibraryStagingOwner } from '../../../desktop/src/main/cindy-brain/libraryStaging.js';
import { relocateGhostWorkdirPrefs } from '../../../desktop/src/main/cindy-brain/ghostWorkdirPrefs.js';
import { relocateGhostCindyPrefs } from '../../../desktop/src/main/cindy-brain/cindyPrefsStore.js';
import { relocateGhostErrandPrefs } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { relocateGhostPickedDirs } from '../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { relocateCompanionPayloadPlugins } from '../../../desktop/src/main/maker-host/runtime-plugin-settings.js';
import { relocateGhostMediaRefs } from '../../../desktop/src/main/cindy-media/ledger.js';
import { reassignGhostCards } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { relocateGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.js';
import { relocateGhostRecommendations } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { relocateGhostRecentUsage } from '../../../desktop/src/main/cindy-brain/ghostRecentUsageStore.js';
import type { createHostPluginRuntime } from './runtime.js';

export function configureHostPluginSourceArchive(runtime: Awaited<ReturnType<typeof createHostPluginRuntime>>,
  capture: () => { check(): void }) {
  const { root, ownerId, library, authorization, archiveServices: { handoff, bindingStore, taskPlugins } } = runtime;
  function guard(original = capture().check) {
    return () => {
      original();
      if (getCurrentDbClientUserId() !== ownerId || ownerScopedUserDataPath('libraries') !== root('libraries'))
        throw new Error('Plugin archive database or profile owner changed');
    };
  }
  runtime.manager.configureSourceArchive({
    captureArchiveAdmission: () => capture().check,
    settleMarketReplacement(id, change, revision, admission) {
      new PluginMarketLedger(root('plugin-market', 'ledger.v1.json')).settleReplacedRoute(id, change, revision, runtime.marketUser()?.id ?? ownerId, admission);
    },
    async onArchiveSourceState(from, to, admission) {
      const check = guard(admission);
      check();
      if (runtime.isPluginBusy(from) || runtime.isPluginBusy(to)) throw new Error('Plugin archive is waiting for active work');
      const unblock = handoff.blockForRelocation([from, to]);
      try {
        await authorization.withMutationLock(from, async () => {
          check();
          for (const id of [from, to]) {
            authorization.oauth.invalidateGhost(id);
            getBotAuthorizationService()?.invalidatePlugin(id);
            taskPlugins.dropGhost(id);
            library.setRelocating(id, true);
          }
          try {
            await library.disposeGhost(from);
            await library.disposeGhost(to);
            const db = getDbClient();
            await relocateGhostUserDataResources(from, to, {
              userDataPath: root, assertCurrent: check,
              imBindings(a, b) {
                const restore = isValidGhostSourceStateArchiveId(a);
                return relocatePluginImBindings(restore ? b : a, restore ? a : b, restore, check);
              },
              tasks: (a, b) => relocatePluginTaskOwnership(db, a, b),
              secrets: (a, b) => {
                runtime.secret.migrateGhostSecrets(a, b);
                authorization.oauth.relocateReconnectHints(a, b);
              },
              libraryBinding: (a, b) => bindingStore.relocateBinding(a, b),
              async libraryMeta(a, b) {
                const binding = await bindingStore.getBinding(b, { strict: true });
                check();
                await relocateLibraryMetaOwner(binding ? path.join(binding.root, b) : root('libraries', b), a, b, check);
                check();
                await relocateLibraryStagingOwner(root('library-staging', b), a, b, activeOwnerScopeKey(), check);
              },
              workdirPreferences: relocateGhostWorkdirPrefs, cindyPreferences: relocateGhostCindyPrefs,
              companionPayloadPreferences(a, b) {
                const restore = isValidGhostSourceStateArchiveId(a);
                return relocateCompanionPayloadPlugins(restore ? b : a, restore ? a : b, restore, check);
              },
              errandPreferences: relocateGhostErrandPrefs, pickedDirectories: relocateGhostPickedDirs,
              media: (a, b) => relocateGhostMediaRefs(a, b, db.drizzle),
              async cards(a, b) {
                await runtime.cards.relocateGhost(a, b);
                check();
                await reassignGhostCards(a, b);
              },
              unread: relocateGhostUnread, recommendations: relocateGhostRecommendations, recentUsage: relocateGhostRecentUsage,
            });
          } finally {
            try { await library.disposeGhost(from); await library.disposeGhost(to); }
            finally { library.setRelocating(from, false); library.setRelocating(to, false); }
          }
        });
        check();
        await authorization.cleanupSourceReferences(from, check, to);
        check();
      } finally { unblock(); }
    },
    async onCommittedSourceArchive(archive, admission) {
      const check = guard(admission);
      check();
      await clearArchivedPluginPageActivity(getDbClient(), archive);
      check();
    },
  });
}
