import path from 'node:path';
import { inspectSettingsJson } from './maker-host/inspect-settings-json.js';

export const OWNER_NAMESPACE_CLAIM_MARKER = '.owner-namespace-claim-v1.json';
export const IM_LEGACY_OWNER_MARKER = 'im-legacy-owner.json';

export interface ClaimMarker {
  version: 1;
  ownerKey: string;
  complete: boolean;
}

export function parseOwnerNamespaceClaim(value: unknown): ClaimMarker | null {
  if (!value || typeof value !== 'object') return null;
  const { version, ownerKey, complete } = value as Partial<ClaimMarker>;
  return version === 1 && typeof ownerKey === 'string' && !!ownerKey && typeof complete === 'boolean'
    ? { version, ownerKey, complete } : null;
}

export function readLegacyImOwnerKey(userDataPath: string): string | null | undefined {
  const result = inspectSettingsJson(path.join(userDataPath, IM_LEGACY_OWNER_MARKER), raw => raw.ownerKey, 4096);
  if (result.status !== 'ready') return null;
  if (result.missing) return undefined;
  return typeof result.value === 'string' && result.value ? result.value : null;
}
