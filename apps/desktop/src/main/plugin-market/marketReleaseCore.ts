import type { PluginDownloadResponse, VisiblePluginDetail, VisiblePluginSummary } from '@cindy/plugin-protocol';
import { deliveryNamespaceFields, downloadIdentityMatchesPlugin } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { InstalledMarketManifestIdentity } from './installedManifestIdentity.js';
import type { PluginMarketInstallationRecord } from './ledger.js';

export function assertReviewedMarketDownload(download: PluginDownloadResponse, plugin: VisiblePluginSummary | VisiblePluginDetail) {
  if (
    download.sha256 !== plugin.currentRelease.sha256 ||
    download.sizeBytes !== plugin.currentRelease.sizeBytes ||
    !downloadIdentityMatchesPlugin(download, plugin)
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin release metadata changed');
  }
  const expiresAt = Date.parse(download.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throwIpcError('GHOST_DOWNLOAD_AUTHORIZATION_EXPIRED', 'Plugin download authorization expired');
  }
}

export function recordFrom(
  plugin: VisiblePluginSummary | VisiblePluginDetail,
  source: PluginMarketInstallationRecord['source'],
  identity: InstalledMarketManifestIdentity,
): PluginMarketInstallationRecord {
  return {
    pluginId: plugin.id,
    ghostId: plugin.ghostId,
    releaseId: plugin.currentRelease.id,
    version: plugin.currentRelease.version,
    sha256: plugin.currentRelease.sha256,
    scope: plugin.scope,
    organizationId: plugin.organizationId,
    source,
    ...(['market', 'legacy-adopted'].includes(source) ? { defaultInstall: plugin.defaultInstall } : {}),
    ...(['market', 'legacy-adopted'].includes(source) && plugin.scope === 'public' && plugin.organizationAdopted === true
      ? { organizationAdopted: true as const } : {}),
    installed: true,
    updatedAt: new Date().toISOString(),
    manifestDigest: identity.legacyManifestDigest,
    rawManifestSha256: identity.rawManifestSha256,
    ...deliveryNamespaceFields(plugin),
  };
}
