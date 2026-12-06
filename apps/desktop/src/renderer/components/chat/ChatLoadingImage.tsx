import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@/components/ui/spinner';
import {
  SHARE_DEFERRED_IMAGE_SRC_ATTR,
  SHARE_EXCLUDE_ATTR,
  SHARE_PENDING_IMAGE_ATTR,
} from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';

/**
 * How far outside the scroll viewport a chat image starts loading, in viewport
 * heights above and below. Generous on purpose, so switching back to a task or
 * scrolling normally finds images already there; only images far away wait
 * instead of saturating the device link (remote) or main I/O and Chromium's
 * image decode cache (local image-heavy sessions).
 */
const PRELOAD_VIEWPORTS = 3;

/**
 * Inline data/blob URLs are already in memory; external, local-protocol, and
 * remote images wait until near the scroll viewport.
 */
function shouldDeferImageLoad(src: string | undefined): boolean {
  return typeof src === 'string' && src.length > 0 && !src.startsWith('data:') && !src.startsWith('blob:');
}

type ChatLoadingImageProps = ComponentProps<'img'> & {
  /**
   * Replaces the default 280×180 loading frame, e.g. to fill a fixed-size tile so the
   * frame occupies exactly the space the image will take.
   */
  placeholderClassName?: string;
};

/** Keep a visible frame until the browser has received and decoded the image. */
export function ChatLoadingImage(props: ChatLoadingImageProps) {
  // A changed URL starts a fresh load, including late remote-origin resolution.
  return <ImageLoad key={props.src} {...props} />;
}

/** The nearest ancestor that actually scrolls vertically; the margin follows its height. */
function scrollRootOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    const scrollable = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    if (scrollable && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

/**
 * Off-screen chat images wait until near the scroll viewport before fetching.
 * The hidden `<img>` cannot use native lazy loading (it never becomes visible),
 * so the visible placeholder is observed instead. Once near, it stays near.
 */
function useNearScrollViewport(defer: boolean) {
  const placeholderRef = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(!defer);
  useEffect(() => {
    if (near) return;
    const placeholder = placeholderRef.current;
    if (!placeholder || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    let observer: IntersectionObserver | null = null;
    const observeNearScroll = () => {
      const root = scrollRootOf(placeholder);
      // rootMargin percentages resolve against the root's width, so use pixels.
      const preload = Math.round(PRELOAD_VIEWPORTS * (root?.clientHeight ?? window.innerHeight));
      const intersection = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          intersection.disconnect();
          setNear(true);
        },
        { root, rootMargin: `${preload}px 0px` },
      );
      intersection.observe(placeholder);
      observer = intersection;
    };
    // Inside a hidden panel (e.g. an inactive sidebar tab) nothing has a size yet, so
    // the scroll root cannot be found. Wait until the placeholder is laid out.
    if (placeholder.getClientRects().length === 0 && typeof ResizeObserver !== 'undefined') {
      const layout = new ResizeObserver(() => {
        if (placeholder.getClientRects().length === 0) return;
        layout.disconnect();
        observeNearScroll();
      });
      layout.observe(placeholder);
      return () => {
        layout.disconnect();
        observer?.disconnect();
      };
    }
    observeNearScroll();
    return () => observer?.disconnect();
  }, [near]);
  return { placeholderRef, near };
}

function ImageLoad({ onLoad, style, className, src, placeholderClassName, ...props }: ChatLoadingImageProps) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState(false);
  const { placeholderRef, near } = useNearScrollViewport(shouldDeferImageLoad(src));
  return (
    <>
      {!loaded && (
        <span
          ref={placeholderRef}
          {...{ [SHARE_EXCLUDE_ATTR]: '' }}
          role="status"
          aria-label={t('chat.imageMissing.loading')}
          className={cn(
            'inline-flex items-center justify-center rounded-xl bg-[var(--surface-chip)] text-[var(--text-tertiary)]',
            placeholderClassName ?? 'min-h-[180px] w-[280px] max-w-full self-start',
          )}
        >
          <Spinner size={16} aria-hidden="true" />
        </span>
      )}
      <img
        {...props}
        src={near ? src : undefined}
        // 分享图自己读图片字节,不必等这里加载完:克隆时去掉占位、显示这张图;
        // 还没滚到附近、暂缓加载的图把地址交给分享管线。
        {...(loaded ? {} : { [SHARE_PENDING_IMAGE_ATTR]: '' })}
        {...(near ? {} : { [SHARE_DEFERRED_IMAGE_SRC_ATTR]: src })}
        className={cn(
          className,
          loaded && 'motion-safe:animate-fade-in',
        )}
        style={loaded ? style : { ...style, display: 'none' }}
        onLoad={(event) => {
          const image = event.currentTarget;
          if (typeof image.decode === 'function') {
            void image.decode().then(
              () => {
                if (image.isConnected) setLoaded(true);
              },
              () => {
                // Reuse the existing error/retry path; a replaced image must not
                // report a late decode failure against the new source.
                if (!image.isConnected) return;
                setLoaded(true);
                // Chromium rejects img.decode() with EncodingError once its
                // image decode cache fills up (e.g. long image-heavy sessions),
                // even when the image loaded cleanly with valid dimensions and
                // paints normally on demand. Only treat zero-dimension failures
                // as broken.
                if (image.naturalWidth === 0 || image.naturalHeight === 0) {
                  image.dispatchEvent(new Event('error'));
                }
              },
            );
          } else {
            setLoaded(true);
          }
          onLoad?.(event);
        }}
      />
    </>
  );
}
