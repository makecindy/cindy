import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { PluginRetirement } from './pluginRetirement.js';

interface UpdateRuntime {
  retirement: Pick<PluginRetirement, 'retire' | 'retireForLocalUpdate' | 'assertRestartNotRequired'>;
  broker: {
    stopAndWait(id: string, reason?: 'plugin-update'): Promise<void>;
    whenProcessesExited(id: string, callback: () => void): void;
  };
  ownerIsCurrent(): boolean;
  findApproved(id: string): (Pick<InstalledGhost, 'dir' | 'manifest'> & { approval: { revision: string } }) | null;
  findInstalled(id: string): InstalledGhost | null;
  spawnIfResident(ghost: InstalledGhost): void;
  logRecovery(id: string): void;
}

export function trackUpdateRelease(releaseMutation: () => void) {
  const { promise: updateReleased, resolve } = Promise.withResolvers<void>();
  return { updateReleased, releaseSync() { releaseMutation(); resolve(); } };
}

export async function stopRuntimeForUpdate(
  previousGhost: InstalledGhost,
  instanceId: string,
  reason: 'plugin-update' | undefined,
  localUpdateReleased: Promise<void> | undefined,
  runtime: UpdateRuntime,
): Promise<void> {
  const { broker, retirement, spawnIfResident } = runtime;
  retirement.assertRestartNotRequired(instanceId);
  let localRetirement: Promise<void> | undefined;
  if (localUpdateReleased) {
    const installed = () => {
      if (!runtime.ownerIsCurrent() || previousGhost.approval.state !== 'approved') return false;
      const target = runtime.findApproved(instanceId);
      return target?.dir === previousGhost.dir && target.manifest.version === previousGhost.manifest.version &&
        target.approval.revision === previousGhost.approval.revision;
    };
    localRetirement = retirement.retireForLocalUpdate(instanceId, installed, localUpdateReleased, () => {
      const current = runtime.findInstalled(instanceId);
      if (current?.enabled && installedGhostStoragePart(current) === instanceId && current.dir === previousGhost.dir &&
        current.manifest.version === previousGhost.manifest.version &&
        ghostInstallApprovalToken(current.approval) === ghostInstallApprovalToken(previousGhost.approval)) spawnIfResident(current);
    });
  }
  if (localRetirement) {
    try {
      await localRetirement;
    } catch (error) {
      retirement.assertRestartNotRequired(instanceId, error);
      throw error;
    }
  }
  try {
    if (!localRetirement) await retirement.retire(instanceId, reason);
    await broker.stopAndWait(instanceId, reason);
  } catch (error) {
    retirement.assertRestartNotRequired(instanceId, error);
    broker.whenProcessesExited(instanceId, () => {
      if (!runtime.ownerIsCurrent()) return;
      const current = runtime.findInstalled(instanceId);
      if (!current?.enabled ||
          current.dir !== previousGhost.dir ||
          current.manifest.version !== previousGhost.manifest.version ||
          ghostInstallApprovalToken(current.approval) !== ghostInstallApprovalToken(previousGhost.approval)) {
        return;
      }
      runtime.logRecovery(instanceId);
      spawnIfResident(current);
    });
    throw error;
  }
}
