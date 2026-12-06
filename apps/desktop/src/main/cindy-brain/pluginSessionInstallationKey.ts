import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';
import { isPluginMarketSourceId } from '../../shared/pluginMarket.js';
import type { PluginMarketAuthorizationLookup, PluginMarketInstallationRecord } from '../plugin-market/ledger.js';
import { SOURCE_ID_KEY_ID_PATTERN } from '../plugin-market/sources/sourceId.js';

function customGitRecordSourceBinding(
  record: PluginMarketInstallationRecord,
): { sourceKey: string; keyId: string; sourceId: string; approval: unknown } | null {
  if (record.source !== 'git-market') return null;
  if (typeof record.sourceKey !== 'string' || !record.sourceKey) return null;
  if (typeof record.rawManifestSha256 !== 'string' || !record.rawManifestSha256) return null;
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
  return { sourceKey: record.sourceKey, keyId: value.keyId, sourceId: value.sourceId, approval: value.approval };
}

export function verifiedGitMarketSourceBinding(
  record: PluginMarketInstallationRecord,
  installedRawManifestSha256: string | null,
  currentApprovalToken: string | null,
): { sourceKey: string; keyId: string; sourceId: string } | null {
  const binding = customGitRecordSourceBinding(record);
  if (!binding) return null;
  if (!installedRawManifestSha256 || installedRawManifestSha256 !== record.rawManifestSha256) return null;
  if (!currentApprovalToken) return null;
  if (typeof binding.approval !== 'string' || binding.approval !== currentApprovalToken) return null;
  return { sourceKey: binding.sourceKey, keyId: binding.keyId, sourceId: binding.sourceId };
}

/**
 * Private binding identity for a plugin task page.
 * Custom Git market installs bind to the verified actual fetch source (`sourceIdBinding`)
 * so same-source updates preserve pages while reinstalling another repository behind the
 * same config cannot inherit them. When a legitimate Git install lacks `sourceIdBinding`
 * (e.g. an unrelated `includeIf.onbranch` in git config), bind to the Host-persisted
 * approval revision so this installation can still manage its own new pages while
 * rotating on reinstall and never re-granting access to legacy config-only receipts.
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
      const installedRaw = readRawManifestSha256(ghost.dir);
      const currentApprovalToken =
        ghost.approval?.state === 'approved' && ghost.approval.revision
          ? ghostInstallApprovalToken(ghost.approval)
          : null;
      if (record.sourceIdBinding !== undefined) {
        // When a proof exists on the ledger record, it must align with the currently committed
        // install receipt; unaligned or stale proofs suspend access instead of authorizing or
        // falling back to a per-install key.
        const verified = verifiedGitMarketSourceBinding(record, installedRaw, currentApprovalToken);
        if (!verified) return undefined;
        return JSON.stringify([
          'market', record.namespace ?? null, record.pluginId, verified.sourceKey, verified.keyId, verified.sourceId,
        ]);
      }
      if (typeof record.sourceKey !== 'string' || !record.sourceKey) return undefined;
      if (typeof record.rawManifestSha256 === 'string' && record.rawManifestSha256 && installedRaw !== record.rawManifestSha256) {
        return undefined;
      }
      const revision = ghost.approval?.state === 'approved' ? ghost.approval.revision : undefined;
      if (typeof revision !== 'string' || !revision) return undefined;
      return JSON.stringify([
        'market-installation', record.namespace ?? null, record.pluginId, record.sourceKey, revision,
      ]);
    }
    return JSON.stringify(['market', record.namespace ?? null, record.pluginId, record.sourceKey ?? null]);
  } catch {
    return undefined;
  }
}

/**
 * Host-only cleanup scope for plugin task-page activity (update, disable, uninstall).
 * NEVER use this key for page open/update/create authorization.
 *
 * When a custom Git install's live access key is temporarily suspended (for example, after an
 * in-place update committed a new receipt before the ledger write succeeded), this retains the
 * prior verified 6-tuple (so a verified same-source retry matches and keeps activity, while an
 * unverified retry, disable, or uninstall clears the dead pages) or falls back to a cleanup-only
 * `market-cleanup` scope key that never matches any live access key.
 */
export function resolvePluginSessionCleanupKey(
  ghost: InstalledGhost,
  lookupInstallation: (target: { ghostId: string; namespace?: string | null }) => PluginMarketAuthorizationLookup,
  readRawManifestSha256: (dir: string) => string | null,
): string | undefined {
  const accessKey = resolvePluginSessionInstallationKey(ghost, lookupInstallation, readRawManifestSha256);
  if (accessKey !== undefined) return accessKey;
  const kind = ghost.installationSource?.kind ?? 'unknown';
  if (ghost.builtin || kind === 'local' || kind === 'unknown') return undefined;
  try {
    const lookup = lookupInstallation({ ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) });
    if (lookup.kind !== 'found' || !lookup.record.installed) return undefined;
    const record = lookup.record;
    if (record.source !== 'git-market') return undefined;
    if (typeof record.sourceKey !== 'string' || !record.sourceKey) return undefined;
    const priorBinding = customGitRecordSourceBinding(record);
    if (priorBinding) {
      return JSON.stringify([
        'market', record.namespace ?? null, record.pluginId, priorBinding.sourceKey, priorBinding.keyId, priorBinding.sourceId,
      ]);
    }
    return JSON.stringify([
      'market-cleanup', record.namespace ?? null, record.pluginId, record.sourceKey,
    ]);
  } catch {
    return undefined;
  }
}

