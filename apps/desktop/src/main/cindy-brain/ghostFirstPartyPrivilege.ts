import type { PluginScope } from '@cindy/plugin-protocol';
import { PUBLIC_SLACK_PLUGIN_ID, SLACK_OAUTH_BROKER_SLUG } from '@cindy/maker-shared/slack-plugin';

import { GHOST_OFFICIAL_ID_PREFIX, isOfficialGhostId } from '../../shared/ghost.js';

const PACKAGE_SHA256_RE = /^[a-f0-9]{64}$/;

export const FIRST_PARTY_ALIAS_GHOST_IDS = Object.freeze(['cindy-web-search', 'xd-mivo'] as const);

export type GhostFirstPartyBasis =
  | 'builtin-official'
  | 'market-public'
  | 'market-organization-current'
  | 'forge-current-org'
  | 'legacy-existing-install'
  | 'denied-alias'
  | 'denied-foreign-org'
  | 'denied-unknown-origin';

export interface GhostFirstPartyPrivilege {
  brokerEligible: boolean;
  hostPrimitiveEligible: boolean;
  basis: GhostFirstPartyBasis;
}

export interface GhostFirstPartyMarketRecord {
  scope: PluginScope;
  organizationId: string | null;
  source: 'market' | 'legacy-adopted' | 'git-market' | 'local-market';
  installed: boolean;
  sha256: string;
  approvedPackageSha256: string | null;
}

export interface GhostFirstPartyCurrentOrganization {
  organizationId: string;
  pluginPrefix?: string | null;
  orgSlug?: string | null;
}

export interface GhostFirstPartyFacts {
  ghostId: string;
  namespace: string | null;
  builtin: boolean;
  marketRecord: GhostFirstPartyMarketRecord | null;
  currentOrganization: GhostFirstPartyCurrentOrganization | null;
  installOrigin: 'manual' | 'agent-forge';
  legacyPendingForge?: boolean;
  legacyPendingNamespace?: boolean;
  trustedSource?: GhostFirstPartyTrustedSource | null;
  approvedPackageSha256?: string | null;
  legacyFirstPartyEligible?: boolean;
}

export interface GhostFirstPartyTrustedSource {
  kind: 'builtin-official';
  ghostId: string;
  namespace: string | null;
  packageSha256: string;
}

export function hasTrustedFirstPartySource(facts: GhostFirstPartyFacts): boolean {
  const source = facts.trustedSource;
  return source != null && source.ghostId === facts.ghostId &&
    source.namespace === facts.namespace &&
    PACKAGE_SHA256_RE.test(source.packageSha256) &&
    source.packageSha256 === facts.approvedPackageSha256;
}

export function isTrustedPublicCindyResource(facts: GhostFirstPartyFacts): boolean {
  const record = facts.marketRecord;
  return facts.namespace === null && facts.ghostId.startsWith(GHOST_OFFICIAL_ID_PREFIX) &&
    record !== null && record.installed && record.source === 'market' &&
    record.scope === 'public' && record.organizationId === null &&
    record.approvedPackageSha256 !== null && PACKAGE_SHA256_RE.test(record.sha256) &&
    record.sha256 === record.approvedPackageSha256;
}

export function captureLegacyFirstPartyEligibility(input: {
  legacyExistingInstall: boolean;
  ghostId: string;
  namespace: string | null;
  approved: boolean;
  approvedPackageSha256: string | null;
  marketRecord: (GhostFirstPartyMarketRecord & { ghostId: string; namespace?: string | null }) | null;
  approvedOfficialTrust?: boolean;
}): boolean {
  const record = input.marketRecord;
  if (!input.legacyExistingInstall || !input.approved || input.namespace !== null ||
      !isOfficialGhostId(input.ghostId) || input.approvedPackageSha256 === null ||
      !PACKAGE_SHA256_RE.test(input.approvedPackageSha256)) return false;
  if (input.approvedOfficialTrust === true) return true;
  return record !== null && record.ghostId === input.ghostId &&
    record.namespace == null &&
    record.installed && record.source === 'market' &&
    record.scope === 'public' && record.organizationId === null &&
    record.approvedPackageSha256 !== null && PACKAGE_SHA256_RE.test(record.sha256) &&
    record.approvedPackageSha256 === input.approvedPackageSha256 &&
    record.sha256 === record.approvedPackageSha256;
}

