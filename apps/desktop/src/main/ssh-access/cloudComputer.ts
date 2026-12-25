import { readCloudGuest } from '@cindy/auth-client/linux-cloud';
import { isSshAccessHost } from '@cindy/device-link';

export const TENCENT_PUBLIC_IPV4_URL = 'http://metadata.tencentyun.com/latest/meta-data/public-ipv4';
const METADATA_TIMEOUT_MS = 2_000;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export async function detectCloudGuest(platform: NodeJS.Platform | string = process.platform): Promise<boolean> {
  if (platform !== 'linux') return false;
  try {
    return (await readCloudGuest()) !== null;
  } catch {
    return false;
  }
}

export async function readCloudPublicIpv4(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  timeoutMs = METADATA_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const response = await fetchImpl(TENCENT_PUBLIC_IPV4_URL, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const value = (await response.text()).slice(0, 64).trim();
    return IPV4.test(value) && isSshAccessHost(value) ? value : null;
  } catch {
    return null;
  }
}
