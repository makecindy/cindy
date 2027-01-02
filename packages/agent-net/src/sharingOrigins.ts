import { AGENT_NET_CLOCK_OFFSET_CLEAR_MS, sharingOriginValid, sharingOriginsPayload, sharingOriginsPolicyValid, type SharingOrigin, type SharingOrigins, type DeviceCertificate } from '@cindy/agent-net-protocol';
import type { AgentNetSigner } from './portableClient.js';
interface OriginClient {
  base?: string;
  certificate: DeviceCertificate; rootPublicKey: string;
  proofNow?(): number;
  clockOffsetMs?(): number;
  request<T>(method: string, resource: string, input?: unknown, options?: { signal?: AbortSignal; retryClockSkew?: boolean }): Promise<T>;
}
const MAX_PUBLISHED_ORIGIN_FLOORS = 256;
const lastPublishedByScope = new Map<string, number>();
const lastPublishedByClient = new WeakMap<OriginClient, number>();
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}
function normalizeOriginBase(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = stripTrailingSlashes(parsed.pathname);
    return `${parsed.origin}${pathname}`;
  } catch {
    return stripTrailingSlashes(trimmed);
  }
}
function originFloorKey(client: OriginClient, certificate: DeviceCertificate): string | null {
  const normalized = typeof client.base === 'string' ? normalizeOriginBase(client.base) : null;
  return normalized ? `${normalized}\0${certificate.networkId}\0${certificate.deviceId}` : null;
}
function readOriginFloor(client: OriginClient, key: string | null): number {
  const scoped = key ? (lastPublishedByScope.get(key) ?? 0) : 0;
  return Math.max(scoped, lastPublishedByClient.get(client) ?? 0);
}
function writeOriginFloor(client: OriginClient, key: string | null, issuedAt: number): void {
  lastPublishedByClient.set(client, Math.max(lastPublishedByClient.get(client) ?? 0, issuedAt));
  if (!key) return;
  const next = Math.max(lastPublishedByScope.get(key) ?? 0, issuedAt);
  if (lastPublishedByScope.has(key)) lastPublishedByScope.delete(key);
  else if (lastPublishedByScope.size >= MAX_PUBLISHED_ORIGIN_FLOORS) {
    const oldest = lastPublishedByScope.keys().next().value;
    if (oldest !== undefined) lastPublishedByScope.delete(oldest);
  }
  lastPublishedByScope.set(key, next);
}
export async function syncAgentNetSharingOrigins(options: {
  client: OriginClient; signer: AgentNetSigner; origins: SharingOrigin[]; assertCurrent(): void;
  verifyCertificate(root: string, value: unknown, now?: number): value is DeviceCertificate;
  verifySignature(publicKey: string, payload: string, signature: string): boolean;
}): Promise<SharingOrigin[]> {
  const { client, signer, assertCurrent } = options, certificate = client.certificate;
  assertCurrent();
  if (certificate.deviceId !== signer.identity.deviceId || certificate.signingKey !== signer.identity.signingKey) throw new Error('AGENT_NET_ORIGIN_IDENTITY_MISMATCH');
  const deduped = new Map<string, SharingOrigin>();
  for (const origin of options.origins) {
    if (!sharingOriginValid(origin)) continue;
    const normalized: SharingOrigin = { server: origin.server, networkId: origin.networkId, rootPublicKey: origin.rootPublicKey, region: origin.region };
    const key = JSON.stringify(normalized);
    if (!deduped.has(key)) deduped.set(key, normalized);
  }
  const published = [...deduped.values()];
  if (published.length > 128) throw new Error('AGENT_NET_ORIGIN_LIMIT');
  const floorKey = originFloorKey(client, certificate);
  const computeIssuedAt = () => {
    const localNow = Date.now();
    const calibrated = client.proofNow ? Math.min(client.proofNow(), localNow) : localNow;
    const floor = Math.min(localNow, readOriginFloor(client, floorKey));
    return Math.max(certificate.issuedAt, calibrated, floor);
  };
  const buildSigned = async (overrideIssuedAt?: number) => {
    const signedOffset = client.clockOffsetMs?.() ?? 0;
    const issuedAt = overrideIssuedAt ?? computeIssuedAt();
    const plain = { v: 2 as const, networkId: certificate.networkId, certificate, issuedAt, origins: published };
    const signature = await signer.sign(sharingOriginsPayload(plain));
    assertCurrent();
    return { signedOffset, issuedAt, payload: { ...plain, signature } };
  };
  const initial = await buildSigned();
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
  try {
    let publishedIssuedAt = initial.issuedAt;
    try {
      await client.request('POST', '/sharing-origins', initial.payload, { signal: controller.signal, retryClockSkew: false });
    } catch (error) {
      const err = error as { status?: unknown; code?: unknown } | null;
      const retryAuthSkew = err?.status === 401 && err.code === 'PROOF_INVALID'
        && Boolean(client.clockOffsetMs && client.proofNow)
        && Math.abs(client.clockOffsetMs!() - initial.signedOffset) > AGENT_NET_CLOCK_OFFSET_CLEAR_MS;
      const retryIssuedAtSkew = err?.status === 400 && err.code === 'INVALID_SHARING_ORIGINS'
        && Boolean(client.clockOffsetMs && client.proofNow)
        && Math.abs(computeIssuedAt() - initial.issuedAt) > AGENT_NET_CLOCK_OFFSET_CLEAR_MS;
      const knownFloor = Math.max(certificate.issuedAt, readOriginFloor(client, floorKey));
      const staleCap = Math.min(Date.now(), initial.issuedAt + 1_000);
      const retryStale = err?.status === 409 && err.code === 'STALE_SHARING_ORIGINS'
        && Boolean(client.proofNow)
        && staleCap > initial.issuedAt
        && knownFloor <= staleCap;
      if (!retryAuthSkew && !retryIssuedAtSkew && !retryStale) {
        throw error;
      }
      assertCurrent();
      const retried = await buildSigned(retryStale ? staleCap : undefined);
      await client.request('POST', '/sharing-origins', retried.payload, { signal: controller.signal, retryClockSkew: false });
      publishedIssuedAt = retried.issuedAt;
    }
    writeOriginFloor(client, floorKey, publishedIssuedAt);
    assertCurrent();
    const result = await client.request<{ origins: SharingOrigins[] }>('GET', '/sharing-origins', undefined, { signal: controller.signal }); assertCurrent();
    if (!Array.isArray(result.origins) || result.origins.length > 256) throw new Error('INVALID_AGENT_NET_ORIGINS');
    const origins = new Map<string, SharingOrigin>();
    for (const doc of result.origins) {
      if (!sharingOriginsPolicyValid(doc) || doc.networkId !== certificate.networkId || doc.certificate.subject !== certificate.subject
        || !options.verifyCertificate(client.rootPublicKey, doc.certificate, doc.issuedAt)
        || !options.verifySignature(doc.certificate.signingKey, sharingOriginsPayload(doc), doc.signature)) continue;
      for (const origin of doc.origins) origins.set(JSON.stringify(origin), origin);
    }
    return [...origins.values()];
  } finally { clearTimeout(timer); controller.abort(); }
}
