import type { GhostManifest, InstalledGhost } from '../../shared/ghost.js';
import { findInstalledGhostForDeliveryTarget } from '../../shared/pluginIdentity.js';
import type { GhostManager, InstallRejection } from './GhostManager.js';
import { withGhostInstallLock } from './ghostInstallLock.js';
import { verifyGhostPackageApproval, type GhostInstallConsentDecision } from './ghostInstallConsent.js';

type ManagerInstallOptions = NonNullable<Parameters<GhostManager['install']>[1]>;

export type GhostPackageInstallOptions = Pick<ManagerInstallOptions,
  'trustOverride' | 'installOrigin' | 'registrySource' | 'pluginId' |
  'marketRouteChange' | 'reclaimLegacyBareInstance' | 'manifestSource' | 'assertMutationCurrent' | 'beforePackagePlacement' | 'notify'> & {
  ghostId: string;
  expectedPackageSha256: string;
  consent: { decision: GhostInstallConsentDecision; manifest: GhostManifest };
  namespace: string | null;
  enable?: boolean;
};

export function installApprovedGhostPackage(
  manager: Pick<GhostManager, 'install' | 'list'>,
  file: string,
  options: GhostPackageInstallOptions,
  ports: {
    reject(rejection: InstallRejection): never;
    committed(ghost: InstalledGhost, installedBefore: InstalledGhost | undefined): void | Promise<void>;
  },
): Promise<InstalledGhost> {
  return withGhostInstallLock(options.ghostId, async () => {
    options.assertMutationCurrent?.();
    const installedBefore = findInstalledGhostForDeliveryTarget(manager.list(), {
      ghostId: options.ghostId, namespace: options.namespace,
    });
    const approval = verifyGhostPackageApproval(
      options.consent.decision, installedBefore, options.consent.manifest, options.expectedPackageSha256,
    );
    const result = await manager.install(file, {
      ...approval,
      initiallyEnabled: options.enable ?? false,
      namespace: options.namespace,
      manifestSource: options.manifestSource,
      ...(options.trustOverride ? { trustOverride: options.trustOverride } : {}),
      ...(options.installOrigin ? { installOrigin: options.installOrigin } : {}),
      ...(options.registrySource ? { registrySource: options.registrySource } : {}),
      ...(options.pluginId ? { pluginId: options.pluginId } : {}),
      ...(options.reclaimLegacyBareInstance ? { reclaimLegacyBareInstance: true } : {}),
      ...(options.marketRouteChange ? { marketRouteChange: options.marketRouteChange } : {}),
      ...(options.notify === false ? { notify: false } : {}),
      ...(options.assertMutationCurrent ? { assertMutationCurrent: options.assertMutationCurrent } : {}),
      ...(options.beforePackagePlacement ? { beforePackagePlacement: options.beforePackagePlacement } : {}),
    });
    if ('rejection' in result) return ports.reject(result.rejection);
    if (result.ghost.manifest.id !== options.ghostId) {
      throw new Error(
        `装入包的 ghostId(${result.ghost.manifest.id})与加锁使用的 id(${options.ghostId})不一致`,
      );
    }
    await ports.committed(result.ghost, installedBefore);
    return result.ghost;
  });
}
