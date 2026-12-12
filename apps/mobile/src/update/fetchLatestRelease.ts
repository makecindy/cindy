import { i18n } from '@/i18n';
import { OTA_SERVER_BASE_URL } from '@/config/env';
import type { UpdateChannel } from '@cindy/maker-shared/update-channel';

const DEFAULT_TIMEOUT_MS = 8000;

export async function fetchLatestRelease(
  platform = 'ios',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  baseUrl = OTA_SERVER_BASE_URL,
  channel: UpdateChannel = 'release',
): Promise<unknown | null> {
  if (!baseUrl) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const channelQuery = channel === 'release' ? '' : `&channel=${channel}`;
    const res = await fetch(`${baseUrl}/latest?platform=${encodeURIComponent(platform)}${channelQuery}&t=${Date.now()}`, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(i18n.t('update.latestRequestFailed', { status: res.status }));
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function probeBetaChannel(
  platform = 'ios',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  baseUrl = OTA_SERVER_BASE_URL,
): Promise<boolean> {
  if (!baseUrl) return false;
  try {
    const record = await fetchLatestRelease(platform, timeoutMs, baseUrl, 'beta');
    return record !== null;
  } catch {
    return false;
  }
}
