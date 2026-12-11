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
  maxWidth?: number;
  onRetry?: () => void;
  onOpen?: () => void;
  message?: string;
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
