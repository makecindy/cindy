import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@/components/ui/spinner';
import {
  SHARE_DEFERRED_IMAGE_SRC_ATTR,
  SHARE_EXCLUDE_ATTR,
  SHARE_PENDING_IMAGE_ATTR,
} from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';

const PRELOAD_VIEWPORTS = 3;

function shouldDeferImageLoad(src: string | undefined): boolean {
  return typeof src === 'string' && src.length > 0 && !src.startsWith('data:') && !src.startsWith('blob:');
}

type ChatLoadingImageProps = ComponentProps<'img'> & {
  placeholderClassName?: string;
};

export function ChatLoadingImage(props: ChatLoadingImageProps) {
  return <ImageLoad key={props.src} {...props} />;
}

function scrollRootOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    const scrollable = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    if (scrollable && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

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
                if (!image.isConnected) return;
                setLoaded(true);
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
