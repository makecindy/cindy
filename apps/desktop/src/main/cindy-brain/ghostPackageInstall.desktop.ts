import type { InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostManager, InstallRejection } from './GhostManager.js';
import { installApprovedGhostPackage, type GhostPackageInstallOptions } from './ghostPackageInstallCore.js';

export function createDesktopGhostPackageInstaller(ports: {
  captureCommitNotification?(): (ghost: InstalledGhost, fresh: boolean) => void | Promise<void>;
  reject(rejection: InstallRejection): never;
  rememberAddition(instanceKey: string): void;
  rememberUpdate?(instanceKey: string): void;
  startIfResident(ghost: InstalledGhost): void;
  bindUsage(ghost: InstalledGhost): Promise<void>;
  warn(message: string): void;
}) {
  return (manager: GhostManager, file: string, options: GhostPackageInstallOptions & {
    deferUsageBinding?: boolean;
    beforeStart?(ghost: InstalledGhost): void;
  }) => {
    const notifyCommitted = ports.captureCommitNotification?.();
    return installApprovedGhostPackage(manager, file, options, {
      reject: rejection => ports.reject(rejection),
      async committed(ghost, installedBefore) {
        await notifyCommitted?.(ghost, !installedBefore);
        const instanceKey = installedGhostStoragePart(ghost);
        if (!installedBefore) {
          try { ports.rememberAddition(instanceKey); }
          catch { ports.warn('ghost addition history unavailable'); }
        } else {
          try { ports.rememberUpdate?.(instanceKey); }
          catch { ports.warn('ghost update history unavailable'); }
        }
        options.beforeStart?.(ghost);
        ports.startIfResident(ghost);
        if (!options.deferUsageBinding) await ports.bindUsage(ghost);
      },
    });
  };
}
