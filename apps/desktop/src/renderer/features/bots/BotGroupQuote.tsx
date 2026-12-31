import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { FileText, Paperclip, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { Tip } from '@/components/ui/tooltip';
import { ChatReplyIcon } from '@/components/chat/ChatReplyIcon';
import { InlineReferenceChip } from '@/components/chat/InlineReferenceChip';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import { countPasteLines, isLongPasteText } from '@/components/new-chat/longPasteText';
import { cn } from '@/lib/utils';
import type { BotGroupQuoteDisplay, BotGroupSelectionQuote } from '../../../shared/botGroupChat';

const QUOTE_SINGLE_CLICK_DELAY_MS = 500;

export function botGroupQuoteSummary(display: BotGroupQuoteDisplay, t: TFunction): string {
  if (display.state === 'deleted') return t('bots.groupChat.quote.deleted');
  if (display.excerpt) return display.excerpt;
  if (!display.attachmentName) return '';
  return display.attachmentCount > 1
    ? t('bots.groupChat.quote.attachments', { name: display.attachmentName, total: display.attachmentCount })
    : display.attachmentName;
}

function QuoteLines({ display, compact, mutedSingleLine = false }: { display: BotGroupQuoteDisplay; compact: boolean; mutedSingleLine?: boolean }) {
  const { t } = useTranslation();
  const summary = botGroupQuoteSummary(display, t);
  const attachmentsOnly = display.state !== 'deleted' && !display.excerpt && !!display.attachmentName;
  if (mutedSingleLine) {
    return (
      <span className="block min-w-0 flex-1 truncate text-12 leading-[1.5] text-[var(--text-tertiary)]">
        <span>{display.authorName}</span>
        {summary ? (
          <>
            <span aria-hidden>{': '}</span>
            {attachmentsOnly ? <Paperclip size={12} aria-hidden className="mr-1 inline-block align-[-2px]" /> : null}
            <span>{summary}</span>
          </>
        ) : null}
      </span>
    );
  }
  return (
    <span className={cn('flex min-w-0 flex-1', compact ? 'items-baseline gap-1.5' : 'flex-col')}>
      <span className="min-w-0 shrink-0 truncate text-12 font-medium leading-[1.5] text-[var(--text-secondary)]">
        {compact ? t('bots.groupChat.quote.replyingTo', { name: display.authorName }) : display.authorName}
      </span>
      <span
        className={cn(
          'flex min-w-0 items-center gap-1 text-12 leading-[1.5]',
          display.state === 'deleted' ? 'text-[var(--text-tertiary)]' : 'text-[var(--msg-blockquote-text)]',
        )}
      >
        {attachmentsOnly ? <Paperclip size={12} aria-hidden className="shrink-0" /> : null}
        <span className="min-w-0 truncate">
          {summary}
        </span>
      </span>
    </span>
  );
}

function copyQuoteSelection(event: ClipboardEvent<HTMLElement>) {
  const quote = event.currentTarget;
  const selection = quote.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed ||
      !quote.contains(selection.anchorNode) || !quote.contains(selection.focusNode)) return;
  event.clipboardData.setData('text/plain', selection.toString());
  event.preventDefault();
}

