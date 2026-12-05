/**
 * Read-only projections for the 6 client-mode `ghosts:*` S:mirror channels and the
 * composer list. Both feed the desktop's synchronous mirror cache
 * (`GET /api/ghosts/mirrors`, `POST /api/ghosts/composer-list`) and perform zero
 * writes, so they stay usable while the profile is held for coexistence.
 *
 * The write/command surface of the 19 generic `ghosts:*` IPC channels lands in 4B-5
 * and extends this module; keeping only the read projections here means this file
 * has no unused handlers or validator wiring.
 */

import path from 'node:path';

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

import {
  projectGhostComposerEntries,
  type GhostComposerEntry,
} from '../../../desktop/src/shared/ghostComposer.js';
import type { HomePluginRecommendationsSnapshot } from '../../../desktop/src/shared/homePluginRecommendations.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import {
  listBuiltinSeedIds,
  listEnterpriseSeedIds,
  listRestorableBuiltinGhosts,
  type ProvisionIdentity,
  type RestorableBuiltinGhost,
} from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { loadGhostRecentIds } from '../../../desktop/src/main/cindy-brain/ghostRecentUsageStore.js';
import { buildGhostRecommendationSnapshot } from '../../../desktop/src/main/cindy-brain/ghostRecommendationSnapshot.js';
import { readGhostRecommendationEntries } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { projectVisibleGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadProjection.js';
import { loadGhostUnread, type GhostUnreadEntry } from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.js';
import {
  listDisabledGhostIdsForWorkdir,
  readAllDisabledGhostIdsByWorkdir,
} from '../../../desktop/src/main/cindy-brain/ghostWorkdirPrefs.js';
import {
  readAllPluginTaskConfigsStrict,
  type PluginTaskConfig,
} from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostPluginRuntime } from './runtime.js';

type PluginRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;

export interface GhostMirrorsSnapshot {
  recommendations: HomePluginRecommendationsSnapshot;
  recentUsage: { ids: string[] };
  unread: { entries: GhostUnreadEntry[] };
  builtinStatus: {
    builtinIds: string[];
    enterpriseIds: string[];
    restorable: RestorableBuiltinGhost[];
  };
  workdirPrefs: {
    disabledByWorkdir: Record<string, string[]>;
  };
  errandPrefs: {
    byGhostId: Record<string, PluginTaskConfig>;
    auxiliaryModelLabel: string | null;
    /**
     * True only when both preference sources were read. A missing or unreadable
     * file is not an authoritative empty configuration; the desktop keeps its
     * editor locked until a later snapshot says otherwise.
     */
    ready: boolean;
  };
}

export interface HostGhostsIpcServiceDeps {
  getPlugins(): PluginRuntime | null;
  getOwnerId(): string | null;
  getProvisionIdentity(): ProvisionIdentity | null;
  getBuiltinGhostsDir(): string;
  getAuxiliaryModelLabel(): string | null;
  log?: Logger;
}

