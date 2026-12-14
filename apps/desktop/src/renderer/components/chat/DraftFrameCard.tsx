import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { DraftFrameAlign } from '@cindy/maker-shared/rich-answer';

import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  CHAT_CHEVRON_TRANSITION_CLASS,
  CHAT_COLOR_TRANSITION_CLASS,
  CHAT_FOCUS_CLASS,
} from './chatChrome';

export interface DraftFrameCardProps {
  title?: string;
  width?: string;
  align?: DraftFrameAlign;
  rawBody: string;
  children: ReactNode;
}

export function DraftFrameCard({
  title,
  width,
  align,
  rawBody,
  children,
}: DraftFrameCardProps) {
  const { t } = useTranslation();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    if (!rawBody) return;
    try {
      await navigator.clipboard.writeText(rawBody);
      setCopied(true);
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  const headerTitle = title || t('chat.draftFrame.defaultTitle');
  const copyLabel = copied ? t('chat.draftFrame.copied') : t('chat.draftFrame.copy');
  const contentStyle: (CSSProperties & { '--rich-textAlign'?: DraftFrameAlign }) | undefined =
    width || align
      ? {
          ...(width ? { maxWidth: width } : {}),
          ...(align ? { textAlign: align, '--rich-textAlign': align } : {}),
        }
      : undefined;

  return (
    <section
      data-draft-frame=""
      aria-label={headerTitle}
      className="my-3 overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
    >
      <div
        data-chat-copy-exclude
        className={cn(
          'flex items-center justify-between gap-2 px-3.5 py-2',
          expanded && 'border-b border-[var(--border-default)]',
        )}
      >
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          aria-controls={bodyId}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-2 rounded-lg py-0.5 text-left text-13 font-medium text-[var(--text-primary)] cursor-pointer',
            CHAT_COLOR_TRANSITION_CLASS,
            CHAT_FOCUS_CLASS,
            'hover:text-[var(--text-primary-emphasis)]',
          )}
        >
          <ChevronDown
            className={cn(
              'h-4 w-4 shrink-0 text-[var(--text-secondary)]',
              CHAT_CHEVRON_TRANSITION_CLASS,
              !expanded && '-rotate-90',
            )}
            aria-hidden="true"
          />
          <span className="truncate">{headerTitle}</span>
        </button>
        <Tip text={copyLabel}>
          <button
            type="button"
            onClick={handleCopy}
            disabled={!rawBody}
            aria-label={copyLabel}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-12 font-medium text-[var(--text-secondary)] cursor-pointer disabled:cursor-default disabled:opacity-50',
              CHAT_COLOR_TRANSITION_CLASS,
              CHAT_FOCUS_CLASS,
              'enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)]',
            )}
          >
            {copied ? (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{copyLabel}</span>
          </button>
        </Tip>
      </div>
      {expanded && (
        <div id={bodyId} data-draft-frame-body="" className="px-5 py-4">
          <div
            data-draft-frame-content=""
            className={cn('min-w-0', width && 'mx-auto w-full')}
            style={contentStyle}
          >
            {children}
          </div>
        </div>
      )}
    </section>
  );
}
