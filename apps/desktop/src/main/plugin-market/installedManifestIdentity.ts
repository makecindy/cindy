import type { GhostManifest } from '../../shared/ghost.js';
import { isValidPluginNamespace } from '@cindy/plugin-protocol';
import type { InstalledGhostManifestSnapshot } from '../installedGhostManifest.js';
import {
  ghostManifestDigest,
  legacyNoSlotsGhostManifestDigest,
  type PluginMarketInstallationRecord,
} from './ledger.js';

export interface InstalledMarketManifestIdentity {
  manifest: GhostManifest;
  rawManifestSha256: string;
  legacyManifestDigest: string;
  legacyManifestDigests: readonly string[];
}

export function installedMarketManifestIdentity(
  snapshot: InstalledGhostManifestSnapshot,
): InstalledMarketManifestIdentity {
  const legacyManifestDigests = new Set<string>();
  for (const format of snapshot.legacyDigestFormats) {
    legacyManifestDigests.add(ghostManifestDigest(format));
    legacyManifestDigests.add(legacyNoSlotsGhostManifestDigest(format));
  }
  return {
    manifest: snapshot.manifest,
    rawManifestSha256: snapshot.rawManifestSha256,
    legacyManifestDigest: ghostManifestDigest(snapshot.releasedLegacyDigestFormat),
    legacyManifestDigests: [...legacyManifestDigests],
  };
}

export function verifyInstalledMarketManifest(
  record: PluginMarketInstallationRecord,
  identity: InstalledMarketManifestIdentity,
  options: { allowLegacyRecordWithoutDigest?: boolean } = {},
): boolean {
  if (record.rawManifestSha256 !== undefined) {
    return record.rawManifestSha256 === identity.rawManifestSha256;
  }
  if (record.manifestDigest !== undefined) {
    return identity.legacyManifestDigests.includes(record.manifestDigest);
  }
  return options.allowLegacyRecordWithoutDigest === true;
}

export function legacyManifestIdentityMatches(
  record: PluginMarketInstallationRecord,
  identity: InstalledMarketManifestIdentity,
): boolean {
  return (
    record.rawManifestSha256 === undefined &&
    record.manifestDigest !== undefined &&
    identity.legacyManifestDigests.includes(record.manifestDigest)
  );
}

export function installedIdentityMatchesManifest(
  identity: InstalledMarketManifestIdentity,
  manifest: GhostManifest,
): boolean {
  return identity.legacyManifestDigests.includes(ghostManifestDigest(manifest));
}

export function installedIdentityMatchesEvidence(
  identity: InstalledMarketManifestIdentity,
  evidence: { approvedManifest: GhostManifest; declaredDownloadHosts?: readonly string[] },
): boolean {
  const { approvedManifest, declaredDownloadHosts } = evidence;
  return installedIdentityMatchesManifest(identity, declaredDownloadHosts
    ? { ...approvedManifest, network: { ...approvedManifest.network, hosts: [...declaredDownloadHosts] } }
    : approvedManifest);
}

interface OrganizationInstallationEvidenceInput {
  records: readonly PluginMarketInstallationRecord[];
  evidence: { packageSha256: string | null; approvedManifest: GhostManifest; declaredDownloadHosts?: readonly string[]; legacyMigrated: boolean } | null;
  identity: InstalledMarketManifestIdentity | null;
}

export function hasVerifiedLegacyMarketInstallation(
  input: OrganizationInstallationEvidenceInput,
): boolean {
  const { evidence, identity } = input;
  if (!evidence?.legacyMigrated || evidence.packageSha256 !== null || !identity ||
      !installedIdentityMatchesEvidence(identity, evidence)) return false;
  if (input.records.length !== 1) return false;
  const record = input.records[0]!;
  return record.installed && /^[a-f0-9]{64}$/.test(record.sha256) &&
    (record.source === 'market' || record.source === 'legacy-adopted') &&
    record.ghostId === identity.manifest.id && record.version === identity.manifest.version &&
    verifyInstalledMarketManifest(record, identity);
}

function matchesApprovedOrganizationInstallation(
  record: PluginMarketInstallationRecord,
  input: OrganizationInstallationEvidenceInput,
  allowLegacyReceiptWithoutStoredIdentity = false,
): boolean {
  const { evidence, identity } = input;
  if (!evidence || !identity) return false;
  if (record.scope !== 'organization' ||
      (record.source !== 'market' && record.source !== 'legacy-adopted') ||
      !record.organizationId ||
      record.ghostId !== identity.manifest.id || record.version !== identity.manifest.version ||
      (record.namespace !== undefined && !isValidPluginNamespace(record.namespace)) ||
      (evidence.packageSha256 !== null && evidence.packageSha256 !== record.sha256) ||
      (evidence.packageSha256 === null && !evidence.legacyMigrated) ||
      !installedIdentityMatchesEvidence(identity, evidence)) return false;
  return verifyInstalledMarketManifest(record, identity) ||
    (record.rawManifestSha256 === undefined && record.manifestDigest === undefined &&
      (evidence.packageSha256 === record.sha256 ||
        (allowLegacyReceiptWithoutStoredIdentity && evidence.packageSha256 === null)));
}

export function hasVerifiedDisconnectedOrganizationInstallation(
  input: OrganizationInstallationEvidenceInput,
): boolean {
  return input.records.some((record) => !record.installed &&
    /^[a-f0-9]{64}$/.test(record.sha256) &&
    matchesApprovedOrganizationInstallation(record, input, true));
}
