import { useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import { ArrowUpRight, Bot, ChevronDown, Crown, Forward, TriangleAlert, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { MessageSender, MessageSenderDisplay } from '@cindy/maker-shared/message-sender';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { ChatBubble } from './ChatBubble';
import { CHAT_CHEVRON_TRANSITION_CLASS, CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';

/**
 * Fold an agent's message once its rendered body is taller than about five lines of reply text
 * (text-15 × leading 1.6 → 8em). Measured, not guessed from the text length: tables, code blocks
 * and the column width all change how tall the same text draws.
 */
const FOLDED_BODY_CLASS = 'max-h-[8em] overflow-hidden';
/** Functional edge fade over the folded body (DESIGN.md §2 Gradient System: collapsed-body mask). */
const FOLDED_FADE_MASK = 'linear-gradient(to bottom, black calc(100% - 2.5em), transparent 100%)';
/** Touch: grow the hit area to 40px without making the 24px row taller. */
const TOUCH_HIT_AREA_CLASS =
  "relative before:absolute before:inset-x-0 before:-inset-y-2 before:content-[''] [@media(pointer:fine)]:before:hidden";

export function agentSenderName(sender: MessageSender, t: TFunction): string {
  if (sender.kind === 'lead') return t('chat.userMessage.agentSender.lead');
  if (sender.kind === 'worker') return sender.role ?? t('chat.userMessage.agentSender.worker');
  if (sender.kind === 'workers') return t('chat.userMessage.agentSender.workers', { count: sender.count });
  return [sender.buddyName, sender.title].filter(Boolean).join(' · ') || t('chat.userMessage.agentSender.task');
}

export interface AgentMessageOpenAction {
  label: string;
  onOpen: () => void;
  navigatesToTask?: boolean;
}

/**
 * A message another agent sent into this task (Lead / Worker reports in a collaboration). Only
 * what the person wrote sits on the right in a bubble; this sits on the reply side under one
 * sender row, with a thin rail from the sender's icon down the body. A long body shows its first
 * five lines until expanded; a short one shows whole with no expand control.
 */
export function AgentMessage({
  sender,
  display,
  open,
  renderBody,
  actions,
  footer,
}: {
  sender: MessageSender;
  /** Visible text and automatic-report outcome (`messageSenderDisplay`); copy keeps the original. */
  display: MessageSenderDisplay;
  /** Where the sender row's open icon goes; absent when the host gave no sender task. */
  open?: AgentMessageOpenAction;
  renderBody: (text: string) => ReactNode;
  /** The message action bar. */
  actions?: ReactNode;
  /** Host notices under the body (e.g. oversized input skipped). */
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if (expanded || !body || !content) return;
    const measure = () => setOverflowing(content.offsetHeight > body.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    observer.observe(body);
    return () => observer.disconnect();
  }, [expanded]);

  const foldable = expanded || overflowing;
  const cut = !expanded && overflowing;
  const failed = display.autoReport === 'failed';
  const toggle = () => setExpanded((value) => !value);
  // A link or button under the fold must not take keyboard focus unseen.
  const revealOnFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (cut && event.target instanceof Element && event.target.matches(':focus-visible')) setExpanded(true);
  };
  const name = agentSenderName(sender, t);
  const Glyph = sender.kind === 'lead' ? Crown : sender.kind === 'task' ? Forward : Bot;
  const autoLabel = failed
    ? t('chat.userMessage.agentSender.autoFailed')
    : display.autoReport === 'done'
      ? t('chat.userMessage.agentSender.autoDone')
      : null;
  const toggleLabel = t(expanded ? 'chat.userMessage.agentSender.collapse' : 'chat.userMessage.agentSender.expand');
  const head = (
    <>
      <span
        aria-hidden
        data-agent-message-glyph=""
        className={cn(
          'inline-flex h-4 w-4 shrink-0 items-center justify-center',
          failed ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
        )}
      >
        <Glyph size={13} strokeWidth={1.9} />
      </span>
      <span className="min-w-0 truncate font-medium">{name}</span>
    </>
  );

  return (
    <div
      data-agent-message=""
      data-agent-sender={sender.kind}
      className="flex w-full min-w-0 flex-col items-start gap-1"
    >
      <div className="flex min-h-6 max-w-full items-center gap-0.5 text-13 leading-[1.54] text-[var(--text-secondary)]">
        {foldable ? (
          <Tip text={toggleLabel}>
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={`${name}, ${toggleLabel}`}
              data-agent-message-toggle=""
              onClick={toggle}
              className={cn(
                'inline-flex min-w-0 items-center gap-1.5 rounded-lg pr-0.5 text-left hover:text-[var(--text-primary)]',
                CHAT_COLOR_TRANSITION_CLASS,
                CHAT_FOCUS_CLASS,
                TOUCH_HIT_AREA_CLASS,
              )}
            >
              {head}
              <ChevronDown
                size={13}
                strokeWidth={1.9}
                aria-hidden
                className={cn('shrink-0 text-[var(--text-tertiary)]', CHAT_CHEVRON_TRANSITION_CLASS, expanded && 'rotate-180')}
              />
            </button>
          </Tip>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1.5">{head}</span>
        )}
        {autoLabel && (
          <Tip text={autoLabel}>
            <span
              role="img"
              aria-label={autoLabel}
              data-agent-auto-report={display.autoReport}
              className={cn(
                'inline-flex h-5 w-5 shrink-0 items-center justify-center',
                failed ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
              )}
            >
              {failed ? <TriangleAlert size={12} strokeWidth={1.9} /> : <Zap size={12} strokeWidth={1.9} />}
            </span>
          </Tip>
        )}
        {open && (
          <Tip text={open.label}>
            <button
              type="button"
              aria-label={open.label}
              onClick={open.onOpen}
              data-agent-sender-open=""
              data-split-pane-route-action={open.navigatesToTask ? '' : undefined}
              className={cn(
                'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                CHAT_COLOR_TRANSITION_CLASS,
                CHAT_FOCUS_CLASS,
                TOUCH_HIT_AREA_CLASS,
              )}
            >
              <ArrowUpRight size={13} strokeWidth={1.9} />
            </button>
          </Tip>
        )}
      </div>
      <div className="relative w-full min-w-0 pl-[22px]">
        <span
          aria-hidden
          data-agent-message-rail=""
          className={cn(
            'pointer-events-none absolute bottom-0.5 left-[7.5px] top-0 w-px',
            failed ? 'bg-[var(--error-fg)]' : 'bg-[var(--agent-actions-rail)]',
          )}
        />
        <div
          ref={bodyRef}
          data-selection-quote-body=""
          data-agent-message-body={cut ? 'folded' : 'full'}
          onFocus={revealOnFocus}
          className={cn('min-w-0 text-15 leading-[1.6]', !expanded && FOLDED_BODY_CLASS)}
          style={cut ? { WebkitMaskImage: FOLDED_FADE_MASK, maskImage: FOLDED_FADE_MASK } : undefined}
        >
          <ChatBubble bare>
            <div
              ref={contentRef}
              className="chat-content-text min-w-0 [&_.msg-markdown>*:first-child]:mt-0 [&_.msg-markdown>*:last-child]:mb-0"
            >
              {display.text ? renderBody(display.text) : null}
            </div>
          </ChatBubble>
        </div>
        {cut && (
          // The sender row already does this for the keyboard and for screen readers.
          <button
            type="button"
            tabIndex={-1}
            aria-hidden
            onClick={toggle}
            data-agent-message-more=""
            className={cn(
              'mt-0.5 inline-flex h-6 w-6 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
              CHAT_COLOR_TRANSITION_CLASS,
              TOUCH_HIT_AREA_CLASS,
            )}
          >
            <ChevronDown size={14} strokeWidth={1.9} />
          </button>
        )}
        {footer}
      </div>
      {actions}
    </div>
  );
}
