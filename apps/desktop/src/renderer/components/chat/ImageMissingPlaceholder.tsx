/**
 * ImageMissingPlaceholder.tsx (image-local-cache M9 / F4)
 * ---------------------------------------------------------------------------
 * Renders a friendly placeholder when an image referenced by an xdt-image://
 * URL fails to load (file deleted, cache cleared, F6 fallback expired, etc.).
 *
 * Used by:
 *   - UserMessage  → user-uploaded image attachment that 404s.
 *   - MarkdownRenderer → inline images in assistant messages that 404.
 *   - ImageLightbox is the exception — it closes on error rather than swap to
 *     this card, since the lightbox is meant to magnify a known-good image.
 */

import { ImageOff, LoaderCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';

interface ImageMissingPlaceholderProps {
  status?: 'loading' | 'missing' | 'unavailable';
  filename: string;
  className?: string;
  /** Pixel cap to roughly match the original image bounds. */
  maxWidth?: number;
  /** Remount a readable image after a transient display failure; never regenerate it. */
  onRetry?: () => void;
  onOpen?: () => void;
  /**
   * 已本地化的原因说明(例如「图片在远程设备上」)。给定时顶替默认标题,让用户知道
   * 为什么看不到图,而不是只看到一个「图片暂时无法显示」。
   */
  message?: string;
  /**
   * Fill a fixed-size tile (the user image strip) instead of keeping the 140px card: smaller
   * icon and padding so the retry button fits a 104px row; the filename moves to the title.
   */
  compact?: boolean;
}

export function ImageMissingPlaceholder({
  status = 'unavailable',
  filename,
  className,
  maxWidth = 280,
  onRetry,
  onOpen,
  message,
  compact = false,
}: ImageMissingPlaceholderProps) {
  const { t } = useTranslation();
  return (
    <span
      className={cn(
        'flex flex-col items-center justify-center',
        compact ? 'h-full w-full gap-1 overflow-hidden p-2 text-center' : 'gap-2 p-4',
        'rounded-xl border border-dashed',
        // These tokens are HSL channels: `var(--border)` alone is invalid CSS and drew a black border.
        'border-border bg-muted',
        'text-muted-foreground',
        className,
      )}
      style={compact ? undefined : { maxWidth, minHeight: 140 }}
      title={compact ? filename : undefined}
    >
      {status === 'loading' ? (
        <span
          className="inline-flex animate-spin motion-reduce:animate-none text-[var(--text-tertiary)]"
          aria-hidden="true"
        >
          <LoaderCircle className={compact ? 'h-5 w-5' : 'h-8 w-8'} />
        </span>
      ) : (
        <ImageOff className={cn(compact ? 'h-5 w-5' : 'h-8 w-8', 'shrink-0 text-[var(--text-tertiary)]')} aria-hidden="true" />
      )}
      <span className={cn('text-xs font-medium', compact && 'line-clamp-2')}>
        {message ??
          t(
            status === 'missing'
              ? 'chat.imageMissing.title'
              : status === 'loading'
                ? 'chat.imageMissing.loading'
                : 'chat.imageMissing.unavailable',
          )}
      </span>
      {/* v5: 原生 title 替换为 Radix Tooltip(mono) — 文件名走 mono 风格。
          紧凑磁贴放不下这一行:文件名改由外框 title 与读屏文字提供。 */}
      {compact ? (
        <span className="sr-only">{filename}</span>
      ) : (
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <span className="max-w-full truncate text-11 text-[var(--text-tertiary)]">{filename}</span>
          </Tooltip.Trigger>
          <Tooltip.Content variant="mono">{filename}</Tooltip.Content>
        </Tooltip.Root>
      )}
      {status === 'unavailable' && ([
        { label: t('commonUi.retry'), activate: onRetry },
        { label: t('chat.media.openWithApp'), activate: onOpen },
      ].map(({ label, activate }) => activate && (
        <Button
          {...{ [SHARE_EXCLUDE_ATTR]: '' }}
          key={label}
          type="button"
          variant="secondary"
          size="sm"
          aria-label={`${label}: ${filename}`}
          onKeyDown={(event) => {
            // Linked images also activate their outer target on Enter/Space.
            // Keep the button's native keyboard click without activating that link.
            if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
          }}
          onAuxClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            activate();
          }}
        >
          {label}
        </Button>
      )))}
    </span>
  );
}
