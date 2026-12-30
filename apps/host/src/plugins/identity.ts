import { GhostManager } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { loadGhostFirstPartyFactsLoader } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyFacts.js';
import { authorizeGhostTokenBroker, isTrustedPublicMarketPackage } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyPrivilege.js';
import { loadConnectionAudienceResolver, declaredOidcTokenHosts } from '../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import {
  createDebugIdentityConfirmationStore,
  DEBUG_IDENTITY_CONFIRMATIONS_FILE,
  debugIdentityConfirmationFor,
} from '../../../desktop/src/main/cindy-brain/debugIdentityConfirmations.js';
import { PluginMarketLedger, type PluginMarketAuthorizationTarget } from '../../../desktop/src/main/plugin-market/ledger.js';
import { assertMemberMayRemoveMarketPlugin } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { createOrganizationPrefixStore } from '../../../desktop/src/main/plugin-market/organizationPrefixStore.js';
import { installedMarketManifestIdentity, verifyInstalledMarketManifest } from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { deliveryNamespaceFields, installedGhostPhysicalRelId, installedGhostStoragePart, isValidPluginInstallRelId, LOCAL_PLUGIN_NAMESPACE, parsePluginInstanceId, pluginInstallStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { User as AuthUser } from '../../../desktop/src/shared/authUser.js';
import type { GhostFirstPartyFactsPurpose } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyFacts.js';

export function createHostPluginIdentity(options: {
  manager: GhostManager;
  root(...parts: string[]): string;
  findGhost(id: string): InstalledGhost | null;
  getUser(): AuthUser | null;
  assertCurrent(): void;
}) {
  const { manager, findGhost, root, assertCurrent } = options;
  const ledger = new PluginMarketLedger(() => { assertCurrent(); return root('plugin-market', 'ledger.v1.json'); });
  const targetIn = (find: (id: string) => InstalledGhost | null) => (id: string) => {
    const ghost = find(id);
    return ghost ? { ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) }
      : parsePluginInstanceId(id) ?? { ghostId: id };
  };
  const target = targetIn(findGhost);
  const common = {
    readApprovedPackageSha256: (id: string) => manager.approvedInstallEvidence(id)?.packageSha256 ?? null,
    readInstallOrigin: (id: string) => manager.readEffectiveInstallOrigin(id),
    readInstallNamespace: (id: string) => manager.readDeliveryNamespace(id),
    readNamespaceState: (id: string) => manager.readNamespaceState(id),
    isPendingLegacyNamespace: (id: string) => manager.isPendingLegacyNamespace(id),
    isPendingLegacyForge: (id: string) => manager.isPendingLegacyForge(id),
    lookupOrganizationPrefix: (orgId: string) => createOrganizationPrefixStore(root('plugin-market', 'organization.v1.json')).lookup(orgId),
  };
  const firstPartyLoader = (reads: {
    findGhost(id: string): InstalledGhost | null;
    findInstance(instanceKey: string): InstalledGhost | null | undefined;
    readMarketInstallation(target: PluginMarketAuthorizationTarget): ReturnType<PluginMarketLedger['installationForAuthorization']>;
  }) => {
    const targetOf = targetIn(reads.findGhost);
    return loadGhostFirstPartyFactsLoader({ ...common,
      readInstalledBuiltin: id => reads.findGhost(id)?.builtin === true,
      readMarketInstallation: id => reads.readMarketInstallation(targetOf(id)),
      readLegacyFirstPartyEligible: id => manager.readLegacyFirstPartyEligible(id),
      readTrustedSource: id => {
        const lookupId = isValidPluginInstallRelId(id) ? pluginInstallStoragePart(id) : id;
        const exact = lookupId !== id ? reads.findInstance(lookupId) : undefined;
        const ghost = exact && installedGhostPhysicalRelId(exact) === id
          ? reads.findGhost(lookupId)
          : reads.findGhost(id);
        if (!ghost?.builtin || ghost.trust?.level !== 'cindy-official') return null;
        const evidence = manager.approvedInstallEvidence(id);
        if (!evidence?.packageSha256) return null;
        return { kind: 'builtin-official', ghostId: ghost.manifest.id, namespace: ghost.namespace ?? null,
          packageSha256: evidence.packageSha256 };
      },
    });
  };
  const firstParty = firstPartyLoader({ findGhost, findInstance: id => manager.findInstalledInstance(id),
    readMarketInstallation: record => ledger.installationForAuthorization(record) });
  const debugConfirmations = createDebugIdentityConfirmationStore(() => {
    assertCurrent(); return root('plugin-identity', DEBUG_IDENTITY_CONFIRMATIONS_FILE);
  });
  const audience = loadConnectionAudienceResolver({ ...common,
    readMarketInstallation: id => ledger.lookupInstallationForOidc(target(id)),
    readInstallApproval: id => findGhost(id)?.approval,
    readDebugIdentityConfirmation: id => {
      const ghost = findGhost(id);
      return ghost ? debugConfirmations.read(installedGhostStoragePart(ghost)) : null;
    },
    readInstalledManifestIdentity: id => {
      const ghost = findGhost(id); if (!ghost) return null;
      const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      return snapshot.ok ? installedMarketManifestIdentity(snapshot.snapshot) : null;
    },
  });
  const membership = () => {
    const user = options.getUser();
    return { membershipKind: user?.membershipKind ?? 'personal', orgId: user?.orgId ?? null, orgSlug: user?.orgSlug ?? null };
  };
  return {
    membership,
    syncDebugIdentityConfirmation(ghost: InstalledGhost, namespace: string | null, confirmed: boolean): void {
      assertCurrent();
      if (namespace !== LOCAL_PLUGIN_NAMESPACE) return;
      const instanceKey = installedGhostStoragePart(ghost);
      if (!confirmed) {
        debugConfirmations.clear(instanceKey);
        return;
      }
      const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      const manifestIdentity = snapshot.ok ? installedMarketManifestIdentity(snapshot.snapshot) : null;
      const confirmation = manifestIdentity ? debugIdentityConfirmationFor({
        approval: (manager.findInstalledInstance(instanceKey) ?? ghost).approval,
        packageSha256: manager.approvedInstallEvidence(instanceKey)?.packageSha256,
        rawManifestSha256: manifestIdentity.rawManifestSha256,
        hosts: declaredOidcTokenHosts(manifestIdentity.manifest),
      }) : null;
      if (confirmation) debugConfirmations.record(instanceKey, confirmation);
      else debugConfirmations.clear(instanceKey);
    },
    loadFirstPartyFacts(id: string, purpose: GhostFirstPartyFactsPurpose, overrides?: Parameters<typeof firstParty.load>[3]) {
      assertCurrent();
      return firstParty.load(id, purpose, membership(), overrides);
    },
    isVerifiedPublicMarket(id: string) {
      assertCurrent();
      const user = options.getUser();
      const load = firstParty.load(id, 'runtime', {
        membershipKind: user?.membershipKind ?? 'personal', orgId: user?.orgId ?? null, orgSlug: user?.orgSlug ?? null,
      });
      return load.kind === 'ready' && isTrustedPublicMarketPackage(load.facts);
    },
    marketInstallation(ghost: InstalledGhost) {
      assertCurrent();
      return ledger.installationForPlugin({ ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) });
    },
    recoverMarketLedger() {
      assertCurrent();
      return ledger.recoverInterruptedWriteAsync(assertCurrent);
    },
    prepareLocalUninstall(ghost: InstalledGhost, ownerId: string) {
      assertCurrent();
      const ownerLedger = ledger.bind(root('plugin-market', 'ledger.v1.json'));
      const record = ownerLedger.installationForLocalUninstall({ ghostId: ghost.manifest.id, version: ghost.manifest.version, ...deliveryNamespaceFields(ghost) });
      if (!record) return;
      assertMemberMayRemoveMarketPlugin(record);
      const manifest = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      if (!manifest.ok || manifest.snapshot.manifest.id !== record.ghostId ||
          manifest.snapshot.manifest.version !== record.version || !verifyInstalledMarketManifest(record, installedMarketManifestIdentity(manifest.snapshot),
        { allowLegacyRecordWithoutDigest: true })) return;
      return (check: () => void, remove: (commit: () => void) => Promise<void>) =>
        ownerLedger.removeWithInstallation(record, ownerId, check, remove);
    },
    brokerAuthorized(id: string, brokerSlug?: string) {
      assertCurrent();
      const user = options.getUser();
      return authorizeGhostTokenBroker(id, firstParty.load(id, 'runtime', {
        membershipKind: user?.membershipKind ?? 'personal', orgId: user?.orgId ?? null, orgSlug: user?.orgSlug ?? null,
      }), brokerSlug);
    },
    brokerAuthorizedReadOnly(id: string, lookup: (id: string) => InstalledGhost | null, brokerSlug?: string) {
      assertCurrent();
      const user = options.getUser();
      const loader = firstPartyLoader({ findGhost: lookup, findInstance: lookup,
        readMarketInstallation: record => ledger.installationForAuthorizationReadOnly(record) });
      return authorizeGhostTokenBroker(id, loader.load(id, 'runtime', {
        membershipKind: user?.membershipKind ?? 'personal', orgId: user?.orgId ?? null, orgSlug: user?.orgSlug ?? null,
      }), brokerSlug);
    },
    connectionAudience(id: string) {
      assertCurrent();
      const user = options.getUser();
      return user ? audience.resolve(id, { membershipId: user.id, membershipKind: user.membershipKind,
        orgId: user.orgId, orgSlug: user.orgSlug }) : null;
    },
    connectionAudienceRejection(id: string) {
      assertCurrent();
      const user = options.getUser();
      return user ? audience.explain(id, { membershipId: user.id, membershipKind: user.membershipKind,
        orgId: user.orgId, orgSlug: user.orgSlug }) : audience.explain(id, null);
    },
  };
}