export function createHostGhostsIpcService(deps: HostGhostsIpcServiceDeps) {
  const log = deps.log ?? createLogger('host-ghosts-ipc');

  function requireRuntime(): PluginRuntime {
    const runtime = deps.getPlugins();
    if (!runtime || !runtime.current()) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin runtime is not ready');
    }
    return runtime;
  }

  function builtinSeedRootDirs(): string[] {
    const base = deps.getBuiltinGhostsDir();
    return [path.join(base, 'official'), path.join(base, 'xd')];
  }

  /**
   * Roster for the two held-profile reads. `readOnly` projects the instance
   * registry in memory, so a missing `plugin-instances.v2.json` is not rebuilt
   * and no retirement record is created just by reading the mirrors.
   */
  function availableGhostsOf(runtime: PluginRuntime, readOnly = false): InstalledGhost[] {
    return readOnly ? runtime.availableGhostsReadOnly() : runtime.availableGhosts();
  }

  function buildRecommendationsSnapshot(runtime: PluginRuntime): HomePluginRecommendationsSnapshot {
    try {
      return buildGhostRecommendationSnapshot(
        deps.getOwnerId(),
        availableGhostsOf(runtime, true),
        readGhostRecommendationEntries(),
        loadGhostRecentIds(),
      );
    } catch {
      log.warn('ghost recommendation snapshot unavailable');
      return { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null };
    }
  }

  function readVisibleUnread(runtime: PluginRuntime): GhostUnreadEntry[] {
    try {
      return projectVisibleGhostUnread(loadGhostUnread(), availableGhostsOf(runtime, true));
    } catch (error) {
      log.warn('ghost unread read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  function readMirrorsSnapshot(): GhostMirrorsSnapshot {
    const runtime = deps.getPlugins();
    if (!runtime || !runtime.current()) {
      return {
        recommendations: { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null },
        recentUsage: { ids: [] },
        unread: { entries: [] },
        builtinStatus: { builtinIds: [], enterpriseIds: [], restorable: [] },
        workdirPrefs: { disabledByWorkdir: {} },
        errandPrefs: { byGhostId: {}, auxiliaryModelLabel: deps.getAuxiliaryModelLabel(), ready: false },
      };
    }

    let recentIds: string[] = [];
    try {
      recentIds = loadGhostRecentIds();
    } catch (error) {
      log.warn('ghost recent usage read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let builtinStatus: GhostMirrorsSnapshot['builtinStatus'] = {
      builtinIds: [],
      enterpriseIds: [],
      restorable: [],
    };
    try {
      const seedRootDirs = builtinSeedRootDirs();
      builtinStatus = {
        builtinIds: listBuiltinSeedIds(seedRootDirs).filter((id) => runtime.isAvailableForSessionReadOnly(id)),
        enterpriseIds: listEnterpriseSeedIds(seedRootDirs, log).filter((id) => runtime.isAvailableForSessionReadOnly(id)),
        restorable: listRestorableBuiltinGhosts({
          seedRootDirs,
          repoRootDir: runtime.root('cindy-brain'),
          identity: deps.getProvisionIdentity(),
          log,
        }).filter((ghost) => runtime.isAvailableForSessionReadOnly(ghost.id)),
      };
    } catch (error) {
      log.warn('ghost builtin status read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let disabledByWorkdir: Record<string, string[]> = {};
    try {
      disabledByWorkdir = readAllDisabledGhostIdsByWorkdir();
    } catch (error) {
      log.warn('ghost workdir prefs read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // A read failure is not an empty configuration: keep the slice explicitly
    // non-authoritative so a whole-card save cannot erase the saved model.
    let errandPrefs: GhostMirrorsSnapshot['errandPrefs'] = {
      byGhostId: {},
      auxiliaryModelLabel: deps.getAuxiliaryModelLabel(),
      ready: false,
    };
    try {
      errandPrefs = {
        byGhostId: readAllPluginTaskConfigsStrict(),
        auxiliaryModelLabel: deps.getAuxiliaryModelLabel(),
        ready: true,
      };
    } catch (error) {
      log.warn('ghost errand prefs read failed; snapshot stays non-authoritative', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      recommendations: buildRecommendationsSnapshot(runtime),
      recentUsage: { ids: recentIds },
      unread: { entries: readVisibleUnread(runtime) },
      builtinStatus,
      workdirPrefs: { disabledByWorkdir },
      errandPrefs,
    };
  }

  function listComposerGhosts(workingDir?: unknown): GhostComposerEntry[] {
    if (
      workingDir !== undefined &&
      (typeof workingDir !== 'string' || workingDir.length > 32_768 || workingDir.includes('\0'))
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid working directory');
    }
    const runtime = requireRuntime();
    const disabled =
      typeof workingDir === 'string' && workingDir.trim().length > 0
        ? listDisabledGhostIdsForWorkdir(workingDir)
        : [];
    return projectGhostComposerEntries(availableGhostsOf(runtime, true), disabled);
  }

  return {
    readMirrorsSnapshot,
    listComposerGhosts,
  };
}

/**
 * The composer list is account-bound: the desktop sends the authoritative owner it showed to
 * the renderer, and a reply is only produced for that same owner. A missing stamp fails closed.
 */
export function assertGhostComposerOwner(
  requested: { ownerId?: unknown; ownerGeneration?: unknown } | undefined,
  current: HostIpcOwnerStamp,
): void {
  if (!requested || typeof requested.ownerId !== 'string'
    || typeof requested.ownerGeneration !== 'number' || !Number.isFinite(requested.ownerGeneration)
    || requested.ownerId !== current.dataOwnerId || requested.ownerGeneration !== current.ownerGeneration) {
    throwIpcError('OWNER_CHANGED', 'Active account changed');
  }
}

export type HostGhostsIpcService = ReturnType<typeof createHostGhostsIpcService>;
