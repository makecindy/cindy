import { createContext, useContext } from 'react';
import type { PreviewItem } from '@cindy/maker-shared/attachment-preview';
import type { AnnotationStroke } from './lightboxAnnotations';

export type AttachmentCollectionImageProps = {
  src?: string;
  annotationEdit?: {
    initialStrokes?: readonly AnnotationStroke[];
    onDraftChange?: (result: { strokes: AnnotationStroke[] }) => void;
    onSave: (result: { strokes: AnnotationStroke[] }) => void | Promise<void>;
  };
  initialStrokes?: readonly AnnotationStroke[];
  annotationFallbackSrc?: string;
  annotationDisabled?: boolean;
};

export type AttachmentCollectionItem = PreviewItem & {
  media?: boolean;
  image?: AttachmentCollectionImageProps;
};

export function normalizedLiveCollectionItem(
  item: AttachmentCollectionItem,
): AttachmentCollectionItem {
  const liveStrokes =
    item.image?.initialStrokes ?? item.image?.annotationEdit?.initialStrokes ?? [];
  if (!item.image) {
    return item.kind === 'image' ? { ...item, image: { initialStrokes: liveStrokes } } : item;
  }
  return {
    ...item,
    image: {
      ...item.image,
      initialStrokes: liveStrokes,
      annotationEdit: item.image.annotationEdit
        ? { ...item.image.annotationEdit, initialStrokes: liveStrokes }
        : undefined,
    },
  };
}

export function readOnlyCollectionItem(
  item: AttachmentCollectionItem,
): AttachmentCollectionItem {
  if (!item.image) return item;
  const frozenStrokes =
    item.image.initialStrokes ?? item.image.annotationEdit?.initialStrokes ?? [];
  return {
    ...item,
    image: {
      ...item.image,
      initialStrokes: frozenStrokes,
      annotationEdit: undefined,
      annotationDisabled: true,
    },
  };
}

export type PreviewLeaveOutcome = 'applied' | 'cancelled' | 'busy';
export type PreviewLeaveGuard = (leave: () => void) => Promise<PreviewLeaveOutcome>;

export const AttachmentCollectionContext = createContext<
  readonly AttachmentCollectionItem[] | null
>(null);
export const MessageStreamPreviewScope = createContext<string | null>(null);
export const MessageStreamPreviewRowScope = createContext<string | null>(null);
export const WorkGroupPreviewScope = createContext<string | null>(null);
export const WorkGroupPreviewAncestors = createContext<readonly string[]>([]);
export const PersistentWorkGroupPreviewScope = createContext<string | null>(null);
export const PreviewHostScope = createContext<string | null>(null);
export const ActivePreviewCollection = createContext<{
  items: readonly AttachmentCollectionItem[];
  index: number;
  select(index: number): void;
  beforeLeave: { current: PreviewLeaveGuard | null };
  onLeaveSettled?(): void;
  scopeRef: { current: HTMLElement | null };
  restoreFocus?(event: Event): void;
} | null>(null);

export function useOpeningCollection(source: string) {
  const items = useContext(AttachmentCollectionContext);
  return items && items.length > 1 && items.some((item) => item.source === source) ? items : null;
}
