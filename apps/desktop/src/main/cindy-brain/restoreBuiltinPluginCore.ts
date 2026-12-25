import { pluginInstallStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostExclusiveMutation, GhostManager } from './GhostManager.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { clearBuiltinTombstone, listBuiltinSeedIds, provisionBuiltinGhosts, type ProvisionDeps, type BuiltinProvisionerLogger } from './builtinGhostProvisioner.js';

interface BuiltinRestoreEnvironment {
  assertAvailable(id: string): void;
  seedRoots(): string[];
  installationRoot(): string;
  begin(): { assertCurrent(): void; release(): void };
  reconcile(id: string): Promise<void>;
  log: BuiltinProvisionerLogger;
}

export async function restoreBuiltinPlugin(id: unknown, env: BuiltinRestoreEnvironment) {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
  }
  env.assertAvailable(id);
  if (!listBuiltinSeedIds(env.seedRoots()).includes(id)) {
    throwIpcError('NOT_FOUND', `意识 ${id} 不是内置种子`);
  }
  const lease = env.begin();
  try {
    lease.assertCurrent();
    clearBuiltinTombstone(env.installationRoot(), id, env.log);
    await env.reconcile(id);
    lease.assertCurrent();
    return { ok: true };
  } finally {
    lease.release();
  }
}

export async function withBuiltinChange<T>(manager: GhostManager, lifecycle: {
  hold(id: string): () => void;
  stop(id: string): Promise<void>;
  resume(ghost: InstalledGhost): void;
}, apply: (key: (rel: string) => string, before: (rel: string) => Promise<void>, restart: Set<string>) => Promise<T>) {
  const key = (rel: string) => manager.readInstanceForContent(rel)?.instanceKey ?? pluginInstallStoragePart(rel);
  const held = new Map<string, { release(): void; stopped: Promise<void> }>();
  const restart = new Set<string>();
  const before = (rel: string) => {
    const id = key(rel);
    const prior = held.get(id);
    if (prior) return prior.stopped;
    const release = lifecycle.hold(id);
    const stopped = lifecycle.stop(id);
    held.set(id, { release, stopped });
    restart.add(id);
    return stopped;
  };
  try { return await apply(key, before, restart); }
  finally {
    for (const entry of held.values()) entry.release();
    for (const id of restart) {
      const ghost = manager.findInstalledInstance(id);
      if (ghost?.enabled && ghost.approval.state === 'approved') lifecycle.resume(ghost);
    }
  }
}

export function provisionManagedBuiltin(mutation: GhostExclusiveMutation, deps: ProvisionDeps,
  before: (rel: string) => Promise<void>, stopRemoved: (rel: string) => void) {
  return provisionBuiltinGhosts({
    ...deps,
    async beforeRemove(_id, rel) {
      await before(rel);
      deps.assertCurrent?.();
      stopRemoved(rel);
      const result = await mutation.uninstall(rel, { notify: false, recordBuiltinTombstone: false });
      if ('rejection' in result) throw new Error(`builtin ghost uninstall failed: ${result.rejection.reason}`);
    },
    async beforeReplace(id, rel) {
      await before(rel);
      deps.assertCurrent?.();
      if (!(await mutation.removeInstallApproval(rel))) throw new Error(`builtin ghost approval revoke failed: ${id}`);
    },
    publishSeed: (id, dir, options) => mutation.publishTrustedBundledSeed(id, dir, { ...options, assertCurrent: deps.assertCurrent }),
  });
}
