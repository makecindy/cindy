import { useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useChatSessionFile } from '@/components/chat/ChatSessionFileContext';
import { unrequestedSharePath, withOpenedShareKey } from '@/lib/localPathResolver';
import { toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { toast } from '@/lib/toast';
import { useRemoteMediaUrl } from './useRemoteMediaUrl';

export function useToolAudioPlayback(url: string, sessionId?: string) {
  const { t } = useTranslation();
  const { origin, workingDir, localConfirmed } = useChatSessionFile();
  const displayUrl = useRemoteMediaUrl(url, sessionId);
  const [openedUrl, setOpenedUrl] = useState<string | null>(null);
  const mediaOrigin = sessionId ? toRemoteMediaOrigin(origin, workingDir) : undefined;
  const owner = mediaOrigin ?? (sessionId && !localConfirmed ? null : undefined);
  const waitsForUser = unrequestedSharePath(url, workingDir, owner) !== null;
  const opened = openedUrl === url;

  function togglePlay(audio: HTMLAudioElement | null): void {
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (waitsForUser && !opened) flushSync(() => setOpenedUrl(url));
    else if (audio.error) audio.load();
    void audio.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      audio.pause();
      toast.error(t('chat.media.audioUnavailable'));
    });
  }

  if (!waitsForUser) return { displayUrl, src: displayUrl, togglePlay };
  return { displayUrl, src: opened ? withOpenedShareKey(displayUrl) : undefined, togglePlay };
}
