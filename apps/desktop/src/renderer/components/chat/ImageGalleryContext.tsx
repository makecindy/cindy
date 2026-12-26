import { createContext } from 'react';
import type { AnnotationStroke } from './lightboxAnnotations';
import type { AttachmentCollectionItem } from './AttachmentCollectionContext';
import { previewSourceName } from '@cindy/maker-shared/attachment-preview';

export interface GalleryImage {
  src: string;
  resolveActionSource?: (src: string) => Promise<string>;
  galleryId?: string;
  annotationSourceUrl?: string;
  annotationStrokes?: readonly AnnotationStroke[];
  scope?: string;
  target?: string;
  occurrence?: GalleryOccurrence;
  workspace?: GalleryWorkspacePath;
  name?: string;
  caption?: string;
}

export interface GalleryOccurrence {
  section: string;
  index: number;
}

export function replySectionId(messageKey: string, partKey: number, nodeId?: string): string {
  return nodeId === undefined ? `${messageKey}\u0000${partKey}` : `${messageKey}\u0000${partKey}\u0000${nodeId}`;
}

export const STRUCTURED_IMAGE_SECTION = '\u0000structured';

export function repeatIndexes(srcs: readonly string[]): number[] {
  const seen = new Map<string, number>();
  return srcs.map((src) => {
    const index = seen.get(src) ?? 0;
    seen.set(src, index + 1);
    return index;
  });
}

export function structuredImageOccurrence(index: number): GalleryOccurrence {
  return { section: STRUCTURED_IMAGE_SECTION, index };
}

export interface GalleryWorkspacePath {
  path: string;
  workingDir: string;
  address: (local: string | undefined) => string | undefined;
}

export const ImageGalleryContext = createContext<readonly GalleryImage[] | null>(null);
export const ImageGalleryScopeContext = createContext<string | null>(null);

export interface GalleryOpening {
  src: string;
  galleryId?: string;
  target?: string;
  occurrence?: GalleryOccurrence;
  scope?: string | null;
}

export function galleryOpeningIndex(
  images: readonly GalleryImage[] | null,
  opening: GalleryOpening,
): number {
  if (!images?.length) return -1;
  if (opening.galleryId) {
    const keyed = images.findIndex((image) => image.galleryId === opening.galleryId);
    if (keyed >= 0) return keyed;
  }
  if (opening.scope) {
    const inScope = (image: GalleryImage) =>
      image.scope === opening.scope &&
      (opening.target ? image.target === opening.target : image.src === opening.src);
    const clicked = opening.occurrence;
    if (clicked) {
      const repeat = images.findIndex(
        (image) =>
          inScope(image) &&
          image.occurrence?.index === clicked.index &&
          image.occurrence.section === clicked.section,
      );
      if (repeat >= 0) return repeat;
    }
    return images.findIndex(inScope);
  }
  return images.findIndex((image) => image.src === opening.src);
}

export function galleryOpeningByTarget(image: GalleryImage | undefined, opening: GalleryOpening): boolean {
  return !!image && !!opening.target && image.target === opening.target;
}

export function galleryImagePreviewItem(image: GalleryImage, id: string): AttachmentCollectionItem {
  return {
    id: image.galleryId ?? id,
    name: image.name || previewSourceName(image.src, 'Image'),
    source: image.src,
    kind: 'image',
    media: true,
    image: image.annotationSourceUrl
      ? { src: image.annotationSourceUrl, initialStrokes: image.annotationStrokes, annotationFallbackSrc: image.src }
      : undefined,
  };
}
