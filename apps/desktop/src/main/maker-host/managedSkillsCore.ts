import { AsyncLocalStorage } from 'node:async_hooks';
import { readDisabledSkillPathsForListing, skillActivationKey } from '../skillhub/activationPreferences.js';
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
} from '../appSessionState.js';
import type { AgentDeps } from '@cindy/maker-core';
import { builtInSkillDescriptorsAsync, sharedBuiltInSkillsRoot, type BuiltInSkillDescriptor } from './built-in-skills.js';
import { hasTrustedFirstPartySource, isTrustedPublicCindyResource } from '../cindy-brain/ghostFirstPartyPrivilege.js';
import type { GhostFirstPartyFactsLoad, GhostFirstPartyFactsPurpose } from '../cindy-brain/ghostFirstPartyFacts.js';
import { installedGhostStoragePart, pluginInstallStoragePart } from '../../shared/pluginIdentity.js';
import type { ApprovedPluginSkillSnapshot } from '../cindy-brain/ghostInstallReceipt.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import { getAppDataDir, getUserDataDir } from '../userDataPath.js';

const MANAGED_SKILL_IO_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

type ListedPluginSkillSnapshot = ApprovedPluginSkillSnapshot & {
  items: ReadonlyArray<{ dir: string; name: string; description?: string }>;
};

interface ManagedSkillsRequestScope {
  onApprovedSnapshot?: (snapshot: ListedPluginSkillSnapshot) => void;
  passiveListing: boolean;
  builtInDescriptors: Map<string, Promise<BuiltInSkillDescriptor[]>>;
  managedSkillsByInstance: WeakMap<object, Map<string, Promise<ManagedSkill[]>>>;
}

const managedSkillsRequestScope = new AsyncLocalStorage<ManagedSkillsRequestScope>();

/**
 * Request-scoped deduplication for a single IPC listing request.
 * Shares freshly verified built-in descriptors and managed skills across sub-stages
 * (`global-assets`, `identity`, `scan`, official attestation) without caching across requests.
 */
export function runWithManagedSkillsRequestScope<T>(
  fn: () => Promise<T>,
  { passiveListing = false, onApprovedSnapshot }: Pick<ManagedSkillsRequestScope, 'onApprovedSnapshot'> & { passiveListing?: boolean } = {},
): Promise<T> {
  return managedSkillsRequestScope.run(
    {
      passiveListing, onApprovedSnapshot,
      builtInDescriptors: new Map(),
      managedSkillsByInstance: new WeakMap(),
    },
    fn,
  );
}

/** Read verified built-in descriptors once per active request scope; never cached across requests. */
export function readBuiltInSkillDescriptorsInRequestScope(
  userDataDir: string,
  appDataDir?: string,
): Promise<BuiltInSkillDescriptor[]> {
  const scope = managedSkillsRequestScope.getStore();
  if (!scope) return builtInSkillDescriptorsAsync(userDataDir, appDataDir);
  const key = `${userDataDir}\0${appDataDir ?? ''}`;
  const existing = scope.builtInDescriptors.get(key);
  if (existing) return existing;
  const pending = builtInSkillDescriptorsAsync(userDataDir, appDataDir).catch((error) => {
    if (scope.builtInDescriptors.get(key) === pending) scope.builtInDescriptors.delete(key);
    throw error;
  });
  scope.builtInDescriptors.set(key, pending);
  return pending;
}

/**
 * Cindy-managed Skills (built-in and approved plugin Skills), shared by Desktop
 * and the Node Host. Moved verbatim from managed-skills.ts; the plugin registry
 * reads arrive as ports and the two roots come from the injected directories.
 */
export interface ManagedSkillsPorts {
  listApprovedPluginSkills?(): Promise<readonly ListedPluginSkillSnapshot[]>;
  /** Installed plugins available to the active owner (Desktop: listAvailableGhostsAsync). */
  listAvailableGhosts(): Promise<InstalledGhost[]>;
  /** Re-verifies an approved Skill snapshot against its install receipt. */
  getGhostManager(): { verifyApprovedSkillSnapshot(ghost: InstalledGhost): Promise<boolean> };
  /** First-party facts for a plugin instance (Desktop: loadGhostFirstPartyFactsForGhost). */
  loadGhostFirstPartyFactsForGhost(ghostId: string, purpose: GhostFirstPartyFactsPurpose): GhostFirstPartyFactsLoad;
}

