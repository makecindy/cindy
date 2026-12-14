import type { PluginMarketDetail, PluginMarketInstallEntry } from '../../../../shared/pluginMarket';

export function installReviewedMarketRelease(
  detail: PluginMarketDetail, installSource: PluginMarketInstallEntry | undefined, expectedInstalledApproval?: string,
) {
  return window.electronAPI.pluginMarket.install(detail.pluginId, {
    expectedReleaseId: detail.releaseId,
    expectedManifest: detail.manifest,
    ...(expectedInstalledApproval ? { expectedInstalledApproval } : {}),
    ...(installSource ? { installSource } : {}),
    allowSourceReplacement: false,
  });
}
