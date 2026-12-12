import { LEGACY_FEISHU_PLUGIN_ID, PUBLIC_FEISHU_PLUGIN_ID } from '@cindy/maker-shared/feishu-plugin';

import type { InstalledGhost } from '../../../shared/ghost.js';
import {
  hasDeliveryNamespace,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
  resolveInstalledGhost,
} from '../../../shared/pluginIdentity.js';
import type { PluginMarketInstallationRecord } from '../../plugin-market/ledger.js';
import type { OrganizationPrefixLookup } from '../../plugin-market/organizationPrefixStore.js';
import type { ScriptGhostResolverRuntime } from '../../scheduler-host/script-capability-ghosts.js';
import {
  loadGhostFirstPartyFactsLoader,
  type GhostFirstPartyFactsIdentity,
  type GhostFirstPartyFactsLoad,
} from '../ghostFirstPartyFacts.js';
import { hasConnectedDefaultOauthAccounts } from '../ghostScriptAccountConnection.js';
import { findTrustedPublicFeishuGhostForScriptTarget } from '../ghostTrustedPublicFeishuTarget.js';
import { isTrustedXdGhostForScriptTarget } from '../ghostTrustedXdTarget.js';

export const RELEASE_SHA256 = 'a'.repeat(64);
export const OTHER_SHA256 = 'b'.repeat(64);

export const PERSONAL_ACCOUNT: GhostFirstPartyFactsIdentity = { membershipKind: 'personal', orgId: null };
export const XD_ACCOUNT: GhostFirstPartyFactsIdentity = { membershipKind: 'org', orgId: 'org-xd', orgSlug: 'xd' };
export const OTHER_ORG_ACCOUNT: GhostFirstPartyFactsIdentity = {
  membershipKind: 'org',
  orgId: 'org-acme',
  orgSlug: 'acme',
};

export interface ScriptGhostInstallFixture {
  ghost: InstalledGhost;
  marketRecord: PluginMarketInstallationRecord | null;
  approvedPackageSha256: string | null;
  installOrigin: 'manual' | 'agent-forge';
  accountConnected: boolean;
}

export type ScriptGhostInstallOverrides = Partial<Omit<ScriptGhostInstallFixture, 'ghost' | 'marketRecord'>> & {
  ghost?: Partial<InstalledGhost>;
  marketRecord?: Partial<PluginMarketInstallationRecord> | null;
};

function feishuManifest(id: string, name: string): InstalledGhost['manifest'] {
  return {
    schemaVersion: 2,
    id,
    name,
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    tools: [{ name: 'call_tool', description: 'feishu operations' }],
    network: {
      hosts: ['open.feishu.cn'],
      secrets: [{
        key: 'feishu_account',
        label: 'Feishu account',
        source: 'oauth',
        inject: { header: 'Authorization', format: 'Bearer {value}' },
        oauth: {
          authorizeUrl: 'https://accounts.example.invalid/authorize',
          tokenUrl: 'https://accounts.example.invalid/token',
          redirectPort: 53684,
        },
      }],
    },
  } as InstalledGhost['manifest'];
}

