import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import Native from '../../modules/cindy-notification-state';

function digest(text: string): string {
  return bytesToHex(sha256(text));
}

export function syncNotificationAvatarOwner(): void {
  const owner = getMobileAuthOwner().accountKey;
  try { Native?.setAvatarOwner?.(owner ? digest(owner) : ''); } catch { return; }
}

subscribeMobileAuthOwner(syncNotificationAvatarOwner);
if (getMobileAuthOwner().accountKey) syncNotificationAvatarOwner();

export function cacheNotificationAvatar(owner: string, deviceId: string, value: string, uri: string): void {
  if (!Native?.cacheAvatar || !owner || owner !== getMobileAuthOwner().accountKey || !deviceId || !uri.startsWith('file://')
    || !/^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|webp|gif)$/.test(value)) return;
  const key = digest(JSON.stringify([owner, deviceId, value])).slice(0, 32);
  try { Native.cacheAvatar(digest(owner), key, uri); } catch { return; }
}
