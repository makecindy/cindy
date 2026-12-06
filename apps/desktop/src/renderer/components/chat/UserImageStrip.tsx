/**
 * UserImageStrip
 * ---------------------------------------------------------------------------
 * 用户消息里的图片附件排成一行等高磁贴(对标 xdanger/cindy#186):行高只看张数
 * (1 张 176 / 2 张 132 / 3 张及以上 104,见 @cindy/maker-shared/user-image-strip),
 * 加载前后不变,图片到达时不会把下方气泡和聊天流顶跳。每张磁贴由
 * `ChatImageView tileHeight` 画出,本组件只负责这一行:
 *
 * - 永不换行。拥挤时每张先收窄至多四分之一,再横向滚动;有溢出的一侧边缘渐隐。
 * - 横向滚动条只在悬停 / 键盘聚焦时显形(`.user-image-strip`,globals.css),方便没有
 *   横向滚轮的鼠标拖动;滚动条的位置始终预留并折进下方间距,所以这一行滚不滚动都一样高。
 * - 不接管纵向滚轮:这一行只能横向滚动,鼠标纵向滚轮经过时照常滚动聊天流。
 * - 分享为图片时渐隐类随 `data-share-strip-class` 剥离,溢出部分由分享管线整行展开。
 */

import { Children, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { USER_IMAGE_TILE_GAP } from '@cindy/maker-shared/user-image-strip';
import { SHARE_STRIP_CLASS_ATTR } from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';

/** Room kept under the tiles for the thin horizontal scrollbar (see globals.css). */
export const USER_IMAGE_STRIP_BAR_PX = 8;

const FADE_LEFT_CLASS = 'user-image-strip--fade-left';
const FADE_RIGHT_CLASS = 'user-image-strip--fade-right';

export function UserImageStrip({
  tileHeight,
  align,
  children,
}: {
  /** The shared tile height of this message (`userImageTileHeight(images.length)`). */
  tileHeight: number;
  /** `end` under a right-aligned user bubble; `start` for hook cards, letters and in-bubble attachments. */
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
    // Tiles settle their width after loading without resizing the strip itself, so watch
    // them too. jsdom has no ResizeObserver (same guard as TabBar).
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
        // The bar's room is always reserved and folded into the gap below, so the row is
        // exactly as tall whether or not it overflows.
        height: tileHeight + USER_IMAGE_STRIP_BAR_PX,
        marginBottom: -USER_IMAGE_STRIP_BAR_PX,
      }}
    >
      {children}
    </div>
  );
}