function marketRecordFor(
  ghost: InstalledGhost,
  base: Pick<PluginMarketInstallationRecord, 'scope' | 'organizationId'>,
): PluginMarketInstallationRecord {
  return {
    pluginId: 'plugin-' + ghost.manifest.id,
    ghostId: ghost.manifest.id,
    releaseId: 'release-1',
    version: ghost.manifest.version,
    sha256: RELEASE_SHA256,
    ...base,
    ...(hasDeliveryNamespace(ghost) ? { namespace: ghost.namespace } : {}),
    source: 'market',
    installed: true,
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function install(
  ghost: InstalledGhost,
  record: Pick<PluginMarketInstallationRecord, 'scope' | 'organizationId'>,
  overrides: ScriptGhostInstallOverrides,
): ScriptGhostInstallFixture {
  const merged: InstalledGhost = { ...ghost, ...overrides.ghost };
  if (merged.namespace === undefined) delete merged.namespace;
  if (merged.namespaceState === undefined) delete merged.namespaceState;
  return {
    ghost: merged,
    marketRecord: overrides.marketRecord === null
      ? null
      : { ...marketRecordFor(merged, record), ...overrides.marketRecord },
    approvedPackageSha256: overrides.approvedPackageSha256 === undefined
      ? RELEASE_SHA256
      : overrides.approvedPackageSha256,
    installOrigin: overrides.installOrigin ?? 'manual',
    accountConnected: overrides.accountConnected ?? true,
  };
}

export function publicMarketInstall(
  id: string,
  overrides: ScriptGhostInstallOverrides = {},
): ScriptGhostInstallFixture {
  return install({
    manifest: feishuManifest(id, 'Public ' + id),
    dir: '/plugins/_ns/_root/' + id,
    namespace: null,
    namespaceState: 'confirmed',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  }, { scope: 'public', organizationId: null }, overrides);
}

export function publicFeishuInstall(overrides: ScriptGhostInstallOverrides = {}): ScriptGhostInstallFixture {
  return publicMarketInstall(PUBLIC_FEISHU_PLUGIN_ID, overrides);
}

export function organizationMarketInstall(
  id: string,
  organization: { organizationId: string; namespace: string },
  overrides: ScriptGhostInstallOverrides = {},
): ScriptGhostInstallFixture {
  return install({
    manifest: feishuManifest(id, 'Organization ' + id),
    dir: '/plugins/_ns/' + organization.namespace + '/' + id,
    namespace: organization.namespace,
    namespaceState: 'confirmed',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' },
  }, { scope: 'organization', organizationId: organization.organizationId }, overrides);
}

export function xdFeishuInstall(overrides: ScriptGhostInstallOverrides = {}): ScriptGhostInstallFixture {
  return organizationMarketInstall(
    LEGACY_FEISHU_PLUGIN_ID,
    { organizationId: 'org-xd', namespace: 'xd' },
    overrides,
  );
}

export function localInstall(id: string, overrides: ScriptGhostInstallOverrides = {}): ScriptGhostInstallFixture {
  return install({
    manifest: feishuManifest(id, 'Local ' + id),
    dir: '/plugins/_ns/local/' + id,
    namespace: 'local',
    namespaceState: 'confirmed',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000003' },
  }, { scope: 'public', organizationId: null }, { marketRecord: null, ...overrides });
}

export interface ScriptGhostTrustHarness extends ScriptGhostResolverRuntime {
  loadFacts(ghost: InstalledGhost): GhostFirstPartyFactsLoad;
  accountProbes(): string[];
}

export function scriptGhostTrustHarness(
  installs: readonly ScriptGhostInstallFixture[],
  account: GhostFirstPartyFactsIdentity,
  options: { organizationPrefix?: OrganizationPrefixLookup } = {},
): ScriptGhostTrustHarness {
  const ghosts = installs.map((entry) => entry.ghost);
  const installAt = (address: string) => installs.find(
    (entry) => installedGhostStoragePart(entry.ghost) === address ||
      installedGhostPhysicalRelId(entry.ghost) === address,
  );
  const isPendingLegacyNamespace = (address: string) =>
    installAt(address)?.ghost.namespaceState === 'pending';
  const loader = loadGhostFirstPartyFactsLoader({
    readInstalledBuiltin: () => false,
    readMarketInstallation: (address) => installAt(address)?.marketRecord ?? null,
    readApprovedPackageSha256: (address) => installAt(address)?.approvedPackageSha256 ?? null,
    lookupOrganizationPrefix: () => options.organizationPrefix ?? {
      kind: 'known',
      pluginPrefix: account.orgSlug ?? null,
    },
    readInstallOrigin: (address) => installAt(address)?.installOrigin ?? 'manual',
    readInstallNamespace: (address) => {
      const ghost = installAt(address)?.ghost;
      return ghost && hasDeliveryNamespace(ghost) ? ghost.namespace : undefined;
    },
    readNamespaceState: (address) => installAt(address)?.ghost.namespaceState ?? 'unknown',
    isPendingLegacyNamespace,
  });
  const loadFacts = (ghost: InstalledGhost) =>
    loader.load(installedGhostStoragePart(ghost), 'runtime', account);
  const findAvailable = (id: string, namespace?: string | null) => {
    const resolved = resolveInstalledGhost(ghosts, id, namespace);
    return resolved.status === 'unique' ? resolved.ghost : null;
  };
  const probes: string[] = [];
  return {
    loadFacts,
    accountProbes: () => [...probes],
    findTrustedXdGhostForScript(id) {
      const ghost = findAvailable(id, 'xd') ?? findAvailable(id);
      if (!ghost) return null;
      return isTrustedXdGhostForScriptTarget(
        ghost,
        loadFacts(ghost),
        isPendingLegacyNamespace(installedGhostStoragePart(ghost)),
      ) ? ghost : null;
    },
    findTrustedPublicFeishuGhostForScript: () =>
      findTrustedPublicFeishuGhostForScriptTarget(ghosts, loadFacts),
    isScriptGhostAccountConnected(ghost) {
      probes.push(installedGhostStoragePart(ghost));
      return hasConnectedDefaultOauthAccounts(ghost, (instanceKey) =>
        installAt(instanceKey)?.accountConnected
          ? [{ isDefault: true, status: 'connected' }]
          : [{ isDefault: true, status: 'expired' }]);
    },
  };
}
