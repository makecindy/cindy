import type { PluginMarketInstallationRecord } from '../plugin-market/ledger.js';
import type { OrganizationPrefixLookup } from '../plugin-market/organizationPrefixStore.js';
import {
  isTrustedPublicCindyResource,
  isTrustedPublicSlackBrokerPackage,
} from './ghostFirstPartyPrivilege.js';
import type {
  GhostFirstPartyFacts,
  GhostFirstPartyMarketRecord,
  GhostFirstPartyTrustedSource,
} from './ghostFirstPartyPrivilege.js';
import {
  parsePluginInstallRelId,
  parsePluginStoragePart,
  pluginInstanceInstallRelId,
} from '../../shared/pluginIdentity.js';

export type GhostFirstPartyFactsPurpose = 'install' | 'runtime';

export type GhostFirstPartyFactsUnavailableAction =
  | 'refuse-install'
  | 'load-without-privilege';

export type GhostFirstPartyFactsUnavailableReason =
  | 'installed-list-read-failed'
  | 'market-installation-read-failed'
  | 'organization-prefix-absent'
  | 'organization-prefix-unavailable';

export interface GhostFirstPartyFactsIdentity {
  membershipKind: 'personal' | 'org';
  orgId: string | null;
  orgSlug?: string | null;
}

export type GhostFirstPartyFactsLoad =
  | { kind: 'ready'; facts: GhostFirstPartyFacts }
  | {
      kind: 'unavailable';
      reason: GhostFirstPartyFactsUnavailableReason;
      purpose: GhostFirstPartyFactsPurpose;
      action: GhostFirstPartyFactsUnavailableAction;
    };

export interface GhostFirstPartyFactsLoader {
  load(
    ghostId: string,
    purpose: GhostFirstPartyFactsPurpose,
    identity: GhostFirstPartyFactsIdentity,
    overrides?: GhostFirstPartyFactsOverrides,
  ): GhostFirstPartyFactsLoad;
}

export interface LoadGhostFirstPartyFactsLoaderOptions {
  readInstalledBuiltin(ghostId: string): boolean;
  readMarketInstallation(ghostId: string): PluginMarketInstallationRecord | null;
  readApprovedPackageSha256(ghostId: string): string | null;
  lookupOrganizationPrefix(orgId: string): OrganizationPrefixLookup;
  readInstallOrigin(ghostId: string): 'manual' | 'agent-forge';
  readInstallNamespace?(ghostId: string): string | null | undefined;
  readNamespaceState?(ghostId: string): 'confirmed' | 'pending' | 'unconfirmed' | 'unknown';
  isPendingLegacyForge?(ghostId: string): boolean;
  isPendingLegacyNamespace?(installRelId: string): boolean;
  readTrustedSource?(installRelId: string): GhostFirstPartyTrustedSource | null;
  readLegacyFirstPartyEligible?(installRelId: string): boolean;
}

function actionFor(purpose: GhostFirstPartyFactsPurpose): GhostFirstPartyFactsUnavailableAction {
  return purpose === 'install' ? 'refuse-install' : 'load-without-privilege';
}

function toMarketRecord(
  record: PluginMarketInstallationRecord,
  approvedPackageSha256: string | null,
): GhostFirstPartyMarketRecord {
  return {
    scope: record.scope,
    organizationId: record.organizationId,
    source: record.source,
    installed: record.installed,
    sha256: record.sha256,
    approvedPackageSha256,
  };
}

export type GhostFirstPartyPendingMarketRecord = Omit<
  GhostFirstPartyMarketRecord,
  'approvedPackageSha256'
>;

export function bindPendingMarketRecordToInspectedPackage(
  record: GhostFirstPartyPendingMarketRecord,
  inspectedPackageSha256: string,
): GhostFirstPartyMarketRecord {
  return { ...record, approvedPackageSha256: inspectedPackageSha256 };
}

export type GhostFirstPartyFactsOverrides = {
  installOrigin?: 'manual' | 'agent-forge';
  marketRecord?: GhostFirstPartyMarketRecord | null;
  namespace?: string | null;
  trustedSource?: GhostFirstPartyTrustedSource | null;
  legacyFirstPartyEligible?: boolean;
};

