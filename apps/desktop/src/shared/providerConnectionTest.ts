import type { AgentKind, PiModelApi, ProviderWireProtocol, ProviderProtocolCandidate } from '@cindy/model-providers';
import type { ProviderErrorCode } from './providerErrors';
import type { ProviderBillingCode } from '@cindy/maker-shared/error-redaction';

export interface ProviderConnectionProbeSpec {
  agent: AgentKind;
  baseUrl: string;
  modelId: string;
  authMethod?: 'apiKey' | 'oauth' | 'none';
  wireProtocol?: ProviderWireProtocol;
  api?: PiModelApi;
  catalogPresetId?: string;
  requestPath?: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
}
export type ProviderConnectionTestInput = (
  | { kind: 'saved'; providerId: string; agent: AgentKind }
  | { kind: 'adhoc'; spec: ProviderConnectionProbeSpec; savedProviderId?: string; savedModelsUrl?: string }
) & { requestId?: string; strategy?: 'auto' };
export type ProviderConnectionTestRequest = ProviderConnectionTestInput | { kind: 'cancel'; requestId: string };

export function mergeStoredProbeHeaders(
  storedHeaders: Record<string, string> | null | undefined,
  explicitHeaders: Record<string, string> | undefined,
  options?: { retainCredentialHeaders?: boolean },
): Record<string, string> | undefined {
  if (!storedHeaders) return explicitHeaders;
  const retainCredentialHeaders = options?.retainCredentialHeaders === true;
  const explicitNames = new Set(
    Object.keys(explicitHeaders ?? {}).map((name) => name.toLowerCase()),
  );
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(storedHeaders)) {
    const lower = name.toLowerCase();
    if (
      !retainCredentialHeaders &&
      (lower === 'authorization' || lower === 'x-api-key' || lower === 'x-goog-api-key')
    ) {
      continue;
    }
    if (explicitNames.has(lower)) continue;
    merged[name] = value;
  }
  for (const [name, value] of Object.entries(explicitHeaders ?? {})) merged[name] = value;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

const PROBE_KEY_READ_WARN_INTERVAL_MS = 30_000;
const MAX_PROBE_KEY_READ_WARN_BUCKETS = 64;

const PROBE_KEY_READ_ERRNO_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'EDQUOT', 'EROFS',
  'CREDENTIAL_STORE_UNAVAILABLE',
]);

const PROBE_KEY_READ_MESSAGE_CODES = new Map<string, string>([
  ['provider secret owner is unavailable', 'CREDENTIAL_OWNER_UNAVAILABLE'],
  ['existing provider credential is unreadable', 'CREDENTIAL_FILE_UNREADABLE'],
  ['Provider credential is unreadable', 'CREDENTIAL_FILE_UNREADABLE'],
  ['provider credential encryption is unavailable', 'CREDENTIAL_ENCRYPTION_UNAVAILABLE'],
  ['safeStorage is unavailable', 'CREDENTIAL_ENCRYPTION_UNAVAILABLE'],
  ['unsupported safeStorage payload prefix', 'CREDENTIAL_UNRECOVERABLE'],
  ['CREDENTIAL_IDENTITY_UNAVAILABLE', 'CREDENTIAL_STORE_UNAVAILABLE'],
]);

export function probeSavedKeyReadDiagnosticCode(error: unknown): string {
  if (!(error instanceof Error)) return 'CREDENTIAL_READ_FAILED';
  const { code } = error as { code?: unknown };
  if (typeof code === 'string') {
    if (code === 'ERR_OSSL_BAD_DECRYPT') return 'CREDENTIAL_UNRECOVERABLE';
    if (PROBE_KEY_READ_ERRNO_CODES.has(code)) return code;
  }
  return PROBE_KEY_READ_MESSAGE_CODES.get(error.message) ?? 'CREDENTIAL_READ_FAILED';
}

export function createProbeDiagnosticThrottle(
  intervalMs = PROBE_KEY_READ_WARN_INTERVAL_MS,
  maxBuckets = MAX_PROBE_KEY_READ_WARN_BUCKETS,
): (bucket: string) => { emit: boolean; suppressed: number } {
  const buckets = new Map<string, { lastAt: number; suppressed: number }>();
  return (bucket: string) => {
    const now = Date.now();
    const state = buckets.get(bucket);
    if (state && now >= state.lastAt && now - state.lastAt < intervalMs) {
      state.suppressed += 1;
      return { emit: false, suppressed: 0 };
    }
    for (const [key, entry] of buckets) {
      if (now < entry.lastAt || now - entry.lastAt >= intervalMs) {
        buckets.delete(key);
      }
    }
    buckets.delete(bucket);
    buckets.set(bucket, { lastAt: now, suppressed: 0 });
    if (buckets.size > maxBuckets) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    return { emit: true, suppressed: state?.suppressed ?? 0 };
  };
}

export type ProtocolProbeDecision = 'success' | 'next' | 'blocked' | 'inconclusive' | 'cancelled';
export interface ProtocolProbeAttempt extends ProviderProtocolCandidate {
  code?: ProviderErrorCode;
  status?: number;
  decision: ProtocolProbeDecision;
}
export interface ProviderConnectionTestResult {
  ok: boolean;
  code?: ProviderErrorCode;
  billingCode?: ProviderBillingCode;
  retryAt?: number;
  status?: number;
  latencyMs: number;
  detail?: string;
  modelId?: string;
  decision?: ProtocolProbeDecision;
  selected?: ProviderProtocolCandidate;
  attempts?: ProtocolProbeAttempt[];
}
