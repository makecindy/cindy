import { useEffect, useState, useSyncExternalStore } from 'react';
import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION, resolveRemoteText, type RemoteText } from '@cindy/device-link';
import { isLooseBase64Chars, parseBase64DataUrl } from '@cindy/maker-shared';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { GhostRemoteCardSource } from './ghostCardStore';

export interface RemoteCardIdentity { name: string; icon: string | null }

const MAX_IDENTITIES = 64;
const identities = new Map<string, { read: Promise<RemoteCardIdentity | null>; value?: RemoteCardIdentity }>();
const identityKey = (deviceId: string, sessionId: string, pluginId: string, locale: string) =>
  JSON.stringify([deviceId, sessionId, pluginId, locale]);

subscribeDataOwnerGeneration(() => identities.clear());

export function getCachedRemoteCardIdentity(deviceId: string, sessionId: string, pluginId: string, locale: string): RemoteCardIdentity | null {
  return identities.get(identityKey(deviceId, sessionId, pluginId, locale))?.value ?? null;
}

export function readRemoteCardIdentity(
  deviceId: string,
  sessionId: string,
  pluginId: string,
  locale: string,
): Promise<RemoteCardIdentity | null> {
  const key = identityKey(deviceId, sessionId, pluginId, locale);
  const cached = identities.get(key);
  if (cached) return cached.read;
  const entry: { read: Promise<RemoteCardIdentity | null>; value?: RemoteCardIdentity } = {
    read: window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['image'], locale },
      ref: { collectionId: 'plugin-identities', kind: 'plugin', id: JSON.stringify([sessionId, pluginId]) },
    }]).then((raw) => {
      const resource = raw as { display?: { title?: unknown }; blocks?: Array<{ id?: unknown; data?: unknown }> } | null;
      const title = resource?.display?.title;
      const name = title === undefined ? '' : resolveRemoteText(title as RemoteText, locale);
      const url = (resource?.blocks?.find((block) => block.id === 'icon')?.data as { url?: unknown } | undefined)?.url;
      const parsedIcon = typeof url === 'string'
        ? parseBase64DataUrl(url, /^data:image\/(?:png|jpeg|webp);base64$/)
        : null;
      const icon = typeof url === 'string' && parsedIcon && isLooseBase64Chars(parsedIcon.payload) ? url : null;
      return name ? { name, icon } : null;
    }).catch(() => null),
  };
  if (identities.size >= MAX_IDENTITIES) {
    const oldest = identities.keys().next().value;
    if (oldest !== undefined) identities.delete(oldest);
  }
  identities.set(key, entry);
  void entry.read.then((value) => {
    if (identities.get(key) !== entry) return;
    if (value) entry.value = value;
    else identities.delete(key);
  });
  return entry.read;
}

export function __resetRemoteCardIdentityForTest(): void {
  identities.clear();
}

export function useRemoteCardIdentity(remote: GhostRemoteCardSource | undefined, pluginId: string, locale: string): RemoteCardIdentity | null {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const deviceId = remote?.deviceId;
  const sessionId = remote?.sessionId;
  const key = deviceId && sessionId ? identityKey(deviceId, sessionId, pluginId, locale) : '';
  const [identity, setIdentity] = useState<{ key: string; owner: typeof owner; value: RemoteCardIdentity | null } | null>(null);
  useEffect(() => {
    if (!deviceId || !sessionId) return;
    let active = true;
    void readRemoteCardIdentity(deviceId, sessionId, pluginId, locale).then((value) => {
      if (active && getDataOwnerGeneration() === owner) setIdentity({ key, owner, value });
    });
    return () => { active = false; };
  }, [deviceId, sessionId, pluginId, locale, key, owner]);
  return identity?.key === key && identity.owner === owner ? identity.value : null;
}
