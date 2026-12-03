import type { ButtonHTMLAttributes } from 'react';
import { Check, ChevronDown, ChevronRight, CircleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { CHAT_COMPACT_CODE_CLASS } from './chatChrome';
import {
  ACTIVITY_ROW_CHEVRON_SLOT_CLASS,
  ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
  ACTIVITY_ROW_HOVER_SURFACE_CLASS,
  ACTIVITY_ROW_RADIUS_CLASS,
} from './activityRowChrome';

type ToolStatus = 'running' | 'done' | 'failed';

export function ToolActivityButton({ status, chevronExpanded, children, ...button }: ButtonHTMLAttributes<HTMLButtonElement> & {
  status: ToolStatus;
  chevronExpanded: boolean;
}) {
  const { t } = useTranslation();
  const statusLabel = t(`chat.agentActionRow.status.${status}`);
  return (
    <button type="button" {...button} className={cn(
      'group flex w-full items-center gap-1.5 px-2 py-0.5 text-left',
      ACTIVITY_ROW_RADIUS_CLASS, ACTIVITY_ROW_HOVER_SURFACE_CLASS, ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
      'cursor-pointer select-none outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
    )}>
      <span role="img" aria-label={statusLabel} className={cn(
        'inline-flex h-[18px] w-4 shrink-0 items-center justify-center',
        status === 'failed' ? 'text-[var(--error-fg)]' : 'text-[var(--msg-tool-card-chevron)]',
      )}>
        {status === 'running' ? <Spinner size={13} /> : status === 'failed' ? <CircleAlert size={13} /> : <Check size={13} />}
      </span>
      {children}
      <span aria-hidden="true" className={ACTIVITY_ROW_CHEVRON_SLOT_CLASS}>
        {chevronExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </span>
    </button>
  );
}

/** Stored tool arguments may be truncated or refer to another computer. This view only displays text. */
export function ToolActivityDetails({ input, output, empty }: {
  input?: string | null;
  output?: string | null;
  empty: string;
}) {
  return (
    <div className={cn(
      'mx-2 my-1 rounded-lg border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] px-[10px] py-2',
      CHAT_COMPACT_CODE_CLASS, 'leading-[calc(var(--app-code-font-size)_+_4px)] text-foreground select-text cursor-text',
    )}>
      {input && <pre className="m-0 whitespace-pre-wrap break-words">{input}</pre>}
      {input && output && <div className="my-2 h-px bg-[var(--msg-tool-card-chevron)]/20" />}
      {output && <pre className="m-0 whitespace-pre-wrap break-words text-[var(--msg-tool-card-chevron)]">{output}</pre>}
      {!input && !output && <span className="text-[var(--msg-tool-card-chevron)]">{empty}</span>}
    </div>
  );
}