export function loadGhostFirstPartyFactsLoader(
  options: LoadGhostFirstPartyFactsLoaderOptions,
): GhostFirstPartyFactsLoader {
  return {
    load(ghostId, purpose, identity, overrides) {
      const parsed =
        parsePluginStoragePart(ghostId) ?? parsePluginInstallRelId(ghostId);
      const logicalGhostId = parsed?.ghostId ?? ghostId;
      const installRelId = pluginInstanceInstallRelId(ghostId) ?? ghostId;
      const recordedNamespace =
        overrides?.namespace !== undefined
          ? overrides.namespace
          : options.readInstallNamespace?.(installRelId);
      const namespaceState = options.readNamespaceState?.(installRelId);
      const namespace =
        recordedNamespace !== undefined
          ? recordedNamespace
          : namespaceState === 'unconfirmed'
            ? null
            : (parsed?.namespace ?? null);
      const legacyPendingForge = purpose === 'runtime' && recordedNamespace === undefined &&
        namespace === null && options.isPendingLegacyForge?.(installRelId) === true;
      const legacyPendingNamespace = purpose === 'runtime' && recordedNamespace === undefined &&
        namespace === null && options.isPendingLegacyNamespace?.(installRelId) === true;
      const unavailable = (
        reason: GhostFirstPartyFactsUnavailableReason,
      ): GhostFirstPartyFactsLoad => ({
        kind: 'unavailable',
        reason,
        purpose,
        action: actionFor(purpose),
      });

      let trustedSource: GhostFirstPartyTrustedSource | null = null;
      let legacyFirstPartyEligible = false;
      let approvedPackageSha256: string | null = null;
      try {
        trustedSource = overrides?.trustedSource !== undefined
          ? overrides.trustedSource
          : purpose === 'runtime' ? options.readTrustedSource?.(installRelId) ?? null : null;
        legacyFirstPartyEligible = overrides?.legacyFirstPartyEligible !== undefined
          ? overrides.legacyFirstPartyEligible === true
          : purpose === 'runtime' && options.readLegacyFirstPartyEligible?.(installRelId) === true;
        approvedPackageSha256 = overrides?.marketRecord !== undefined
          ? overrides.marketRecord?.approvedPackageSha256 ?? null
          : options.readApprovedPackageSha256(installRelId);
      } catch {
        trustedSource = null;
        legacyFirstPartyEligible = false;
        approvedPackageSha256 = null;
      }
      const privilegeEvidence = {
        ...(legacyPendingNamespace ? { legacyPendingNamespace: true } : {}),
        ...(trustedSource ? { trustedSource, approvedPackageSha256 } : {}),
        ...(legacyFirstPartyEligible ? { legacyFirstPartyEligible: true } : {}),
      };

      let builtin: boolean;
      try {
        builtin = options.readInstalledBuiltin(ghostId);
      } catch {
        return unavailable('installed-list-read-failed');
      }

      let installOrigin: 'manual' | 'agent-forge' = 'manual';
      if (overrides?.installOrigin !== undefined) {
        installOrigin = overrides.installOrigin;
      } else {
        try {
          installOrigin = options.readInstallOrigin(installRelId);
        } catch {
          installOrigin = 'manual';
        }
      }

      let marketRecord: GhostFirstPartyMarketRecord | null = null;
      if (overrides?.marketRecord !== undefined) {
        marketRecord = overrides.marketRecord;
      } else {
        try {
          const installation = options.readMarketInstallation(ghostId);
          marketRecord = installation
            ? toMarketRecord(installation, approvedPackageSha256)
            : null;
        } catch {
          if (!builtin && !trustedSource && !legacyFirstPartyEligible && installOrigin !== 'agent-forge') {
            return unavailable('market-installation-read-failed');
          }
          marketRecord = null;
        }
      }

      if (identity.membershipKind !== 'org' || !identity.orgId) {
        return {
          kind: 'ready',
          facts: {
            ghostId: logicalGhostId,
            namespace,
            builtin,
            marketRecord,
            currentOrganization: null,
            installOrigin,
            ...(legacyPendingForge ? { legacyPendingForge: true } : {}),
            ...privilegeEvidence,
          },
        };
      }

      const builtinOnlyFacts = (): Extract<GhostFirstPartyFactsLoad, { kind: 'ready' }> => ({
        kind: 'ready',
        facts: { ghostId: logicalGhostId, namespace, builtin, marketRecord, currentOrganization: null, installOrigin, ...(legacyPendingForge ? { legacyPendingForge: true } : {}), ...privilegeEvidence },
      });

      if (installOrigin === 'manual' && isTrustedPublicCindyResource(builtinOnlyFacts().facts)) {
        return builtinOnlyFacts();
      }

      if (identity.orgSlug && (namespace === identity.orgSlug ||
          (legacyPendingNamespace && installOrigin !== 'agent-forge')) ||
          (namespace !== null && identity.orgSlug == null && installOrigin !== 'agent-forge' &&
            marketRecord?.source === 'market' && marketRecord.scope === 'organization' &&
            marketRecord.organizationId === identity.orgId)) {
        return {
          kind: 'ready',
          facts: {
            ghostId: logicalGhostId, namespace, builtin, marketRecord, installOrigin,
            currentOrganization: { organizationId: identity.orgId, orgSlug: identity.orgSlug },
            ...privilegeEvidence,
          },
        };
      }

      let lookup: OrganizationPrefixLookup;
      try {
        lookup = options.lookupOrganizationPrefix(identity.orgId);
      } catch {
        if (
          builtin ||
          trustedSource ||
          legacyFirstPartyEligible ||
          isTrustedPublicSlackBrokerPackage(builtinOnlyFacts().facts)
        ) {
          return builtinOnlyFacts();
        }
        return unavailable('organization-prefix-unavailable');
      }

      if (lookup.kind === 'known') {
        return {
          kind: 'ready',
          facts: {
            ghostId: logicalGhostId,
            namespace,
            builtin,
            marketRecord,
            currentOrganization: {
              organizationId: identity.orgId,
              pluginPrefix: lookup.pluginPrefix,
              orgSlug: identity.orgSlug ?? null,
            },
            installOrigin,
            ...(legacyPendingForge ? { legacyPendingForge: true } : {}),
            ...privilegeEvidence,
          },
        };
      }

      if (
        builtin ||
        trustedSource ||
        legacyFirstPartyEligible ||
        isTrustedPublicSlackBrokerPackage(builtinOnlyFacts().facts)
      ) {
        return builtinOnlyFacts();
      }

      return unavailable(
        lookup.kind === 'absent'
          ? 'organization-prefix-absent'
          : 'organization-prefix-unavailable',
      );
    },
  };
}
