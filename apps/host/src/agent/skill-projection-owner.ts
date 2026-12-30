import path from 'node:path';

import {
  configureProjectionBoundaryOwnerCommit,
  isGhostSkillProjectionBoundaryStableForOwner,
  readGhostSkillProjectionBoundaryState,
  withScopedOwnerCommitCapability,
  withSharedSkillRootsLock,
  withStableOwnerBoundaryMutation,
  type ScopedOwnerCommitFn,
} from '../../../desktop/src/main/authBoundaryQuarantine.ts';
import { ghostSkillPluginRoot, removeGhostSkillLinksForRoots } from '../../../desktop/src/main/cindy-brain/skillSlot.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { listLegacyOwnerProjectionRoots } from '../../../desktop/src/main/ownerProjectionRoots.ts';

export function refuseSkillProjectionOwnerCommit(): void {
  configureProjectionBoundaryOwnerCommit(() => false);
}

export function allowSkillProjectionOwnerCommit(): void {
  configureProjectionBoundaryOwnerCommit(() => true);
}

let hostScopedOwnerCommitInFlight = false;

export async function withHostOwnerCommit<T>(
  task: (commitOwner: ScopedOwnerCommitFn) => Promise<T>,
): Promise<T> {
  if (hostScopedOwnerCommitInFlight) {
    throw new Error('Another Host owner commit is already in progress');
  }
  hostScopedOwnerCommitInFlight = true;
  try {
    return await withScopedOwnerCommitCapability(task);
  } finally {
    hostScopedOwnerCommitInFlight = false;
  }
}

export async function reconcileHostSkillProjectionOwner(input: {
  userDataDir: string;
  ownerId: string;
  previousOwnerId?: string | null;
}): Promise<{ reconciled: boolean }> {
  if (isGhostSkillProjectionBoundaryStableForOwner(input.ownerId)) {
    return { reconciled: false };
  }
  const current = readGhostSkillProjectionBoundaryState();
  const previousOwnerId = input.previousOwnerId !== undefined
    ? input.previousOwnerId
    : current?.phase === 'stable'
      ? current.ownerId
      : current?.previousOwnerId ?? null;
  await withHostOwnerCommit(async (commitOwner) => {
    await commitOwner({
      previousOwnerId,
      nextOwnerId: input.ownerId,
      prepareTransition: async () => {
        await revokeOwnerSkillProjections(input.userDataDir, previousOwnerId);
      },
      commit: () => undefined,
    });
  });
  return { reconciled: true };
}

export function ghostOwnerProjectionRoots(userDataDir: string, ownerId: string | null): string[] {
  return [...new Set([
    ...(ownerId ? ['brain', 'cindy-brain', 'ghost-install-state'].map(part => ownerScopedPath(userDataDir, ownerId, part)) : []),
    ...listLegacyOwnerProjectionRoots(userDataDir),
  ])];
}

export async function revokeOwnerSkillProjections(userDataDir: string, ownerId: string | null): Promise<{ warnings: string[] }> {
  const roots = ghostOwnerProjectionRoots(userDataDir, ownerId);
  const cleanup = await removeGhostSkillLinksForRoots(roots, undefined,
    roots.map(root => path.join(ghostSkillPluginRoot(root), 'skills')),
    withSharedSkillRootsLock);
  if (cleanup.blockers.length > 0) throw new Error(`ghost owner skill cleanup incomplete (${cleanup.blockers.length})`);
  return { warnings: cleanup.warnings };
}

export type LogoutSkillSweep = 'revoked' | 'skipped-profile-held' | 'skipped-not-stable' | 'failed';

export async function sweepOwnerSkillProjectionsAtLogout(input: {
  userDataDir: string;
  ownerId: string;
  isProfileHeld(): boolean;
  warn(message: string, fields: { outcome: LogoutSkillSweep }): void;
}): Promise<LogoutSkillSweep> {
  if (input.isProfileHeld()) {
    input.warn('skill projection sweep skipped at logout: a desktop is using this profile', { outcome: 'skipped-profile-held' });
    return 'skipped-profile-held';
  }
  if (!isGhostSkillProjectionBoundaryStableForOwner(input.ownerId)) {
    input.warn('skill projection sweep skipped at logout: the boundary is no longer this owner\'s', { outcome: 'skipped-not-stable' });
    return 'skipped-not-stable';
  }
  try {
    await withStableOwnerBoundaryMutation(input.ownerId, () => revokeOwnerSkillProjections(input.userDataDir, input.ownerId));
    return 'revoked';
  } catch {
    input.warn('skill projection sweep at logout did not run to completion', { outcome: 'failed' });
    return 'failed';
  }
}

export async function commitLoginSessionAndOwner(input: {
  userDataDir: string;
  record: string;
  nextOwnerId: string;
  store: { read(key: string): string | null; write(key: string, value: string): void; remove(key: string): void };
  sessionKey: string;
  previousOwnerId: string | null;
  withVaultLock<T>(task: () => Promise<T>): Promise<T>;
  writeVault?: () => (() => void) | void;
  skipPreviousSessionRead?: boolean;
  commitOwner(options: {
    previousOwnerId: string | null;
    nextOwnerId: string;
    prepareTransition(context: { ownerChanged: boolean }): Promise<void>;
    commit(): void;
  }): Promise<void>;
}): Promise<void> {
  await input.withVaultLock(async () => {
    const previousRecord = input.skipPreviousSessionRead ? undefined : input.store.read(input.sessionKey);
    const restoreVault = input.writeVault?.();
    let sessionWritten = false;
    try {
      input.store.write(input.sessionKey, input.record);
      sessionWritten = true;
      await input.commitOwner({
        previousOwnerId: input.previousOwnerId,
        nextOwnerId: input.nextOwnerId,
        prepareTransition: async () => { await revokeOwnerSkillProjections(input.userDataDir, input.previousOwnerId); },
        commit: () => undefined,
      });
    } catch (error) {
      if (sessionWritten && previousRecord !== undefined) {
        try {
          if (previousRecord === null) input.store.remove(input.sessionKey);
          else input.store.write(input.sessionKey, previousRecord);
        } catch {
        }
      }
      try { restoreVault?.(); } catch { }
      throw error;
    }
  });
}
