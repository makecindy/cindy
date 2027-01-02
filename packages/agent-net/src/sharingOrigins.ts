import { AGENT_NET_CLOCK_OFFSET_CLEAR_MS, sharingOriginValid, sharingOriginsPayload, sharingOriginsPolicyValid, type SharingOrigin, type SharingOrigins, type DeviceCertificate } from '@cindy/agent-net-protocol';
import type { AgentNetSigner } from './portableClient.js';
interface OriginClient {
  certificate: DeviceCertificate; rootPublicKey: string;
  proofNow?(): number;
  clockOffsetMs?(): number;
  request<T>(method: string, resource: string, input?: unknown, options?: { signal?: AbortSignal; retryClockSkew?: boolean }): Promise<T>;
}
const lastPublishedIssuedAt = new WeakMap<OriginClient, number>();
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
  const computeIssuedAt = (minFloor = 0) => {
    const localNow = Date.now();
    const calibrated = client.proofNow ? Math.min(client.proofNow(), localNow) : localNow;
    const floor = Math.min(localNow, Math.max(minFloor, lastPublishedIssuedAt.get(client) ?? 0));
    return Math.max(certificate.issuedAt, calibrated, floor);
  };
  const buildSigned = async (minFloor = 0) => {
    const signedOffset = client.clockOffsetMs?.() ?? 0;
    const issuedAt = computeIssuedAt(minFloor);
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
      const staleFloor = Math.min(Date.now(), initial.issuedAt + 1_000);
      const retryStale = err?.status === 409 && err.code === 'STALE_SHARING_ORIGINS'
        && Boolean(client.proofNow)
        && staleFloor > initial.issuedAt;
      if (!retryAuthSkew && !retryIssuedAtSkew && !retryStale) {
        throw error;
      }
      assertCurrent();
      const retried = await buildSigned(retryStale ? staleFloor : 0);
      await client.request('POST', '/sharing-origins', retried.payload, { signal: controller.signal, retryClockSkew: false });
      publishedIssuedAt = retried.issuedAt;
    }
    lastPublishedIssuedAt.set(client, Math.max(lastPublishedIssuedAt.get(client) ?? 0, publishedIssuedAt));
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
