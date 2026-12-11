import type { InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostManager, InstallRejection } from './GhostManager.js';
import { installApprovedGhostPackage, type GhostPackageInstallOptions } from './ghostPackageInstallCore.js';

export function createDesktopGhostPackageInstaller(ports: {
  captureCommitNotification?(): (ghost: InstalledGhost) => void;
  reject(rejection: InstallRejection): never;
  rememberAddition(instanceKey: string): void;
  startIfResident(ghost: InstalledGhost): void;
  bindUsage(ghost: InstalledGhost): Promise<void>;
  warn(message: string): void;
}) {
  return (manager: GhostManager, file: string, options: GhostPackageInstallOptions & {
    deferUsageBinding?: boolean;
    /** Runs after the package is committed and before a resident plugin starts. */
    beforeStart?(ghost: InstalledGhost): void;
  }) => {
    const notifyCommitted = ports.captureCommitNotification?.();
    return installApprovedGhostPackage(manager, file, options, {
      reject: rejection => ports.reject(rejection),
      async committed(ghost, installedBefore) {
        notifyCommitted?.(ghost);
        if (!installedBefore) {
          try { ports.rememberAddition(installedGhostStoragePart(ghost)); }
          catch { ports.warn('ghost addition history unavailable'); }
        }
        options.beforeStart?.(ghost);
        ports.startIfResident(ghost);
        if (!options.deferUsageBinding) await ports.bindUsage(ghost);
      },
    });
  };
}