function isCurrentOrganizationRecord(
  record: GhostFirstPartyMarketRecord,
  currentOrganization: GhostFirstPartyCurrentOrganization | null,
): boolean {
  return (
    record.scope === 'organization' &&
    currentOrganization !== null &&
    record.organizationId === currentOrganization.organizationId
  );
}

export function marketInstallationMatchesApprovedPackage(
  record: GhostFirstPartyMarketRecord,
  currentOrganization: GhostFirstPartyCurrentOrganization | null,
): boolean {
  return (
    record.installed &&
    record.source === 'market' &&
    isCurrentOrganizationRecord(record, currentOrganization) &&
    record.approvedPackageSha256 !== null &&
    PACKAGE_SHA256_RE.test(record.sha256) &&
    PACKAGE_SHA256_RE.test(record.approvedPackageSha256) &&
    record.sha256 === record.approvedPackageSha256
  );
}

export function isTrustedMivoSecretAlias(facts: GhostFirstPartyFacts, pendingLegacy: boolean): boolean {
  if (facts.ghostId !== 'xd-mivo') return false;
  if (facts.builtin && facts.trustedSource?.kind === 'builtin-official' &&
      hasTrustedFirstPartySource(facts)) return true;
  const record = facts.marketRecord;
  if (!record || record.source !== 'market' || record.scope !== 'organization' ||
      !record.installed || !record.organizationId) return false;
  if (facts.currentOrganization &&
      record.organizationId !== facts.currentOrganization.organizationId) return false;
  if (!(facts.namespace === 'xd' || (facts.namespace === null && pendingLegacy))) return false;
  return record.approvedPackageSha256 !== null &&
    PACKAGE_SHA256_RE.test(record.sha256) &&
    PACKAGE_SHA256_RE.test(record.approvedPackageSha256) &&
    record.sha256 === record.approvedPackageSha256;
}

function allow(basis: GhostFirstPartyBasis, hostPrimitiveEligible: boolean): GhostFirstPartyPrivilege {
  return { brokerEligible: true, hostPrimitiveEligible, basis };
}

function deny(basis: Extract<GhostFirstPartyBasis, `denied-${string}`>): GhostFirstPartyPrivilege {
  return { brokerEligible: false, hostPrimitiveEligible: false, basis };
}

export function matchesPendingLegacyForge(
  ghostId: string,
  namespace: string | null,
  pending: boolean,
  pluginPrefix: string | null,
): boolean {
  return pending && namespace === null && !!pluginPrefix && ghostId.startsWith(pluginPrefix + '-');
}

export function isTrustedPublicMarketPackage(facts: GhostFirstPartyFacts): boolean {
  const record = facts.marketRecord;
  return facts.namespace === null && facts.installOrigin === 'manual' &&
    record !== null && record.installed && record.source === 'market' &&
    record.scope === 'public' && record.organizationId === null &&
    record.approvedPackageSha256 !== null && PACKAGE_SHA256_RE.test(record.sha256) &&
    record.sha256 === record.approvedPackageSha256;
}

