import { useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

import { useChatSessionFile } from '@/components/chat/ChatSessionFileContext';
import { unrequestedSharePath, withOpenedShareKey } from '@/lib/localPathResolver';
import { toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { useAudioPlayback } from './useAudioPlayback';
import { useRemoteMediaUrl } from './useRemoteMediaUrl';

export function useToolAudioPlayback(
  url: string,
  sessionId: string | undefined,
  audioRef: RefObject<HTMLAudioElement | null>,
) {
  const { origin, workingDir, localConfirmed } = useChatSessionFile();
  const displayUrl = useRemoteMediaUrl(url, sessionId);
  const [openedUrl, setOpenedUrl] = useState<string | null>(null);
  const mediaOrigin = sessionId ? toRemoteMediaOrigin(origin, workingDir) : undefined;
  const owner = mediaOrigin ?? (sessionId && !localConfirmed ? null : undefined);
  const waitsForUser = unrequestedSharePath(url, workingDir, owner) !== null;
  const opened = openedUrl === url;
  const playUrl = waitsForUser ? withOpenedShareKey(displayUrl) : displayUrl;
  const playback = useAudioPlayback(audioRef, playUrl);

  function toggle(): void {
    if (waitsForUser && !opened) flushSync(() => setOpenedUrl(url));
    playback.toggle();
  }

  return {
    displayUrl,
    src: waitsForUser && !opened ? undefined : playUrl,
    playback: { ...playback, toggle },
  };
}
