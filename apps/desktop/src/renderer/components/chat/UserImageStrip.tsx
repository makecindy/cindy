import { Children, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { USER_IMAGE_TILE_GAP } from '@cindy/maker-shared/user-image-strip';
import { SHARE_STRIP_CLASS_ATTR } from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';

export const USER_IMAGE_STRIP_BAR_PX = 8;

const FADE_LEFT_CLASS = 'user-image-strip--fade-left';
const FADE_RIGHT_CLASS = 'user-image-strip--fade-right';

export function UserImageStrip({
  tileHeight,
  align,
  children,
}: {
  tileHeight: number;
  align: 'start' | 'end';
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const syncEdges = useCallback(() => {
    const strip = ref.current;
    if (!strip) return;
    const left = strip.scrollLeft > 1;
    const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  const tileCount = Children.count(children);
  useEffect(() => {
    const strip = ref.current;
    if (!strip) return;
    syncEdges();
    strip.addEventListener('scroll', syncEdges, { passive: true });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncEdges) : null;
    observer?.observe(strip);
    for (const tile of Array.from(strip.children)) observer?.observe(tile);
    return () => {
      strip.removeEventListener('scroll', syncEdges);
      observer?.disconnect();
    };
  }, [syncEdges, tileCount]);

  const fadeClasses = [edges.left && FADE_LEFT_CLASS, edges.right && FADE_RIGHT_CLASS].filter(Boolean) as string[];
  return (
    <div
      ref={ref}
      data-user-image-strip=""
      data-tile-height={tileHeight}
      {...(fadeClasses.length > 0 ? { [SHARE_STRIP_CLASS_ATTR]: fadeClasses.join(' ') } : {})}
      className={cn(
        'user-image-strip flex min-w-0 max-w-full shrink-0 flex-nowrap items-start overflow-x-auto overflow-y-hidden',
        align === 'end' ? 'self-end' : 'self-start',
        fadeClasses,
      )}
      style={{
        gap: USER_IMAGE_TILE_GAP,
        height: tileHeight + USER_IMAGE_STRIP_BAR_PX,
        marginBottom: -USER_IMAGE_STRIP_BAR_PX,
      }}
    >
      {children}
    </div>
  );
}
