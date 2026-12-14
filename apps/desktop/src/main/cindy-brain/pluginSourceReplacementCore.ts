import type { GhostManager } from './GhostManager.js';
import { isReservedConnectionPluginSlug } from './connectionAudienceResolver.js';
import { allocateArchiveInstanceKey } from './pluginInstanceRegistry.js';
import { ghostManifestDigest } from '../plugin-market/ledger.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function sourceArchiveOptions(changed: boolean | undefined): { sourceStateArchiveId?: string } {
  return changed ? { sourceStateArchiveId: allocateArchiveInstanceKey() } : {};
}

export function inspectMarketCommit(
  inspected: Exclude<Awaited<ReturnType<GhostManager['inspect']>>, { rejection: unknown }>,
  expected: { ghostId: string; version: string },
) {
  const manifest = inspected.canonicalManifest;
  if (isReservedConnectionPluginSlug(manifest.id))
    throwIpcError('GHOST_ID_RESERVED', `id "${manifest.id}" 是主机保留的发布者身份,不可装入`);
  if (manifest.id !== expected.ghostId || manifest.version !== expected.version)
    throwIpcError('GHOST_FILE_INVALID', '下载包清单与市场 Release 不一致');
  return { rawManifestSha256: inspected.rawManifestSha256,
    legacyManifestDigest: ghostManifestDigest(inspected.releasedLegacyDigestFormat), canonicalManifest: manifest };
}
