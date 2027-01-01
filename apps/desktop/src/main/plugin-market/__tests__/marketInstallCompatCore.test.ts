import type { VisiblePluginSummary } from '@cindy/plugin-protocol';
import { expect, it } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { legacyOrganizationDeliveryTarget, organizationDeliveryTarget } from '../marketInstallCompatCore.js';
import type { PluginMarketInstallationRecord } from '../ledger.js';
import type { InstalledMarketManifestIdentity } from '../installedManifestIdentity.js';

it('resolves only one manifest-proven historical organization delivery route', () => {
  const sha = 'a'.repeat(64);
  const manifest = { schemaVersion: 3, id: 'org-tool', version: '1.0.0', entry: 'main.js', kind: 'chip', name: 'Tool' } as const;
  const release = { id: 'release', version: manifest.version, sha256: sha, sizeBytes: 100, publishedAt: '', icon: null };
  const summary: VisiblePluginSummary = { id: 'catalog-item', ghostId: manifest.id, name: manifest.name, description: null,
    author: null, defaultInstall: false, scope: 'organization', organizationId: 'org-1', currentRelease: release };
  const identity: InstalledMarketManifestIdentity = { manifest, rawManifestSha256: sha, legacyManifestDigest: sha, legacyManifestDigests: [] };
  const ghost = (namespace: string): InstalledGhost => ({ namespace, manifest, dir: '/fixture/org-tool', enabled: true,
    approval: { state: 'approved', revision: 'approved-1' } });
  const row = (namespace: string): PluginMarketInstallationRecord => ({ ghostId: manifest.id, namespace, source: 'market',
    scope: summary.scope, organizationId: summary.organizationId, installed: true, pluginId: summary.id, rawManifestSha256: sha,
    releaseId: release.id, sha256: sha, version: release.version, updatedAt: '2026-01-01' });
  const resolve = (records: PluginMarketInstallationRecord[]) =>
    legacyOrganizationDeliveryTarget(summary, [ghost('first'), ghost('second')], records, () => identity);
  expect(resolve([row('first')]).namespace).toBe('first');
  expect(resolve([row('first'), row('second')])).toBe(summary);
  expect(resolve([{ ...row('first'), organizationId: 'org-2' }])).toBe(summary);
  expect(resolve([{ ...row('first'), rawManifestSha256: undefined }])).toBe(summary);
  const { namespace: _namespace, ...local } = ghost('first');
  expect(organizationDeliveryTarget(summary, [local], () => 'first')).toBe(summary);
});
