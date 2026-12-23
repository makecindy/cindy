import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertGhostSkillProjectionBoundaryStableForOwner, withSharedGlobalSkillProjectionMutation } from '../authBoundaryQuarantine.js';
import { createLogger } from '../logger.js';
import { measureTraceOperation } from '../performance-trace/measure.js';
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

const assetPrepLog = createLogger('auth-adapters:asset-prep');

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
  preparationScope(): { key: string; ownerId: string | null; current(): boolean };
  bundledSystemSkillsRoot(): string;
  userDataDir(): string;
  appDataDir(): string;
}

interface PreparationBatch {
  key: string;
  promise: Promise<void>;
  latestRequest: number;
  checkedThrough: number;
}

export function createSharedGlobalSkillsPreparation(ports: SharedGlobalSkillsPreparationPorts): {
  ensureSharedGlobalSkills(): Promise<void>;
} {
  const sharedSkillsPreparation = new PreparationCache(SHARED_SKILLS_PREPARATION_TTL_MS);
  let reportedPersistentSkillWarnings = '[]';
  let inFlight: PreparationBatch | undefined;
  let unverifiedSequence = 0;

  function readFingerprint(): Promise<string | null> {
    return measureTraceOperation('maker:list-agent-skills:fingerprint', async () => {
      const linksFingerprint = await sharedGlobalSkillLinksFingerprint();
      if (linksFingerprint === null) return null;
      const manifestStamp = await builtInManifestFingerprint(ports.userDataDir(), ports.appDataDir());
      return JSON.stringify([linksFingerprint, manifestStamp]);
    });
  }

  async function ensureSharedGlobalSkills(): Promise<void> {
    const scope = ports.preparationScope();
    if (!scope.current()) return ensureForScope(scope);
    if (inFlight?.key === scope.key) {
      const batch = inFlight;
      const request = ++batch.latestRequest;
      await batch.promise;
      if (request > batch.checkedThrough && scope.current()) return ensureSharedGlobalSkills();
      return;
    }
    const batch: PreparationBatch = {
      key: scope.key,
      latestRequest: 0,
      checkedThrough: 0,
      promise: Promise.resolve().then(() => ensureForScope(scope, batch)).finally(() => {
        if (inFlight === batch) inFlight = undefined;
      }),
    };
    inFlight = batch;
    return batch.promise;
  }

  async function ensureForScope(scope: ReturnType<typeof preparationScope>, batch?: PreparationBatch): Promise<void> {
    if (batch) batch.checkedThrough = batch.latestRequest;
    const fingerprint = await readFingerprint();
    const keyFor = (value: string) => JSON.stringify([scope.key, value]);
    const key = fingerprint === null ? `unverified:${++unverifiedSequence}` : keyFor(fingerprint);
    await sharedSkillsPreparation.ensure(key, async () => {
      const verified = await runEnsureSharedGlobalSkills(scope, fingerprint, batch);
      return verified !== null && scope.current() ? keyFor(verified) : false;
    });
  }

  async function runEnsureSharedGlobalSkills(
    scope: ReturnType<typeof preparationScope>, initialFingerprint: string | null, batch?: PreparationBatch,
  ): Promise<string | null> {
    const { ownerId } = scope;
    try {
      const result = await withSharedGlobalSkillProjectionMutation(ownerId, async () => {
        const preparedBuiltIns = await measureTraceOperation('maker:list-agent-skills:built-ins', () =>
          prepareBuiltInSkills({
            bundledRoot: ports.bundledSystemSkillsRoot(),
            userDataDir: ports.userDataDir(),
            appDataDir: ports.appDataDir(),
          }));
        let before = initialFingerprint;
        for (let pass = 0; ; pass++) {
          const migrationWarnings = preparedBuiltIns.projectionSafe
            ? await measureTraceOperation('maker:list-agent-skills:migrate', () =>
                migrateBuiltInGlobalSkillLinks({ userDataDir: ports.userDataDir(), appDataDir: ports.appDataDir() }))
            : [];
          const sharedProjection = await measureTraceOperation('maker:list-agent-skills:projection', () =>
            prepareSharedGlobalSkillLinks({
              assertOwnerStable: () => assertGhostSkillProjectionBoundaryStableForOwner(ownerId),
            }));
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
          if (before === null) {
            if (pass === 0 && sharedProjection.changed) continue;
            return { warnings, persistentWarnings, verified: null };
          }
          const checkingThrough = batch?.latestRequest ?? 0;
          const after = await readFingerprint();
          if (before === after) {
            if (batch) batch.checkedThrough = checkingThrough;
            return { warnings, persistentWarnings, verified: after };
          }
          if (pass === 1 || !scope.current()) return { warnings, persistentWarnings, verified: null };
          before = after;
        }
      });
      for (const warning of result.warnings) {
        assetPrepLog.warn('shared global skill warning', { warning });
      }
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
