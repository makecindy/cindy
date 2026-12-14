import { useCallback, useEffect, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import { buildRemoteMediaUrl } from '../../shared/remoteMediaUrl';

const MAIL_IMAGE = /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.(png|jpg|jpeg|gif|webp)$/;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

async function readAsDataUrl(deviceId: string, url: string): Promise<string | null> {
  const ext = MAIL_IMAGE.exec(url)?.[1];
  if (!ext) return null;
  const { base64 } = await window.electronAPI.readImageBytes({ url: buildRemoteMediaUrl({ kind: 'device', deviceId }, url) });
  if (!base64 || base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return null;
  return `data:${MIME[ext]};base64,${base64}`;
}

export function useRemoteMailImages(deviceId: string | undefined, urls: readonly string[]): ((url: string) => string | undefined) | null {
  const owner = getDataOwnerGeneration();
  const [loaded, setLoaded] = useState<{ owner?: DataOwnerGeneration; deviceId?: string; byUrl: ReadonlyMap<string, string> }>({ byUrl: new Map() });
  const wanted = deviceId ? [...new Set(urls.filter((url) => MAIL_IMAGE.test(url)))].sort().join('\n') : '';
  useEffect(() => {
    if (!deviceId || !wanted) return;
    let active = true;
    for (const url of wanted.split('\n')) {
      void readAsDataUrl(deviceId, url).catch(() => null).then((data) => {
        if (!data || !active || !isDataOwnerGenerationCurrent(owner)) return;
        setLoaded((prev) => {
          const byUrl = new Map(prev.owner === owner && prev.deviceId === deviceId ? prev.byUrl : []);
          byUrl.set(url, data);
          return { owner, deviceId, byUrl };
        });
      });
    }
    return () => { active = false; };
  }, [owner, deviceId, wanted]);
  const resolve = useCallback(
    (url: string) => (loaded.owner === owner && loaded.deviceId === deviceId ? loaded.byUrl.get(url) : undefined),
    [loaded, owner, deviceId],
  );
  return deviceId ? resolve : null;
}
