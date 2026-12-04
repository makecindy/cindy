/**
 * Shared global Skill preparation: the built-in Skill bundle publication, the legacy built-in link
 * migration and the shared home-level Skill links, under the stable-owner projection boundary
 * (release table row 25, 25b). Moved unchanged from `DesktopClaudeAuthAdapter.ensureSharedGlobalSkills`
 * and `runEnsureSharedGlobalSkills` (auth-adapters.ts) so the Node Host runs the same code; the
 * desktop binds the Electron values, the Host binds its own. The 60-second completion cache and the
 * once-per-set persistent warnings stay per instance, as they were per adapter instance.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertGhostSkillProjectionBoundaryStableForOwner, withSharedGlobalSkillProjectionMutation } from '../authBoundaryQuarantine.js';
import { createLogger } from '../logger.js';
import {
  builtInSkillsRoot,
  sharedBuiltInSkillsRoot,
} from './built-in-skill-activation.js';
import {
  migrateBuiltInGlobalSkillLinks,
  prepareBuiltInSkills,
} from './built-in-skills.js';
import { PreparationCache } from './preparation-cache.js';
import {
  prepareSharedGlobalSkillLinks,
  SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE,
  sharedGlobalSkillLinksFingerprint,
} from './shared-global-skills.js';

const BUILT_IN_MANIFEST_FILE = '.cindy-system-skills.json';
const BUILT_IN_ACTIVE_LINK = '.active';
/** Owner, settings, top-level root mtimes, and built-in manifest/.active are in the key. */
const SHARED_SKILLS_PREPARATION_TTL_MS = 60_000;

