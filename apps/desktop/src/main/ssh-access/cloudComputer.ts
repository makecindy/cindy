import { readCloudGuest } from '@cindy/auth-client/linux-cloud';
import { isSshAccessHost } from '@cindy/device-link';

export const TENCENT_PUBLIC_IPV4_URL = 'http://metadata.tencentyun.com/latest/meta-data/public-ipv4';
export const AWS_METADATA_TOKEN_URL = 'http://169.254.169.254/latest/api/token';
export const AWS_PUBLIC_IPV4_URL = 'http://169.254.169.254/latest/meta-data/public-ipv4';
const METADATA_TIMEOUT_MS = 2_000;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const AWS_METADATA_TOKEN = /^[A-Za-z0-9+/=_-]{1,512}$/;

export async function detectCloudGuest(platform: NodeJS.Platform | string = process.platform): Promise<boolean> {
  if (platform !== 'linux') return false;
  try {
    return (await readCloudGuest()) !== null;
  } catch {
    return false;
  }
}

async function metadataText(response: Response, limit: number): Promise<string | null> {
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return (await response.text()).slice(0, limit).trim();
}

function publicIpv4Of(value: string | null): string | null {
  return value !== null && IPV4.test(value) && isSshAccessHost(value) ? value : null;
}

async function readTencentPublicIpv4(fetchImpl: typeof globalThis.fetch, timeoutMs: number): Promise<string | null> {
  try {
    const response = await fetchImpl(TENCENT_PUBLIC_IPV4_URL, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    return publicIpv4Of(await metadataText(response, 64));
  } catch {
    return null;
  }
}

async function readAwsPublicIpv4(fetchImpl: typeof globalThis.fetch, timeoutMs: number): Promise<string | null> {
  try {
    const tokenResponse = await fetchImpl(AWS_METADATA_TOKEN_URL, {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const token = await metadataText(tokenResponse, 513);
    if (token === null || !AWS_METADATA_TOKEN.test(token)) return null;
    const response = await fetchImpl(AWS_PUBLIC_IPV4_URL, {
      headers: { 'X-aws-ec2-metadata-token': token },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return publicIpv4Of(await metadataText(response, 64));
  } catch {
    return null;
  }
}

export async function readCloudPublicIpv4(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  timeoutMs = METADATA_TIMEOUT_MS,
): Promise<string | null> {
  return (await readTencentPublicIpv4(fetchImpl, timeoutMs)) ?? (await readAwsPublicIpv4(fetchImpl, timeoutMs));
}
