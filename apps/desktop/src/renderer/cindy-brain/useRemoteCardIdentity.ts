import { useEffect, useState } from 'react';
import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION, resolveRemoteText, type RemoteText } from '@cindy/device-link';
import { isLooseBase64Chars, parseBase64DataUrl } from '@cindy/maker-shared';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { GhostRemoteCardSource } from './ghostCardStore';

export interface RemoteCardIdentity { name: string; icon: string | null }

const identities = new Map<string, Promise<RemoteCardIdentity | null>>();
const resolvedIdentities = new Map<string, { owner: ReturnType<typeof getDataOwnerGeneration>; value: RemoteCardIdentity }>();

export function getCachedRemoteCardIdentity(deviceId: string, pluginId: string): RemoteCardIdentity | null {
  const key = `${deviceId}\n${pluginId}`;
  const entry = resolvedIdentities.get(key);
  if (!entry) return null;
  if (!isDataOwnerGenerationCurrent(entry.owner)) {
    resolvedIdentities.delete(key);
    return null;
  }
  return entry.value;
}

export function readRemoteCardIdentity(
  deviceId: string,
  sessionId: string,
  pluginId: string,
  locale: string,
): Promise<RemoteCardIdentity | null> {
  const owner = getDataOwnerGeneration();
  const key = `${owner.dataOwnerId ?? ''}\n${owner.generation}\n${deviceId}\n${pluginId}\n${locale}`;
  let read = identities.get(key);
  if (!read) {
    read = window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [{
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
      const value = name ? { name, icon } : null;
      if (value && isDataOwnerGenerationCurrent(owner)) {
        resolvedIdentities.set(`${deviceId}\n${pluginId}`, { owner, value });
      }
      return value;
    }).catch(() => {
      identities.delete(key);
      return null;
    });
    identities.set(key, read);
  }
  return read;
}

export function __resetRemoteCardIdentityForTest(): void {
  identities.clear();
  resolvedIdentities.clear();
}

export function useRemoteCardIdentity(remote: GhostRemoteCardSource | undefined, pluginId: string, locale: string): RemoteCardIdentity | null {
  const [identity, setIdentity] = useState<{ key: string; value: RemoteCardIdentity | null } | null>(null);
  const key = remote ? `${remote.deviceId}\n${pluginId}\n${locale}` : '';
  useEffect(() => {
    if (!remote) return;
    let active = true;
    const owner = getDataOwnerGeneration();
    void readRemoteCardIdentity(remote.deviceId, remote.sessionId, pluginId, locale).then((value) => {
      if (active && isDataOwnerGenerationCurrent(owner)) setIdentity({ key, value });
    });
    return () => { active = false; };
  }, [key]);
  return identity?.key === key ? identity.value : null;
}
