import { ghostInstallApprovalToken, isValidGhostId, type InstalledGhost, type ConfirmedGhostUninstall } from '../../shared/ghost.js';
import { createPluginLogicalIdentity, hasDeliveryNamespace, findInstalledGhostByIdentity, installedGhostPhysicalRelId } from '../../shared/pluginIdentity.js';
import { isSimulatorMigrationTarget, isLegacySimulatorListing, LEGACY_SIMULATOR_ID, SIMULATOR_ID } from '../../shared/simulatorIdentityMigration.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { PluginMarketInstallationRecord, PluginMarketLedger } from './ledger.js';

export function installedGhostMatchingMarketPlugin(
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
  ghosts: readonly InstalledGhost[],
): InstalledGhost | undefined {
  if (!isValidGhostId(plugin.ghostId)) {
    return ghosts.find((ghost) => ghost.manifest.id === plugin.ghostId);
  }
  const installed = findInstalledGhostByIdentity(
    ghosts,
    createPluginLogicalIdentity(
      hasDeliveryNamespace(plugin) ? plugin.namespace : null,
      plugin.ghostId,
    ),
  );
  return installed ?? (isSimulatorMigrationTarget(plugin)
    ? findInstalledGhostByIdentity(ghosts, createPluginLogicalIdentity(null, LEGACY_SIMULATOR_ID))
    : isLegacySimulatorListing(plugin) ? findInstalledGhostByIdentity(ghosts, createPluginLogicalIdentity(null, SIMULATOR_ID)) : undefined);
}

export function assertMemberMayRemoveMarketPlugin(record: PluginMarketInstallationRecord): void {
  if (record.byokManaged) throwIpcError('PERMISSION_DENIED', 'This Plugin is managed by an enterprise BYOK supplier');
}

export function selectMarketRemoval(ledger: PluginMarketLedger, roster: InstalledGhost[], pluginId: string, confirmed?: ConfirmedGhostUninstall) {
  const candidates = Object.values(ledger.read().installations).filter(
    candidate => candidate.pluginId === pluginId && candidate.installed && (!confirmed || candidate.version === confirmed.version),
  );
  if (!candidates.length || (!confirmed && candidates.length > 1)) {
    throwIpcError('NOT_FOUND', 'The market Plugin is not installed');
  }
  const matching = confirmed && candidates.length > 1 ? candidates.filter(candidate => {
    const installed = installedGhostMatchingMarketPlugin(candidate, roster);
    return installed && installedGhostPhysicalRelId(installed) === confirmed.physicalId;
  }) : candidates;
  const record = matching.length === 1 ? ledger.installationForLocalUninstall({
    ...matching[0]!, pluginId, version: confirmed?.version ?? matching[0]!.version,
  }) : null;
  if (!record) {
    throwIpcError('NOT_FOUND', 'The market Plugin is not installed');
  }
  assertMemberMayRemoveMarketPlugin(record);
  const installed = installedGhostMatchingMarketPlugin(record, roster);
  if (confirmed && (!installed || installedGhostPhysicalRelId(installed) !== confirmed.physicalId ||
      installed.manifest.version !== confirmed.version || ghostInstallApprovalToken(installed.approval) !== confirmed.approval)) {
    throwIpcError('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
  }
  return { record, installed };
}