export function BotGroupQuoteBlock({
  display,
  onLocate,
  align = 'left',
}: {
  display: BotGroupQuoteDisplay;
  onLocate?: () => void;
  align?: 'left' | 'right';
}) {
  const { t } = useTranslation();
  const pendingJump = useRef<number | undefined>(undefined);
  const cancelJump = () => window.clearTimeout(pendingJump.current);
  useEffect(() => () => window.clearTimeout(pendingJump.current), []);

  const body = (
    <>
      <span aria-hidden className="my-[2px] w-0.5 shrink-0 self-stretch rounded-full bg-[var(--msg-blockquote-border)]" />
      <QuoteLines display={display} compact={false} mutedSingleLine />
    </>
  );
  const frame = cn(
    'flex w-fit min-w-0 max-w-full select-text items-center gap-2 rounded-lg text-left',
    align === 'right' && 'self-end',
  );
  if (!onLocate || display.state === 'deleted') {
    return <div data-testid="bot-group-quote" data-quote-state={display.state} onCopy={copyQuoteSelection} className={frame}>{body}</div>;
  }
  return (
    <button
      type="button"
      data-testid="bot-group-quote"
      data-quote-state={display.state}
      aria-label={t('bots.groupChat.quote.jumpLabel', { name: display.authorName, summary: botGroupQuoteSummary(display, t) })}
      onCopy={copyQuoteSelection}
      onMouseDown={cancelJump}
      onBlur={cancelJump}
      onClick={event => {
        cancelJump();
        if (event.detail === 0) {
          onLocate();
          return;
        }
        const button = event.currentTarget;
        const selection = button.ownerDocument.getSelection();
        if (event.detail > 1 || (selection && !selection.isCollapsed && selection.containsNode(button, true))) return;
        pendingJump.current = window.setTimeout(() => {
          if (button.isConnected) onLocate();
        }, QUOTE_SINGLE_CLICK_DELAY_MS);
      }}
      className={cn(
        frame,
        '-my-1 min-h-6 py-1 outline-none transition-opacity hover:opacity-75 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
      )}
    >
      {body}
    </button>
  );
}

export function BotGroupQuotePreview({ display, onRemove }: { display: BotGroupQuoteDisplay; onRemove: () => void }) {
  const { t } = useTranslation();
  const removeLabel = t('bots.groupChat.quote.remove');
  return (
    <div data-testid="bot-group-quote-preview" data-quote-state={display.state} className="flex min-w-0 select-none items-center gap-2">
      <ChatReplyIcon size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      <span aria-hidden className="h-4 w-0.5 shrink-0 bg-[var(--msg-blockquote-border)]" />
      <QuoteLines display={display} compact />
      <Tip text={removeLabel}>
        <button
          type="button"
          aria-label={removeLabel}
          onClick={onRemove}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <X size={12} />
        </button>
      </Tip>
    </div>
  );
}

export function BotGroupSelectionQuoteChips({ quotes, disabled, onRemove }: {
  quotes: readonly BotGroupSelectionQuote[];
  disabled: boolean;
  onRemove: (quote: BotGroupSelectionQuote) => void;
}) {
  const { t } = useTranslation();
  const removeLabel = t('chat.quote.remove');
  return (
    <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
      {quotes.map((quote, index) => (
        <span
          key={index}
          data-testid="bot-group-selection-quote-chip"
          className="inline-flex h-6 min-w-0 max-w-full select-none items-center gap-1 rounded-full bg-[var(--surface-chip)] pl-2 pr-0.5 text-12 text-[var(--text-primary)]"
        >
          <ChatReplyIcon size={12} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
          <span className="min-w-0 max-w-80 truncate">
            <span className="font-medium">{quote.authorName}</span>
            {`: ${quote.text.slice(0, 200).replace(/\s+/g, ' ')}`}
          </span>
          <Tip text={removeLabel}>
            <button
              type="button"
              aria-label={removeLabel}
              disabled={disabled}
              onClick={() => onRemove(quote)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none transition-colors hover:bg-[var(--button-primary-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <X size={12} />
            </button>
          </Tip>
        </span>
      ))}
    </div>
  );
}

export function BotGroupSelectionQuoteBlock({ quote, sharing = false }: { quote: BotGroupSelectionQuote; sharing?: boolean }) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState(false);
  return (
    <blockquote
      data-testid="bot-group-selection-quote"
      className="mb-2 whitespace-pre-wrap break-words border-l-2 border-[var(--msg-blockquote-border)] pl-3 text-[var(--msg-blockquote-text)] last:mb-0"
    >
      <span className="font-medium">{quote.authorName}</span>{': '}
      {!sharing && isLongPasteText(quote.text)
        ? <InlineReferenceChip icon={<FileText aria-hidden />}
            label={t('newChat.pastedText.chipLabel', { lines: countPasteLines(quote.text) })} onClick={() => setPreview(true)} />
        : quote.text}
      {preview && <ToolPayloadLightbox payload={{ kind: 'text', title: t('newChat.pastedText.previewTitle'), text: quote.text }}
        onClose={() => setPreview(false)} />}
    </blockquote>
  );
}
