import { PUBLIC_SLACK_PLUGIN_ID } from '@cindy/maker-shared/slack-plugin';

import type { InstalledGhost } from '../../shared/ghost.js';
import { hasDeliveryNamespace, installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostFirstPartyFactsLoad } from './ghostFirstPartyFacts.js';
import { isTrustedPublicSlackBrokerPackage } from './ghostFirstPartyPrivilege.js';

function isConfirmedRootPublicSlackCandidate(ghost: InstalledGhost): boolean {
  return (
    ghost.manifest.id === PUBLIC_SLACK_PLUGIN_ID &&
    ghost.enabled &&
    ghost.approval.state === 'approved' &&
    ghost.namespaceState === 'confirmed' &&
    hasDeliveryNamespace(ghost) &&
    ghost.namespace === null
  );
}

export function isTrustedPublicSlackInstall(
  ghost: InstalledGhost,
  load: GhostFirstPartyFactsLoad,
): boolean {
  if (!isConfirmedRootPublicSlackCandidate(ghost) || load.kind !== 'ready') return false;
  return isTrustedPublicSlackBrokerPackage(load.facts);
}

export function isOfficialSlackPluginActiveForWorkdir(args: {
  ghosts: readonly InstalledGhost[];
  workingDir?: string;
  loadFacts: (storagePart: string) => GhostFirstPartyFactsLoad;
  isAvailableForActiveSession: (storagePart: string) => boolean;
  isDisabledForWorkdir: (storagePart: string, workdir: string) => boolean;
}): boolean {
  const normalizedWorkdir =
    args.workingDir && args.workingDir !== '__session__' ? args.workingDir : null;
  return args.ghosts.some((ghost) => {
    if (!isConfirmedRootPublicSlackCandidate(ghost)) return false;
    const part = installedGhostStoragePart(ghost);
    if (!args.isAvailableForActiveSession(part)) return false;
    if (normalizedWorkdir && args.isDisabledForWorkdir(part, normalizedWorkdir)) return false;
    return isTrustedPublicSlackInstall(ghost, args.loadFacts(part));
  });
}
