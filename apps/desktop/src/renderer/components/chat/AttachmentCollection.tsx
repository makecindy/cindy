import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AttachmentCollectionContext,
  ActivePreviewCollection,
  normalizedLiveCollectionItem,
  readOnlyCollectionItem,
  type AttachmentCollectionItem,
  type PreviewLeaveGuard,
} from './AttachmentCollectionContext';
export {
  AttachmentCollectionContext,
  ActivePreviewCollection,
  useOpeningCollection,
  normalizedLiveCollectionItem,
  type AttachmentCollectionItem,
  type PreviewLeaveGuard,
  type PreviewLeaveOutcome,
} from './AttachmentCollectionContext';
import { ImageLightbox, type ImageSourceSnapshot } from './ImageLightbox';
import { VideoLightbox } from './VideoLightbox';
import { LoadingPreview } from './PreviewChrome';
import { lightboxOwnsShortcutTarget, useLightboxLayerPresence } from '@/lib/lightboxLayer';
const TextLightbox = lazy(() =>
  import('./TextLightbox').then((module) => ({ default: module.TextLightbox })),
);
import { ChatSessionFileProvider, useChatSessionFile } from './ChatSessionFileContext';
import { ImageGalleryContext } from './ImageGalleryContext';

export type CollectionImageProps = NonNullable<AttachmentCollectionItem['image']>;

/** Snapshot the opening collection and file origin. Live messages cannot retarget an open viewer. */
export function AttachmentCollectionPreview({
  items: openingItems,
  source,
  initialItemId,
  onClose,
  initial,
  initialLine,
  triggerRef,
  leaveGuardRef,
  pendingSourceRef,
  onLeaveSettled,
}: {
  items: readonly AttachmentCollectionItem[];
  source: string;
  initialItemId?: string;
  onClose(): void;
  initial?: ReactNode | ((imageProps: CollectionImageProps | undefined) => ReactNode);
  initialLine?: number;
  triggerRef?: React.RefObject<HTMLElement | null>;
  leaveGuardRef?: { current: PreviewLeaveGuard | null };
  pendingSourceRef?: { current: ImageSourceSnapshot | null };
  onLeaveSettled?: () => void;
}) {
  useLightboxLayerPresence();
  const [snapshot] = useState(() => [...openingItems]);
  // Keep the opening order and identity, but read live annotation metadata for
  // those stable ids so returning to an item does not restore a stale draft.
  const items = snapshot.map((item) => {
    const live = openingItems.find((next) => next.id === item.id);
    return live
      ? normalizedLiveCollectionItem({ ...item, image: live.image })
      : readOnlyCollectionItem(item);
  });
  const [start] = useState(() => {
    const byId = initialItemId
      ? snapshot.findIndex((item) => item.id === initialItemId)
      : -1;
    return byId >= 0
      ? byId
      : Math.max(0, snapshot.findIndex((item) => item.source === source));
  });
  const [index, setIndex] = useState(start);
  const fileContext = useChatSessionFile();
  const [origin] = useState(fileContext);
  const beforeLeave = useRef<PreviewLeaveGuard | null>(null);
  const scopeRef = useRef<HTMLElement | null>(null);
  // One owner for a collection page change observed while an independent image
  // operation is busy; the newest requested index is replayed after it settles.
  const pendingIndexRef = useRef<number | null>(null);
  const item = items[index]!;
  const closing = useRef(false);
  const close = () => {
    closing.current = true;
    onClose();
  };
  const restoreFocus = (event: Event) => {
    if (!triggerRef) return;
    event.preventDefault();
    const trigger = triggerRef.current;
    if (closing.current && trigger && document.contains(trigger)) trigger.focus({ preventScroll: true });
  };
  const select = (next: number) => {
    if (next < 0 || next >= items.length) return;
    // Reselecting the displayed item is the user's newest intent: cancel a
    // queued page change before treating the selection as a no-op.
    if (next === index) {
      pendingIndexRef.current = null;
      return;
    }
    // Record the intent before the async guard settles so a reselect-current
    // or newer request cannot be overwritten by an older leave outcome.
    pendingIndexRef.current = next;
    const leave = () => {
      if (pendingIndexRef.current !== next) return;
      beforeLeave.current = null;
      pendingIndexRef.current = null;
      setIndex(next);
    };
    if (!beforeLeave.current) {
      leave();
      return;
    }
    void beforeLeave.current(leave).then((outcome) => {
      // A newer selection owns the pending intent; stale outcomes are inert.
      if (pendingIndexRef.current !== next) return;
      if (outcome === 'applied' || outcome === 'busy') return;
      pendingIndexRef.current = null;
    });
  };
  const selectRef = useRef(select);
  selectRef.current = select;
  const replayPendingCollectionIndex = () => {
    const pending = pendingIndexRef.current;
    if (pending === null) return;
    pendingIndexRef.current = null;
    selectRef.current(pending);
  };
  const settleCollectionLeave = () => {
    replayPendingCollectionIndex();
    onLeaveSettled?.();
  };
  // Host source changes must settle through the currently mounted collection
  // item, not the unmounted initial item's guard.
  useEffect(() => {
    if (!leaveGuardRef) return;
    const guard: PreviewLeaveGuard = async (leave) => {
      const current = beforeLeave.current;
      if (!current) {
        leave();
        return 'applied';
      }
      return current(leave);
    };
    leaveGuardRef.current = guard;
    return () => {
      leaveGuardRef.current = null;
    };
  }, [leaveGuardRef]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.fullscreenElement) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, [contenteditable="true"], video, audio, [role="menu"]'))
        return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      // The image preview is non-modal: its collection arrows must not consume
      // keys whose focus belongs to the conversation behind the float. Modal
      // viewers keep their existing document-level navigation.
      const panel = scopeRef.current;
      if (panel && !lightboxOwnsShortcutTarget(event.target, panel)) return;
      event.preventDefault();
      selectRef.current(index + (event.key === 'ArrowLeft' ? -1 : 1));
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [index]);
  return (
    <ChatSessionFileProvider value={origin}>
      <AttachmentCollectionContext.Provider value={null}>
        <ImageGalleryContext.Provider value={null}>
          <ActivePreviewCollection.Provider value={{ items, index, select, beforeLeave, onLeaveSettled: replayPendingCollectionIndex, scopeRef, restoreFocus }}>
            <Suspense
              key={item.id}
              fallback={<LoadingPreview name={item.name} onClose={close} />}
            >
              {index === start && initial ? (
                typeof initial === 'function'
                  ? initial((items.find((entry) => entry.id === initialItemId) ?? item).image)
                  : initial
              ) : item.media && item.kind === 'image' ? (
                <ImageLightbox
                  src={item.source}
                  filename={item.name}
                  {...item.image}
                  trackPresence={false}
                  onClose={close}
                  leaveGuardRef={leaveGuardRef}
                  pendingSourceRef={pendingSourceRef}
                  onLeaveSettled={settleCollectionLeave}
                />
              ) : item.media && (item.kind === 'video' || item.kind === 'audio') ? (
                <VideoLightbox
                  src={item.source}
                  filename={item.name}
                  kind={item.kind}
                  trackPresence={false}
                  onClose={close}
                />
              ) : (
                <TextLightbox
                  filePath={item.source}
                  fileName={item.name}
                  initialLine={index === start ? initialLine : undefined}
                  trackPresence={false}
                  onClose={close}
                />
              )}
            </Suspense>
          </ActivePreviewCollection.Provider>
        </ImageGalleryContext.Provider>
      </AttachmentCollectionContext.Provider>
    </ChatSessionFileProvider>
  );
}
