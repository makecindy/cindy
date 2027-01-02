import { createHmac, timingSafeEqual } from 'node:crypto';

export interface CutoverReleaseIdentity {
  readonly version: string;
  readonly commit: string;
  readonly region?: 'global' | 'cn';
}

export interface CutoverReleaseMatchFailure {
  readonly ok: false;
  readonly reason: 'missing_release' | 'version_mismatch' | 'commit_mismatch' | 'region_mismatch';
}

export type CutoverReleaseMatchResult =
  | { readonly ok: true }
  | CutoverReleaseMatchFailure;

export interface EndpointIdentity {
  readonly instanceId: string;
  readonly baseUrl: string;
  readonly pid: number;
  readonly version?: string;
  readonly commit?: string;
  readonly region?: string;
  readonly loginSession?: string;
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const COMMIT_PATTERN = /^[a-f0-9]{40}$/;

export function parseCutoverReleaseIdentity(value: unknown): CutoverReleaseIdentity | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const version = record.version;
  const commit = record.commit;
  const region = record.region;
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version) || version === '0.0.0') return null;
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)) return null;
  if (region !== undefined && region !== 'global' && region !== 'cn') return null;
  return Object.freeze({
    version,
    commit,
    ...(region !== undefined ? { region } : {}),
  });
}

export function cutoverReleaseMatches(
  actual: CutoverReleaseIdentity | null | undefined,
  expected: CutoverReleaseIdentity,
): CutoverReleaseMatchResult {
  if (!actual) return { ok: false, reason: 'missing_release' };
  if (actual.version !== expected.version) return { ok: false, reason: 'version_mismatch' };
  if (actual.commit !== expected.commit) return { ok: false, reason: 'commit_mismatch' };
  if (expected.region !== undefined && actual.region !== expected.region) {
    return { ok: false, reason: 'region_mismatch' };
  }
  return { ok: true };
}

export function cutoverProofV2(
  token: string,
  role: 'client' | 'host',
  scope: string,
  endpoint: Pick<EndpointIdentity, 'instanceId' | 'baseUrl' | 'pid'>,
  release: CutoverReleaseIdentity,
  nonce: string,
): string {
  return createHmac('sha256', token).update(JSON.stringify([
    'desktop-cutover-v2',
    role,
    scope,
    endpoint.instanceId,
    endpoint.baseUrl,
    endpoint.pid,
    release.version,
    release.commit,
    release.region ?? '',
    nonce,
  ])).digest('hex');
}

export function proofDigestMatches(received: unknown, expected: string): boolean {
  return typeof received === 'string'
    && /^[a-f0-9]{64}$/.test(received)
    && timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'));
}

export function verifyHostAttachmentRelease(
  body: unknown,
  expected: CutoverReleaseIdentity,
): boolean {
  const actual = parseCutoverReleaseIdentity(body);
  return cutoverReleaseMatches(actual, expected).ok;
}
