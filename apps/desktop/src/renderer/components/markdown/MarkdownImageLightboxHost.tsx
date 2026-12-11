import { useEffect, useState } from 'react';

import { AttachmentCollectionContext } from '@/components/chat/AttachmentCollectionContext';
import { ImageGalleryContext } from '@/components/chat/ImageGalleryContext';
import { ImageLightbox } from '@/components/chat/ImageLightbox';

import {
  MD_IMAGE_LIGHTBOX_EVENT,
  type MdImageLightboxOpenDetail,
} from './markdownImageLivePreview';

export function MarkdownImageLightboxHost({
  sessionId,
}: {
  sessionId?: string;
}) {
  const [opening, setOpening] = useState<MdImageLightboxOpenDetail | null>(null);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<MdImageLightboxOpenDetail>).detail;
      if (detail?.src) setOpening(detail);
    };
    window.addEventListener(MD_IMAGE_LIGHTBOX_EVENT, onOpen);
    return () => window.removeEventListener(MD_IMAGE_LIGHTBOX_EVENT, onOpen);
  }, []);

  if (opening == null) return null;
  const gallery = opening.gallery ?? null;
  return (
    <AttachmentCollectionContext.Provider value={null}>
      <ImageGalleryContext.Provider value={gallery}>
        <ImageLightbox
          src={opening.src}
          galleryId={opening.galleryId}
          enableGallery={Boolean(gallery && gallery.length > 0)}
          onClose={() => setOpening(null)}
          sessionId={sessionId}
        />
      </ImageGalleryContext.Provider>
    </AttachmentCollectionContext.Provider>
  );
}
