import { useEffect, useRef, useState, type ReactNode } from 'react';

import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { VideoLightbox } from '@/components/chat/VideoLightbox';

export function GhostMediaLightboxHost({
  sessionId,
}: {
  sessionId?: string;
}): ReactNode {
  const [media, setMedia] = useState<{ src: string; kind: 'image' | 'video';
    originSessionId?: string;
  } | null>(null);

  const openingSession = useRef(sessionId);
  openingSession.current = sessionId;

  useEffect(() => {
    const api = window.electronAPI?.ghosts;
    if (!api?.onPreviewMedia) return;
    return api.onPreviewMedia(({ src: next, kind }) => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
      setMedia({ src: next, kind: kind ?? 'image', originSessionId: openingSession.current });
    });
  }, []);

  if (media == null) return null;
  if (media.kind === 'video') {
    return <VideoLightbox src={media.src} sessionId={media.originSessionId} onClose={() => setMedia(null)} />;
  }
  return (
    <ImageLightbox src={media.src} onClose={() => setMedia(null)} sessionId={media.originSessionId}
    />
  );
}
