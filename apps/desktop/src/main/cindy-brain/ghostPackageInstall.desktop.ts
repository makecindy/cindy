import type { InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostManager, InstallRejection } from './GhostManager.js';
import { installApprovedGhostPackage, type GhostPackageInstallOptions } from './ghostPackageInstallCore.js';

export function createDesktopGhostPackageInstaller(ports: {
  reject(rejection: InstallRejection): never;
  rememberAddition(instanceKey: string): void;
  startIfResident(ghost: InstalledGhost): void;
  bindUsage(ghost: InstalledGhost): Promise<void>;
  warn(message: string): void;
}) {
  return (manager: GhostManager, file: string, options: GhostPackageInstallOptions & { deferUsageBinding?: boolean }) =>
    installApprovedGhostPackage(manager, file, options, {
      reject: rejection => ports.reject(rejection),
      async committed(ghost, installedBefore) {
        if (!installedBefore) {
          try { ports.rememberAddition(installedGhostStoragePart(ghost)); }
          catch { ports.warn('ghost addition history unavailable'); }
        }
        ports.startIfResident(ghost);
        if (!options.deferUsageBinding) await ports.bindUsage(ghost);
      },
    });
}
