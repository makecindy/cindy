import { useMemo } from 'react';

import { useChatSessionFile } from '@/components/chat/ChatSessionFileContext';
import { toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { rewriteToRemoteMediaOrigin } from '@/../shared/remoteMediaUrl';

export function useRemoteMediaUrl(url: string, sessionId?: string): string {
  const { origin, workingDir } = useChatSessionFile();
  return useMemo(() => {
    const mediaOrigin = sessionId ? toRemoteMediaOrigin(origin, workingDir) : undefined;
    return rewriteToRemoteMediaOrigin(url, mediaOrigin);
  }, [url, sessionId, origin, workingDir]);
}