export interface CustomGitPageCleanupScope {
  namespace: string | null;
  marketPluginId: string;
  configSourceKey: string;
}

/**
 * Extract the custom Git market cleanup scope from a verified 6-tuple, an unverified
 * 5-tuple, or a host-only `market-cleanup` 4-tuple. Used only for activity cleanup
 * (never page open/update access).
 */
export function pluginSessionCustomGitCleanupScope(sourceKey: string): CustomGitPageCleanupScope | null {
  try {
    const parsed: unknown = JSON.parse(sourceKey);
    if (
      Array.isArray(parsed) &&
      ((parsed[0] === 'market' && parsed.length === 6) ||
        (parsed[0] === 'market-installation' && parsed.length === 5) ||
        (parsed[0] === 'market-cleanup' && parsed.length === 4)) &&
      (parsed[1] === null || typeof parsed[1] === 'string') &&
      typeof parsed[2] === 'string' &&
      typeof parsed[3] === 'string' &&
      parsed[3].length > 0
    ) {
      return { namespace: parsed[1], marketPluginId: parsed[2], configSourceKey: parsed[3] };
    }
  } catch {
    // Opaque or non-JSON test keys have no custom Git scope.
  }
  return null;
}

/**
 * Activity-cleanup keys for disable/uninstall/update only (never used for page open/update access).
 * For custom Git market keys, also include the pre-upgrade config-only 4-tuple so stale
 * `running`/`needs-interaction` receipts left from before the upgrade are cleared to `idle`.
 */
export function pluginSessionActivityClearKeys(sourceKey: string): string[] {
  const keys = [sourceKey];
  const scope = pluginSessionCustomGitCleanupScope(sourceKey);
  if (scope) {
    const legacy = JSON.stringify(['market', scope.namespace, scope.marketPluginId, scope.configSourceKey]);
    if (!keys.includes(legacy)) keys.push(legacy);
  }
  return keys;
}

/**
 * Extract the bound approval revision from a 5-tuple `market-installation` key.
 * Returns null for verified 6-tuple keys and all non-revision-bound keys.
 */
export function pluginSessionRevisionBinding(sourceKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(sourceKey);
    if (
      Array.isArray(parsed) &&
      parsed[0] === 'market-installation' &&
      parsed.length === 5 &&
      (parsed[1] === null || typeof parsed[1] === 'string') &&
      typeof parsed[2] === 'string' &&
      typeof parsed[3] === 'string' &&
      parsed[3].length > 0 &&
      typeof parsed[4] === 'string' &&
      parsed[4].length > 0
    ) {
      return parsed[4];
    }
  } catch {
    // Non-JSON or opaque keys are not revision-bound.
  }
  return null;
}

/**
 * After an in-place plugin update commits, clear activity on the previous ownership key
 * whenever the update archived old state to a dedicated archive instance, invalidated a
 * revision-bound (`market-installation`) key via a rotated committed approval revision,
 * or produced a different resolved binding key.
 * Verified same-source updates keep active pages even if the ledger is temporarily
 * out of sync (`next.sourceKey === undefined`).
 */
export async function clearStalePluginPageActivityOnKeyChange(
  previous: { pluginId: string; sourceKey: string | undefined; archivedPluginId?: string },
  next: { pluginId: string; sourceKey: string | undefined; approvalRevision?: string },
  cleaner: ((pluginId: string, sourceKey: string) => Promise<void>) | null | undefined,
): Promise<boolean> {
  if (!previous.sourceKey || !cleaner) return false;
  if (previous.archivedPluginId) {
    await cleaner(previous.archivedPluginId, previous.sourceKey);
    return true;
  }
  const previousRevision = pluginSessionRevisionBinding(previous.sourceKey);
  const revisionInvalidated =
    previousRevision !== null &&
    typeof next.approvalRevision === 'string' &&
    next.approvalRevision.length > 0 &&
    next.approvalRevision !== previousRevision;
  if (!revisionInvalidated) {
    if (!next.sourceKey) return false;
    if (previous.pluginId === next.pluginId && previous.sourceKey === next.sourceKey) return false;
  }
  await cleaner(previous.pluginId, previous.sourceKey);
  return true;
}
