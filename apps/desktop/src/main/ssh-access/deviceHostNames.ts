import { createHash } from 'node:crypto';
import { deviceAliasSlug } from '../../shared/sshAccess.js';

export { deviceAliasSlug };
export const DEVICE_HOST_ALIAS_PREFIX = 'cindy-';
export const DEVICE_HOST_KEY_ALIAS_PREFIX = 'cindy-device-';
export const DEVICE_KNOWN_HOSTS_SETTING = '~/.ssh/cindy_known_hosts';
const SAFE_DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HOST_KEY_ALIAS = /^cindy-device-[A-Za-z0-9_-]{1,64}$/;

function deviceIdToken(deviceId: string): string {
  const token = deviceId.toLowerCase().replace(/[^a-z0-9]/g, '');
  return token.length >= 8 ? token : createHash('sha256').update(deviceId).digest('hex');
}

export function chooseDeviceAlias(name: string | null | undefined, deviceId: string, taken: ReadonlySet<string>): string {
  const slug = deviceAliasSlug(name ?? '');
  if (slug && !taken.has(`${DEVICE_HOST_ALIAS_PREFIX}${slug}`)) return `${DEVICE_HOST_ALIAS_PREFIX}${slug}`;
  const token = deviceIdToken(deviceId);
  for (let length = 8; length < token.length + 4; length += 4) {
    const candidate = `${DEVICE_HOST_ALIAS_PREFIX}${token.slice(0, length)}`;
    if (!taken.has(candidate)) return candidate;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${DEVICE_HOST_ALIAS_PREFIX}${token.slice(0, 8)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function deviceHostKeyAlias(deviceId: string): string {
  const id = SAFE_DEVICE_ID.test(deviceId) ? deviceId : createHash('sha256').update(deviceId).digest('hex').slice(0, 32);
  return `${DEVICE_HOST_KEY_ALIAS_PREFIX}${id}`;
}

export function isDeviceHostKeyAlias(value: unknown): value is string {
  return typeof value === 'string' && HOST_KEY_ALIAS.test(value);
}