async function builtInManifestFingerprint(userDataDir: string, appDataDir: string): Promise<string | null> {
  const root = appDataDir ? sharedBuiltInSkillsRoot(appDataDir) : builtInSkillsRoot(userDataDir);
  if (!root) return null;
  const manifestPath = path.join(root, BUILT_IN_MANIFEST_FILE);
  const activePath = path.join(root, BUILT_IN_ACTIVE_LINK);
  const [manifestStamp, activeStamp] = await Promise.all([
    fsp.stat(manifestPath, { bigint: true }).then(
      (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      () => null,
    ),
    fsp.lstat(activePath, { bigint: true }).then(
      async (stat) => {
        const target = stat.isSymbolicLink() ? await fsp.readlink(activePath).catch(() => null) : null;
        return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${target ?? ''}`;
      },
      () => null,
    ),
  ]);
  return manifestStamp === null && activeStamp === null
    ? null
    : `${manifestStamp ?? ''}|${activeStamp ?? ''}`;
}

/**
 * Same scope as the adapter's: these warnings carry user-chosen Skill names and absolute paths and
 * stay out of log upload (`log-upload/sourceAllowlist` DENIED_SUB_SCOPES).
 */
const assetPrepLog = createLogger('auth-adapters:asset-prep');

/**
 * The active owner, its cache key and whether it is still current. Moved unchanged from auth-adapters.ts,
 * where the Codex asset preparation uses it too; the Node Host binds it as the preparation scope.
 */
export function preparationScope(): { key: string; ownerId: string | null; current: () => boolean } {
  const owner = getActiveAppSession();
  return {
    key: JSON.stringify([owner.dataOwnerId, owner.generation, isAppSessionBoundaryPending()]),
    ownerId: owner.dataOwnerId,
    current: () => {
      const latest = getActiveAppSession();
      return !isAppSessionBoundaryPending() && latest.generation === owner.generation
        && latest.dataOwnerId === owner.dataOwnerId;
    },
  };
}

export interface SharedGlobalSkillsPreparationPorts {
  /** The active owner, its cache key and whether it is still current (auth-adapters `preparationScope`). */
  preparationScope(): { key: string; ownerId: string | null; current(): boolean };
  /** The built-in Skill bundle this build carries. */
  bundledSystemSkillsRoot(): string;
  userDataDir(): string;
  appDataDir(): string;
}

export function createSharedGlobalSkillsPreparation(ports: SharedGlobalSkillsPreparationPorts): {
  /** Resolves with whether the projection is clean; warnings mean some links may be missing. */
  ensureSharedGlobalSkills(): Promise<boolean>;
} {
  const sharedSkillsPreparation = new PreparationCache(SHARED_SKILLS_PREPARATION_TTL_MS);
  /** Last reported set of persistent projection warnings; each set is logged once. */
  let reportedPersistentSkillWarnings = '[]';

  async function readFingerprint(): Promise<string> {
    // Run sequentially so peak filesystem concurrency stays strictly <= 4 lanes (§8.7).
    const linksFingerprint = await sharedGlobalSkillLinksFingerprint();
    const manifestStamp = await builtInManifestFingerprint(ports.userDataDir(), ports.appDataDir());
    return JSON.stringify([linksFingerprint, manifestStamp]);
  }

  async function ensureSharedGlobalSkills(): Promise<boolean> {
    const scope = ports.preparationScope();
    // The opt-in setting, root listings, and built-in manifest/.active stamp are part of the
    // key so a cached completion never hides a crossAgentSyncEnabled toggle, an added/removed
    // global skill, or a built-in bundle update.
    const fingerprint = await readFingerprint();
    const keyFor = (value: string) => JSON.stringify([scope.key, value]);
    return sharedSkillsPreparation.ensure(keyFor(fingerprint), async () => {
      const verified = await runEnsureSharedGlobalSkills(scope, fingerprint);
      return verified !== null && scope.current() ? keyFor(verified) : false;
    });
  }

  async function runEnsureSharedGlobalSkills(
    scope: ReturnType<typeof preparationScope>, initialFingerprint: string,
  ): Promise<string | null> {
    const { ownerId } = scope;
    try {
      const result = await withSharedGlobalSkillProjectionMutation(ownerId, async () => {
        // Bundle publication keeps every managed Agent link on one stable
        // active pointer. The stable-owner boundary prevents a passive profile
        // from participating in that transaction.
        const preparedBuiltIns = await prepareBuiltInSkills({
          bundledRoot: ports.bundledSystemSkillsRoot(),
          userDataDir: ports.userDataDir(),
          appDataDir: ports.appDataDir(),
        });
        let before = initialFingerprint;
        for (let pass = 0; ; pass++) {
          const migrationWarnings = preparedBuiltIns.projectionSafe
            ? await migrateBuiltInGlobalSkillLinks({ userDataDir: ports.userDataDir(), appDataDir: ports.appDataDir() })
            : [];
          const sharedProjection = await prepareSharedGlobalSkillLinks({
            assertOwnerStable: () => assertGhostSkillProjectionBoundaryStableForOwner(ownerId),
          });
          const persistentWarnings = [
            ...(preparedBuiltIns.persistentWarnings ?? []),
            ...sharedProjection.persistentWarnings,
          ];
          const persistent = new Set(persistentWarnings);
          const warnings = [
            ...preparedBuiltIns.warnings.filter((warning) => !persistent.has(warning)),
            ...migrationWarnings,
            ...sharedProjection.warnings.filter((warning) => !persistent.has(warning)),
          ];
          if (warnings.length || !scope.current()) {
            return { warnings, persistentWarnings, verified: null };
          }
          const after = await readFingerprint();
          if (before === after) return { warnings, persistentWarnings, verified: after };
          // Recheck migration and links against the changed roots once, under the same lease.
          if (pass === 1 || !scope.current()) return { warnings, persistentWarnings, verified: null };
          before = after;
        }
      });
      for (const warning of result.warnings) {
        assetPrepLog.warn('shared global skill warning', { warning });
      }
      // The sync opt-out and user-owned conflicting paths are stable state, not failures:
      // report each distinct set once and let the completion cache hold past them.
      const persistentSignature = JSON.stringify([...result.persistentWarnings].sort());
      if (persistentSignature !== reportedPersistentSkillWarnings) {
        reportedPersistentSkillWarnings = persistentSignature;
        for (const warning of result.persistentWarnings) {
          if (warning === SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE) {
            assetPrepLog.info('shared global skill notice', { warning });
          } else {
            assetPrepLog.warn('shared global skill warning', { warning });
          }
        }
      }
      return result.verified;
    } catch (error) {
      assetPrepLog.warn('prepare shared global skills failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  return { ensureSharedGlobalSkills };
}