export function resolveGhostFirstPartyPrivilege(facts: GhostFirstPartyFacts): GhostFirstPartyPrivilege {
  if (facts.namespace === 'local') return deny('denied-unknown-origin');

  if (facts.namespace === null && facts.installOrigin === 'manual' &&
      facts.legacyFirstPartyEligible === true && facts.currentOrganization?.pluginPrefix != null &&
      facts.ghostId.startsWith(facts.currentOrganization.pluginPrefix + '-') && isOfficialGhostId(facts.ghostId) &&
      (facts.marketRecord === null || (facts.marketRecord.installed &&
        facts.marketRecord.source === 'market' && facts.marketRecord.scope === 'public' &&
        facts.marketRecord.organizationId === null &&
        PACKAGE_SHA256_RE.test(facts.marketRecord.sha256) &&
        facts.marketRecord.sha256 === facts.marketRecord.approvedPackageSha256))) {
    return allow('legacy-existing-install', false);
  }

  if (facts.installOrigin === 'agent-forge') {
    const orgSlug = facts.currentOrganization?.orgSlug;
    const legacyMatchesCurrentOrg = matchesPendingLegacyForge(
      facts.ghostId,
      facts.namespace,
      facts.legacyPendingForge === true,
      facts.currentOrganization?.pluginPrefix ?? null,
    );
    if (!orgSlug || (facts.namespace !== orgSlug && !legacyMatchesCurrentOrg)) {
      return deny(facts.currentOrganization ? 'denied-foreign-org' : 'denied-unknown-origin');
    }
    return allow('forge-current-org', false);
  }

  const record = facts.marketRecord;
  if (record !== null) {
    if (!record.installed) {
      return deny('denied-unknown-origin');
    }
    if (record.scope === 'organization') {
      if (record.source !== 'market') return deny('denied-unknown-origin');
      const organization = facts.currentOrganization;
      if (facts.namespace === null) {
        if (facts.legacyPendingNamespace !== true) return deny('denied-unknown-origin');
      } else if (organization?.orgSlug != null && facts.namespace !== organization.orgSlug) {
        return deny('denied-foreign-org');
      }
      if (!isCurrentOrganizationRecord(record, organization)) {
        return deny('denied-foreign-org');
      }
      if (!marketInstallationMatchesApprovedPackage(record, organization)) {
        return deny('denied-unknown-origin');
      }
      return allow('market-organization-current', false);
    }
    return deny('denied-unknown-origin');
  }

  return deny('denied-unknown-origin');
}

export function byokModelRelayOrganization(facts: GhostFirstPartyFacts): string | null {
  const organization = facts.currentOrganization;
  if (!organization?.orgSlug || facts.namespace !== organization.orgSlug || facts.namespace === 'local'
    || facts.builtin || facts.legacyPendingForge || facts.legacyPendingNamespace) return null;
  const { basis } = resolveGhostFirstPartyPrivilege(facts);
  return basis === 'market-organization-current' || basis === 'forge-current-org'
    ? organization.organizationId : null;
}

export function isTrustedPublicSlackBrokerPackage(facts: GhostFirstPartyFacts): boolean {
  if (facts.ghostId !== PUBLIC_SLACK_PLUGIN_ID || facts.namespace !== null) return false;
  if (isTrustedPublicMarketPackage(facts)) return true;
  return facts.builtin && facts.trustedSource?.kind === 'builtin-official' && hasTrustedFirstPartySource(facts);
}

export function authorizeGhostTokenBroker(
  _ghostId: string,
  load: { kind: 'ready'; facts: GhostFirstPartyFacts } | { kind: string },
  brokerSlug?: string,
): boolean {
  if (load.kind !== 'ready' || !('facts' in load)) return false;
  if (brokerSlug === SLACK_OAUTH_BROKER_SLUG) {
    return isTrustedPublicSlackBrokerPackage(load.facts);
  }
  return resolveGhostFirstPartyPrivilege(load.facts).brokerEligible;
}

export function authorizeGhostHostPrimitive(
  _ghostId: string,
  load: { kind: 'ready'; facts: GhostFirstPartyFacts } | { kind: string },
): boolean {
  if (load.kind !== 'ready' || !('facts' in load)) return false;
  return resolveGhostFirstPartyPrivilege(load.facts).hostPrimitiveEligible;
}
