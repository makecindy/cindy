import { PUBLIC_FEISHU_PLUGIN_ID } from '@cindy/maker-shared/feishu-plugin';

import type { InstalledGhost } from '../../shared/ghost.js';
import { hasDeliveryNamespace } from '../../shared/pluginIdentity.js';
import type { GhostFirstPartyFactsLoad } from './ghostFirstPartyFacts.js';
import {
  isTrustedPublicMarketPackage,
  type GhostFirstPartyFacts,
} from './ghostFirstPartyPrivilege.js';

function hasExactPublicFeishuManifestId(ghost: InstalledGhost): boolean {
  return ghost.manifest.id === PUBLIC_FEISHU_PLUGIN_ID;
}

function isConfirmedRootNamespaceInstall(ghost: InstalledGhost): boolean {
  return (
    ghost.namespaceState === 'confirmed' &&
    hasDeliveryNamespace(ghost) &&
    ghost.namespace === null
  );
}

function hasApprovedInstallReceipt(ghost: InstalledGhost): boolean {
  return ghost.approval.state === 'approved';
}

function trustFactsDescribeThisInstall(ghost: InstalledGhost, facts: GhostFirstPartyFacts): boolean {
  return facts.ghostId === ghost.manifest.id && facts.namespace === null;
}

export function isApprovedRootPublicFeishuInstall(ghost: InstalledGhost): boolean {
  return (
    hasExactPublicFeishuManifestId(ghost) &&
    isConfirmedRootNamespaceInstall(ghost) &&
    hasApprovedInstallReceipt(ghost)
  );
}

export function isTrustedPublicFeishuGhostForScriptTarget(
  ghost: InstalledGhost,
  load: GhostFirstPartyFactsLoad,
): boolean {
  if (load.kind !== 'ready') return false;
  return (
    isApprovedRootPublicFeishuInstall(ghost) &&
    trustFactsDescribeThisInstall(ghost, load.facts) &&
    isTrustedPublicMarketPackage(load.facts)
  );
}

export function findTrustedPublicFeishuGhostForScriptTarget(
  availableGhosts: readonly InstalledGhost[],
  loadFacts: (ghost: InstalledGhost) => GhostFirstPartyFactsLoad,
): InstalledGhost | null {
  const rootInstalls = availableGhosts.filter(
    (ghost) => hasExactPublicFeishuManifestId(ghost) && isConfirmedRootNamespaceInstall(ghost),
  );
  if (rootInstalls.length !== 1) return null;
  const ghost = rootInstalls[0]!;
  return isTrustedPublicFeishuGhostForScriptTarget(ghost, loadFacts(ghost)) ? ghost : null;
}
