import { useEffect, useRef, useState } from 'react';

import { AttachmentCollectionContext, PreviewHostScope } from '@/components/chat/AttachmentCollectionContext';
import { ImageGalleryContext } from '@/components/chat/ImageGalleryContext';
import { ImageLightbox, imageSourceSnapshotFields } from '@/components/chat/ImageLightbox';

import {
  MD_IMAGE_LIGHTBOX_EVENT,
  type MdImageLightboxOpenDetail,
} from './markdownImageLivePreview';

type MarkdownImageLightboxState = ReturnType<typeof imageSourceSnapshotFields> & {
  gallery: MdImageLightboxOpenDetail['gallery'] | null;
};

export function MarkdownImageLightboxHost({
  sessionId,
  hostId,
}: {
  sessionId?: string;
  hostId: string;
}) {
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const requestIdRef = useRef(0);
  const [opening, setOpening] = useState<MarkdownImageLightboxState | null>(null);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<MdImageLightboxOpenDetail>).detail;
      if (!detail?.src) return;
      setOpening({
        ...imageSourceSnapshotFields({
          src: detail.src,
          requestId: ++requestIdRef.current,
          sessionId: sessionRef.current,
          galleryId: detail.galleryId,
          enableGallery: Boolean(detail.gallery && detail.gallery.length > 0),
        }),
        gallery: detail.gallery ?? null,
      });
    };
    window.addEventListener(MD_IMAGE_LIGHTBOX_EVENT, onOpen);
    return () => window.removeEventListener(MD_IMAGE_LIGHTBOX_EVENT, onOpen);
  }, []);

  if (opening == null) return null;
  return (
    <AttachmentCollectionContext.Provider value={null}>
      <ImageGalleryContext.Provider value={opening.gallery ?? null}>
        <PreviewHostScope.Provider value={hostId}>
          <ImageLightbox
          {...imageSourceSnapshotFields(opening)}
          onClose={() => setOpening(null)}
          onSourceChangeCancelled={(displayed) =>
            setOpening((current) =>
              current ? { ...current, ...imageSourceSnapshotFields(displayed) } : current,
            )
          }
          />
        </PreviewHostScope.Provider>
      </ImageGalleryContext.Provider>
    </AttachmentCollectionContext.Provider>
  );
}
