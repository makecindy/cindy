import type { InstalledGhost } from '../../shared/ghost.js';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';
import { isPluginMarketSourceId } from '../../shared/pluginMarket.js';
import type { PluginMarketAuthorizationLookup, PluginMarketInstallationRecord } from '../plugin-market/ledger.js';
import { SOURCE_ID_KEY_ID_PATTERN } from '../plugin-market/sources/sourceId.js';

export function verifiedGitMarketSourceBinding(
  record: PluginMarketInstallationRecord,
  installedRawManifestSha256: string | null,
): { sourceKey: string; keyId: string; sourceId: string } | null {
  if (record.source !== 'git-market') return null;
  if (typeof record.sourceKey !== 'string' || !record.sourceKey) return null;
  if (typeof record.rawManifestSha256 !== 'string' || !record.rawManifestSha256) return null;
  if (!installedRawManifestSha256 || installedRawManifestSha256 !== record.rawManifestSha256) return null;
  const binding: unknown = record.sourceIdBinding;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return null;
  const value = binding as Record<string, unknown>;
  if (
    !isPluginMarketSourceId(value.sourceId) ||
    typeof value.keyId !== 'string' ||
    !SOURCE_ID_KEY_ID_PATTERN.test(value.keyId) ||
    value.sourceKey !== record.sourceKey ||
    value.rawManifestSha256 !== record.rawManifestSha256
  ) {
    return null;
  }
  return { sourceKey: record.sourceKey, keyId: value.keyId, sourceId: value.sourceId };
}

/**
 * Private binding identity for a plugin task page.
 * Custom Git market installs bind to the verified actual fetch source (`sourceIdBinding`)
 * so reinstalling another repository behind the same config cannot inherit old task pages.
 */
export function resolvePluginSessionInstallationKey(
  ghost: InstalledGhost,
  lookupInstallation: (target: { ghostId: string; namespace?: string | null }) => PluginMarketAuthorizationLookup,
  readRawManifestSha256: (dir: string) => string | null,
): string | undefined {
  const kind = ghost.installationSource?.kind ?? 'unknown';
  if (ghost.builtin) return JSON.stringify(['builtin', ghost.namespace ?? null]);
  if (kind === 'local') return JSON.stringify([kind, ghost.namespace ?? null]);
  if (kind === 'unknown') {
    if (ghost.namespaceState !== 'confirmed') return undefined;
    return JSON.stringify(['instance', ghost.namespace ?? null]);
  }
  try {
    const lookup = lookupInstallation({ ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) });
    if (lookup.kind !== 'found' || !lookup.record.installed) return undefined;
    const record = lookup.record;
    if (record.source === 'git-market') {
      const verified = verifiedGitMarketSourceBinding(record, readRawManifestSha256(ghost.dir));
      if (!verified) return undefined;
      return JSON.stringify([
        'market', record.namespace ?? null, record.pluginId, verified.sourceKey, verified.keyId, verified.sourceId,
      ]);
    }
    return JSON.stringify(['market', record.namespace ?? null, record.pluginId, record.sourceKey ?? null]);
  } catch {
    return undefined;
  }
}
