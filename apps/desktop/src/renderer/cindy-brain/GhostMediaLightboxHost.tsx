import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { ImageLightbox, imageSourceSnapshotFields } from '@/components/chat/ImageLightbox';
import { VideoLightbox } from '@/components/chat/VideoLightbox';
import {
  type PreviewLeaveGuard,
  type PreviewLeaveOutcome,
} from '@/components/chat/AttachmentCollectionContext';

type MediaRequest = {
  src: string;
  kind: 'image' | 'video';
  originSessionId?: string;
  galleryId?: string;
  filename?: string;
  enableGallery?: boolean;
  annotationFallbackSrc?: string;
  autoAnnotate?: boolean;
  annotationDisabled?: boolean;
};

export function GhostMediaLightboxHost({
  sessionId,
}: {
  sessionId?: string;
}): ReactNode {
  const [media, setMedia] = useState<MediaRequest | null>(null);
  const mediaRef = useRef<MediaRequest | null>(null);
  mediaRef.current = media;
  const imageLeaveGuardRef = useRef<PreviewLeaveGuard | null>(null);
  const pendingMediaRef = useRef<MediaRequest | null>(null);
  const guardInFlightRef = useRef(false);
  const busyLeavePendingRef = useRef(false);
  const operationSettledRef = useRef(false);
  const replayBusyLeaveRef = useRef<(() => void) | null>(null);

  const openingSession = useRef(sessionId);
  openingSession.current = sessionId;

  const applyMedia = useCallback((request: MediaRequest | null) => {
    pendingMediaRef.current = null;
    mediaRef.current = request;
    setMedia(request);
  }, []);

  const requestMedia = useCallback(
    (request: MediaRequest) => {
      if (guardInFlightRef.current) {
        pendingMediaRef.current = request;
        return;
      }
      if (mediaRef.current?.kind === 'image' && request.kind !== 'image') {
        const guard = imageLeaveGuardRef.current;
        if (guard) {
          guardInFlightRef.current = true;
          busyLeavePendingRef.current = false;
          operationSettledRef.current = false;
          pendingMediaRef.current = request;
          void guard(() => {
            applyMedia(pendingMediaRef.current ?? request);
          }).then((outcome: PreviewLeaveOutcome) => {
            guardInFlightRef.current = false;
            if (outcome === 'applied') return;
            if (outcome === 'busy') {
              busyLeavePendingRef.current = true;
              replayBusyLeaveRef.current?.();
              return;
            }
            const pending = pendingMediaRef.current;
            if (pending?.kind === 'image') applyMedia(pending);
            else pendingMediaRef.current = null;
          });
          return;
        }
      }
      applyMedia(request);
    },
    [applyMedia],
  );
  const replayBusyLeave = useCallback(() => {
    if (
      !busyLeavePendingRef.current ||
      !operationSettledRef.current ||
      guardInFlightRef.current
    ) return;
    const pending = pendingMediaRef.current;
    busyLeavePendingRef.current = false;
    operationSettledRef.current = false;
    if (!pending) return;
    pendingMediaRef.current = null;
    void requestMedia(pending);
  }, [requestMedia]);
  replayBusyLeaveRef.current = replayBusyLeave;
  const settlePendingMediaAfterLeave = useCallback(() => {
    operationSettledRef.current = true;
    replayBusyLeave();
  }, [replayBusyLeave]);

  useEffect(() => {
    const api = window.electronAPI?.ghosts;
    if (!api?.onPreviewMedia) return;
    return api.onPreviewMedia(({ src: next, kind }) => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
      requestMedia({
        src: next,
        kind: kind ?? 'image',
        originSessionId: openingSession.current,
      });
    });
  }, [requestMedia]);

  const closeMedia = useCallback(() => {
    busyLeavePendingRef.current = false;
    operationSettledRef.current = false;
    applyMedia(null);
  }, [applyMedia]);

  if (media == null) return null;
  if (media.kind === 'video') {
    return <VideoLightbox src={media.src} onClose={closeMedia} />;
  }
  return (
    <ImageLightbox
      src={media.src}
      galleryId={media.galleryId}
      filename={media.filename}
      enableGallery={media.enableGallery}
      annotationFallbackSrc={media.annotationFallbackSrc}
      autoAnnotate={media.autoAnnotate}
      annotationDisabled={media.annotationDisabled}
      onClose={closeMedia}
      leaveGuardRef={imageLeaveGuardRef}
      onLeaveSettled={settlePendingMediaAfterLeave}
      onSourceChangeCancelled={(displayed) =>
        setMedia((current) =>
          current
            ? {
                ...current,
                ...imageSourceSnapshotFields(displayed),
                originSessionId: displayed.sessionId,
              }
            : current,
        )
      }
      sessionId={media.originSessionId}
    />
  );
}
