import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { WorkStepState } from '@cindy/maker-shared/work-activity-projection';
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
  WORK_STEP_CHEVRON_CLASS,
} from './activityRowChrome';

type ToolStatus = 'running' | 'done' | 'failed';

export function ToolActivityButton({ status, timelineState, chevronExpanded, children, ...button }: ButtonHTMLAttributes<HTMLButtonElement> & {
  status: ToolStatus;
  timelineState?: WorkStepState;
  chevronExpanded: boolean;
}) {
  const { t } = useTranslation();
  const statusLabel = timelineState === 'empty' ? t('chat.agentActionRow.noContent')
    : t(`chat.agentActionRow.status.${timelineState === 'error' ? 'failed' : status}`);
  return (
    <button type="button" {...button} aria-description={timelineState ? statusLabel : undefined} className={cn(
      'group flex w-full min-w-0 items-center gap-1.5 px-2 py-0.5 text-left',
      timelineState && 'work-step-button',
      ACTIVITY_ROW_RADIUS_CLASS, ACTIVITY_ROW_HOVER_SURFACE_CLASS, ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
      'cursor-pointer select-none outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
    )}>
      {!timelineState && <span role="img" aria-label={statusLabel} className={cn(
        'inline-flex h-[18px] w-4 shrink-0 items-center justify-center',
        status === 'failed' ? 'text-[var(--error-fg)]' : 'text-[var(--msg-tool-card-chevron)]',
      )}>
        {status === 'running' ? <Spinner size={13} /> : status === 'failed' ? <CircleAlert size={13} /> : <Check size={13} />}
      </span>}
      {children}
      <span aria-hidden="true" className={timelineState ? WORK_STEP_CHEVRON_CLASS : ACTIVITY_ROW_CHEVRON_SLOT_CLASS}>
        {chevronExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </span>
    </button>
  );
}

/** The beam crossing the live step's text (`.work-step-text`): a moving window onto a brighter
 *  copy of the same text, so only transforms animate. The copy must carry no refs or ids;
 *  `inert` keeps it out of find-in-page, selection, focus and the accessibility tree. */
export function WorkStepSheen({ children }: { children: ReactNode }) {
  return (
    <span className="work-step-sheen" aria-hidden="true" inert>
      <span className="work-step-sheen-text">{children}</span>
    </span>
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
      'work-step-details',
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
