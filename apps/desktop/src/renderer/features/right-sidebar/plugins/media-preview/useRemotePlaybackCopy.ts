import { isSharedTaskPeer } from '@cindy/device-link';
import { useCallback, useEffect, useState } from 'react';

import { createDownloadProgressTracker, observeFileTransferProgress } from '@/lib/fileTransferProgress';
import { toLocalFileUrl } from '@/lib/localPathResolver';
import { fetchChatFileToCache } from '@/lib/remoteFileOpen';
import { initialDownloadProgress } from '../../../../../shared/downloadProgress';
import { extractMediaPathQuery, parseRemoteMediaUrl } from '../../../../../shared/remoteMediaUrl';
import type { SidebarMediaPreview } from '../../../../../shared/sidebarMediaPreview';

function remotePlaybackFile(state: SidebarMediaPreview | null): { deviceId: string; path: string } | null {
  if (state?.kind !== 'video' && state?.kind !== 'audio') return null;
  const remote = parseRemoteMediaUrl(state.src);
  if (remote?.origin.kind !== 'device' || isSharedTaskPeer(remote.origin.deviceId)) return null;
  const path = extractMediaPathQuery(remote.origUrl);
  if (!path || new URL(remote.origUrl).searchParams.has('remoteHostId')) return null;
  return { deviceId: remote.origin.deviceId, path };
}

export function useRemotePlaybackCopy(
  state: SidebarMediaPreview | null,
  workdir: string,
  onFailed: () => void,
) {
  const file = remotePlaybackFile(state);
  const key = file && state ? state.src : null;
  const deviceId = file?.deviceId;
  const path = file?.path;
  const audio = state?.kind === 'audio';
  const [requested, setRequested] = useState<string | null>(null);
  const [copy, setCopy] = useState<{ key: string; url: string } | null>(null);
  const [progress, setProgress] = useState(initialDownloadProgress);
  const active = key !== null && requested === key;

  useEffect(() => {
    if (!active || !key || !deviceId || !path) return;
    let current = true;
    let settled = false;
    setProgress(initialDownloadProgress());
    const track = createDownloadProgressTracker();
    const transfer = observeFileTransferProgress((event) => setProgress(track(event)));
    void fetchChatFileToCache({ kind: 'device', deviceId }, workdir, path, transfer.requestId).then((result) => {
      settled = true;
      transfer.dispose();
      if (!current) return;
      if (!result.ok) {
        onFailed();
        return;
      }
      const url = toLocalFileUrl(result.cachePath);
      setCopy({ key, url: audio ? url.replace('xdt-file:', 'xdt-audio:') : url });
    });
    return () => {
      current = false;
      transfer.dispose();
      if (!settled) void window.electronAPI.fileBrowser.chatCancel(transfer.requestId).catch(() => {});
    };
  }, [active, audio, deviceId, key, onFailed, path, workdir]);

  const reset = useCallback(() => {
    setRequested(null);
    setCopy(null);
  }, []);
  const url = active && copy?.key === key ? copy.url : undefined;
  return {
    url,
    progress: active && !url ? progress : undefined,
    request: key && !active ? () => setRequested(key) : undefined,
    reset,
  };
}
