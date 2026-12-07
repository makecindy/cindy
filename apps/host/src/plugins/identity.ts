import { GhostManager } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { loadGhostFirstPartyFactsLoader } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyFacts.js';
import { authorizeGhostTokenBroker, isTrustedPublicMarketPackage } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyPrivilege.js';
import { loadConnectionAudienceResolver } from '../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import { PluginMarketLedger, type PluginMarketAuthorizationTarget } from '../../../desktop/src/main/plugin-market/ledger.js';
import { createOrganizationPrefixStore } from '../../../desktop/src/main/plugin-market/organizationPrefixStore.js';
import { installedMarketManifestIdentity, verifyInstalledMarketManifest } from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { deliveryNamespaceFields, installedGhostPhysicalRelId, isValidPluginInstallRelId, parsePluginInstanceId, pluginInstallStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { User as AuthUser } from '../../../desktop/src/shared/authUser.js';
import type { GhostFirstPartyFactsPurpose } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyFacts.js';

/** The same receipt/market/organization evidence used by Desktop. Plugin names
 * and caller-provided namespaces cannot establish a privileged identity. */
export function createHostPluginIdentity(options: {
  manager: GhostManager;
  root(...parts: string[]): string;
  /** Desktop's findGhostForInstanceId (cindy-brain/ghostAvailability.ts): the
   * lookup every identity reader uses, including the account-availability check.
   * The runtime's own getGhost (suspension overlay) is not used here. */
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
  /** The Desktop first-party facts loader over one way of finding installs and market records. */
  const firstPartyLoader = (reads: {
    findGhost(id: string): InstalledGhost | null;
    /** An exact registry instance (GhostManager.findInstalledInstance on the repairing path). */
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
  const audience = loadConnectionAudienceResolver({ ...common,
    readMarketInstallation: id => ledger.lookupInstallationForOidc(target(id)),
    readInstalledManifestIdentity: id => {
      const ghost = findGhost(id); if (!ghost) return null;
      const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      return snapshot.ok ? installedMarketManifestIdentity(snapshot.snapshot) : null;
    },
  });
  // Desktop loadGhostFirstPartyFactsForGhost: membership from the signed-in user,
  // personal with no organization when signed out.
  const membership = () => {
    const user = options.getUser();
    return { membershipKind: user?.membershipKind ?? 'personal', orgId: user?.orgId ?? null, orgSlug: user?.orgSlug ?? null };
  };
  return {
    /** First-party facts for a plugin instance, as Desktop loads them. */
    loadFirstPartyFacts(id: string, purpose: GhostFirstPartyFactsPurpose) {
      assertCurrent();
      return firstParty.load(id, purpose, membership());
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
    prepareLocalUninstall(ghost: InstalledGhost, ownerId: string) {
      assertCurrent();
      const record = ledger.installationForLocalUninstall({ ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) });
      if (!record) return;
      const manifest = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      if (!manifest.ok || !verifyInstalledMarketManifest(record, installedMarketManifestIdentity(manifest.snapshot),
        { allowLegacyRecordWithoutDigest: true })) return;
      return () => {
        assertCurrent();
        ledger.markRemovedRecordIfUnchanged(record, ownerId);
      };
    },
    brokerAuthorized(id: string) {
      assertCurrent();
      const user = options.getUser();
      return authorizeGhostTokenBroker(id, firstParty.load(id, 'runtime', {
        membershipKind: user?.membershipKind ?? 'personal', orgId: user?.orgId ?? null, orgSlug: user?.orgSlug ?? null,
      }));
    },
    /**
     * brokerAuthorized for a display read (setup-status), also while a desktop holds the profile:
     * the same first-party decision, but installs come from the caller's read-only roster and the
     * market ledger is only read. Run it inside that roster's readFacts scope, so the manager's
     * registry readers answer from the same projection; nothing is rebuilt, renamed or replayed.
     */
    brokerAuthorizedReadOnly(id: string, lookup: (id: string) => InstalledGhost | null) {
      assertCurrent();
      const user = options.getUser();
      const loader = firstPartyLoader({ findGhost: lookup, findInstance: lookup,
        readMarketInstallation: record => ledger.installationForAuthorizationReadOnly(record) });
      return authorizeGhostTokenBroker(id, loader.load(id, 'runtime', {
        membershipKind: user?.membershipKind ?? 'personal', orgId: user?.orgId ?? null, orgSlug: user?.orgSlug ?? null,
      }));
    },
    connectionAudience(id: string) {
      assertCurrent();
      const user = options.getUser();
      return user ? audience.resolve(id, { membershipId: user.id, membershipKind: user.membershipKind,
        orgId: user.orgId, orgSlug: user.orgSlug }) : null;
    },
  };
}
