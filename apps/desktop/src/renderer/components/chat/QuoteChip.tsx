import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { MessageSquareQuote } from 'lucide-react';
import type { ChatQuote } from '@/lib/chatQuotes';
import { quoteSourceDisplayLabel } from '@/lib/chatQuotes';
import { InlineReferenceChip } from './InlineReferenceChip';

interface QuoteChipProps {
  quote: ChatQuote;
  selected?: boolean;
  className?: string;
}

export function QuoteChip({
  quote,
  selected = false,
  className,
}: QuoteChipProps) {
  const sourceLabel = quoteSourceDisplayLabel(quote);
  const compactText = quote.text.replace(/\s+/g, ' ').trim();

  const tooltip = (
    <span className="flex flex-col gap-1">
      <span className="whitespace-pre-wrap text-12 leading-[1.5] [overflow-wrap:anywhere]">
        “{quote.text}”
      </span>
      {sourceLabel ? (
        <span
          className="inline-flex min-w-0 items-center gap-1 text-11"
          style={{ color: 'var(--text-tertiary)' }}
        >
          <FileTypeIcon name={quote.sourcePath} className="h-3 w-3 shrink-0" aria-hidden />
          <span className="truncate">{sourceLabel}</span>
        </span>
      ) : null}
    </span>
  );

  return (
    <InlineReferenceChip
      label={compactText}
      icon={<MessageSquareQuote aria-hidden />}
      tooltip={tooltip}
      tooltipContentClassName="max-h-64 w-80 max-w-[70vw] overflow-y-auto whitespace-normal"
      ariaLabel={quote.text}
      selected={selected}
      className={className}
      textSelectable={false}
    />
  );
}