export type ManagedSkill = Awaited<ReturnType<NonNullable<AgentDeps['getManagedSkills']>>>[number] & { cindyOfficial: boolean };

interface ManagedSkillCandidate {
  directory: string;
  name: string;
  namespace: string;
  cindyOfficial: boolean;
  description?: string;
}

async function readManagedSkillCandidate(candidate: ManagedSkillCandidate): Promise<ManagedSkill | null> {
  try {
    // Bind the verified source itself, not a mutable discovery projection.
    const file = await fsp.realpath(path.join(candidate.directory, 'SKILL.md'));
    const { data } = matter(await fsp.readFile(file, 'utf8'));
    return {
      kind: 'agent-skill',
      cindyOfficial: candidate.cindyOfficial,
      name: candidate.name,
      description:
        candidate.description ??
        (typeof data.description === 'string' ? data.description.trim() : undefined),
      source: 'skill',
      scope: 'user',
      path: file,
      enabled: true,
      claudeCommandName: `${candidate.namespace}:${candidate.name}`,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

export function createManagedSkills(ports: ManagedSkillsPorts) {
  const instanceToken = {};

  /** Ownership roots for retiring private Codex links, never directories to scan. */
  async function cindyManagedSkillRoots(): Promise<string[]> {
    return [getUserDataDir(), sharedBuiltInSkillsRoot(getAppDataDir())];
  }

  const computeCindyManagedSkills = async (owner: string): Promise<ManagedSkill[]> => {
    const request = managedSkillsRequestScope.getStore();
    const passive = request?.passiveListing === true;
    // Resolve the regular manager before listing, as on the desktop.
    const manager = passive ? undefined : ports.getGhostManager();
    const [builtIns, availableGhosts] = await Promise.all([
      readBuiltInSkillDescriptorsInRequestScope(getUserDataDir(), getAppDataDir()),
      manager ? ports.listAvailableGhosts() : [],
    ]);
    const candidates: ManagedSkillCandidate[] = builtIns.map((skill) => ({
      directory: skill.absolutePath,
      name: skill.name,
      namespace: 'cindy',
      cindyOfficial: true,
    }));

    if (passive) {
      for (const snapshot of await ports.listApprovedPluginSkills?.() ?? []) {
        request?.onApprovedSnapshot?.(snapshot);
        for (const item of snapshot.items) candidates.push({
          directory: path.join(snapshot.root, item.dir), name: item.name, description: item.description,
          namespace: 'cindy-plugin-' + pluginInstallStoragePart(snapshot.relId), cindyOfficial: false,
        });
      }
    }

    // Reuse receipt verification. Occupants preserved in the projection directory
    // (real directories, foreign links, stale slots) are not an approval catalog.
    const skillGhosts = availableGhosts.filter((ghost) => ghost.enabled && Boolean(ghost.approvedSkillRoot));
    const verifiedFlags = await mapWithConcurrency(
      skillGhosts,
      MANAGED_SKILL_IO_CONCURRENCY,
      (ghost) => manager?.verifyApprovedSkillSnapshot(ghost) ?? Promise.resolve(false),
    );

    for (let i = 0; i < skillGhosts.length; i += 1) {
      if (!verifiedFlags[i]) continue;
      const ghost = skillGhosts[i]!;
      const loaded = ports.loadGhostFirstPartyFactsForGhost(installedGhostStoragePart(ghost), 'runtime');
      const cindyOfficial = loaded.kind === 'ready' && loaded.facts.installOrigin === 'manual' &&
        loaded.facts.namespace === null && (isTrustedPublicCindyResource(loaded.facts) ||
          (loaded.facts.builtin && loaded.facts.trustedSource?.kind === 'builtin-official' &&
            hasTrustedFirstPartySource(loaded.facts)));
      for (const item of ghost.manifest.skill?.items ?? []) {
        candidates.push({
          directory: path.join(ghost.approvedSkillRoot!, item.dir),
          name: item.name,
          namespace: `cindy-plugin-${installedGhostStoragePart(ghost)}`,
          cindyOfficial,
          description: item.description,
        });
      }
    }

    const loadedSkills = await mapWithConcurrency(
      candidates,
      MANAGED_SKILL_IO_CONCURRENCY,
      readManagedSkillCandidate,
    );
    const skills = loadedSkills.filter((skill): skill is ManagedSkill => skill !== null);
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Skill owner changed during discovery');
    return skills;
  };

  const listCindyManagedSkills = async (): Promise<ManagedSkill[]> => {
    const owner = activeOwnerScopeKey();
    if (isAppSessionBoundaryPending()) throw new Error('Skill owner is changing');
    const scope = managedSkillsRequestScope.getStore();
    if (!scope) return computeCindyManagedSkills(owner);
    let byOwner = scope.managedSkillsByInstance.get(instanceToken);
    if (!byOwner) {
      byOwner = new Map();
      scope.managedSkillsByInstance.set(instanceToken, byOwner);
    }
    const existing = byOwner.get(owner);
    if (existing) {
      const skills = await existing;
      if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throw new Error('Skill owner changed during discovery');
      }
      return skills;
    }
    const pending = computeCindyManagedSkills(owner).catch((error) => {
      if (byOwner!.get(owner) === pending) byOwner!.delete(owner);
      throw error;
    });
    byOwner.set(owner, pending);
    return pending;
  };

  /** Attest from the actual installed source, never from a name or skill frontmatter. */
  async function markCindyOfficialSkills<T extends { path?: string }>(
    skills: readonly T[], remoteHostId?: string,
  ): Promise<Array<T & { cindyOfficial: boolean; enabled?: boolean }>> {
    // SSH paths belong to that machine; local installations cannot attest them.
    return attestCindyOfficialSkillsAsync(skills, remoteHostId ? [] : await listCindyManagedSkills(), remoteHostId);
  }

  return { cindyManagedSkillRoots, listCindyManagedSkills, markCindyOfficialSkills };
}

export async function attestCindyOfficialSkillsAsync<T extends { path?: string }>(
  skills: readonly T[],
  managed: readonly { cindyOfficial?: boolean; path?: string }[],
  remoteHostId?: string,
): Promise<Array<T & { cindyOfficial: boolean; enabled?: boolean }>> {
  if (remoteHostId) {
    return skills.map((skill) => ({ ...skill, cindyOfficial: false }));
  }
  const officialPaths = new Set(
    managed.filter((skill) => skill.cindyOfficial).map((skill) => skill.path),
  );
  const disabled = new Set(readDisabledSkillPathsForListing());
  if (officialPaths.size === 0 && disabled.size === 0) {
    return skills.map((skill) => ({ ...skill, cindyOfficial: false }));
  }

  const resolvedRealPaths = new Map<string, string | null>();
  if (officialPaths.size > 0) {
    const uniquePaths = [...new Set(skills.map((skill) => skill.path).filter((p): p is string => Boolean(p)))];
    const resolved = await mapWithConcurrency(
      uniquePaths,
      MANAGED_SKILL_IO_CONCURRENCY,
      async (skillPath) => {
        try {
          return await fsp.realpath(skillPath);
        } catch {
          return null;
        }
      },
    );
    for (let i = 0; i < uniquePaths.length; i += 1) {
      resolvedRealPaths.set(uniquePaths[i]!, resolved[i]!);
    }
  }

  return skills.map((skill) => {
    const resolved = skill.path ? resolvedRealPaths.get(skill.path) ?? null : null;
    const cindyOfficial = Boolean(resolved && officialPaths.has(resolved));
    return {
      ...skill,
      cindyOfficial,
      ...(disabled.size > 0 && skill.path && disabled.has(skillActivationKey(skill.path))
        ? { enabled: false }
        : {}),
    };
  });
}

export function attestCindyOfficialSkills<T extends { path?: string }>(skills: readonly T[],
  managed: readonly { cindyOfficial?: boolean; path?: string }[], remoteHostId?: string) {
  const officialPaths = new Set(remoteHostId ? [] :
    managed.filter(skill => skill.cindyOfficial).map(skill => skill.path));
  const disabled = new Set(remoteHostId ? [] : readDisabledSkillPathsForListing());
  return skills.map(skill => {
    let cindyOfficial = false;
    // Attest by the resolved file, but keep the discovered path as the Skill's identity:
    // a task frozen with the lexical (symlink) path must still match it on resume.
    if (!remoteHostId && skill.path && officialPaths.size > 0) {
      try {
        cindyOfficial = officialPaths.has(fs.realpathSync.native(skill.path));
      } catch { /* Missing source. */ }
    }
    return { ...skill, cindyOfficial,
      ...(!remoteHostId && disabled.size > 0 && skill.path && disabled.has(skillActivationKey(skill.path)) ? { enabled: false } : {}),
    };
  });
}
