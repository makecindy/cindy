import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { KnownLocalFileRef } from '@/lib/localPathResolver';
import { MarkdownRenderer } from './MarkdownRenderer';
import { Badge } from '@/components/ui/badge';

interface PlanReviewBubbleProps {
  message: ChatMessage;
  workingDir: string;
  currentSessionId?: string;
  currentSessionTitle?: string | null;
  localFileRefs?: readonly KnownLocalFileRef[];
}

const APPROVED_COLLAPSED_MAX_HEIGHT = 120;
const INACTIVE_COLLAPSED_MAX_HEIGHT = 56;

const COLLAPSED_FADE_MASK =
  'linear-gradient(to bottom, black calc(100% - 28px), transparent 100%)';

const FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, summary, audio[controls], video[controls], [tabindex], [contenteditable="true"]';

const SAVED_TABINDEX_ATTR = 'data-plan-collapse-tabindex';

const FOCUSABILITY_OBSERVE_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['tabindex', 'href'],
};

function syncClippedFocusability(root: HTMLElement, cutoff: number | null): void {
  const rootTop = root.getBoundingClientRect().top;
  root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR).forEach((el) => {
    const saved = el.getAttribute(SAVED_TABINDEX_ATTR);
    const clipped =
      cutoff != null && el.getBoundingClientRect().bottom - rootTop > cutoff;

    if (clipped) {
      if (saved == null) {
        el.setAttribute(SAVED_TABINDEX_ATTR, el.getAttribute('tabindex') ?? '');
      }
      el.setAttribute('tabindex', '-1');
      return;
    }

    if (saved == null) return;
    if (saved === '') el.removeAttribute('tabindex');
    else el.setAttribute('tabindex', saved);
    el.removeAttribute(SAVED_TABINDEX_ATTR);
  });
}

export function PlanReviewBubble({
  message,
  workingDir,
  currentSessionId,
  currentSessionTitle,
  localFileRefs,
}: PlanReviewBubbleProps) {
  const { t } = useTranslation();
  const status = message.planReviewStatus ?? 'pending';
  const plan = message.planReviewPlan ?? '';
  const feedback = message.planReviewFeedback ?? '';

  const showApprovedBadge = status === 'approved';

  return (
    <div
      className={cn(
        'w-full rounded-xl border p-5',
        'border-[var(--ask-card-border)] bg-[var(--ask-card-bg)]',
        'flex flex-col gap-3',
      )}
    >
      <div className="flex items-center gap-2">
        <span className="text-13 font-medium text-[var(--ask-header-text)]">
          {t('chat.planReviewBubble.title')}
        </span>
        {showApprovedBadge && (
          <Badge tone="plan" size="md">
            {t('chat.planReviewBubble.approved')}
          </Badge>
        )}
        {status === 'revised' && (
          <Badge tone="plan" size="md">
            {t('chat.planReviewBubble.revisionRequested')}
          </Badge>
        )}
        {status === 'expired' && (
          <span className="select-none text-13 italic text-[var(--ask-expired-text)]">
            {t('chat.planReviewBubble.expired')}
          </span>
        )}
        {status === 'cancelled' && (
          <span className="select-none text-13 italic text-[var(--ask-expired-text)]">
            {t('chat.planReviewBubble.cancelled')}
          </span>
        )}
      </div>

      {status === 'pending' && (
        <p className="text-14 text-[var(--ask-option-desc)]">
          {t('chat.planReviewBubble.pendingHint')}
        </p>
      )}

      {status === 'approved' && (
        <PlanMarkdownBody
          workingDir={workingDir}
          currentSessionId={currentSessionId}
          currentSessionTitle={currentSessionTitle}
          localFileRefs={localFileRefs}
          plan={plan}
          collapsedMaxHeight={APPROVED_COLLAPSED_MAX_HEIGHT}
        />
      )}

      {status === 'revised' && (
        <div className="flex flex-col gap-1">
          <span className="text-13 text-[var(--ask-answered-text)]">
            {t('chat.planReviewBubble.feedbackLabel')}
          </span>
          <p
            className={cn(
              'whitespace-pre-wrap break-words text-14 leading-[1.6]',
              'text-[var(--plan-bubble-body-text)]',
            )}
          >
            {feedback || t('chat.planReviewBubble.noFeedback')}
          </p>
        </div>
      )}

      {(status === 'expired' || status === 'cancelled') && plan && (
        <PlanMarkdownBody
          workingDir={workingDir}
          currentSessionId={currentSessionId}
          currentSessionTitle={currentSessionTitle}
          localFileRefs={localFileRefs}
          plan={plan}
          collapsedMaxHeight={INACTIVE_COLLAPSED_MAX_HEIGHT}
        />
      )}
    </div>
  );
}

function PlanMarkdownBody({
  workingDir,
  currentSessionId,
  currentSessionTitle,
  localFileRefs,
  plan,
  collapsedMaxHeight,
}: {
  workingDir: string;
  currentSessionId?: string;
  currentSessionTitle?: string | null;
  localFileRefs?: readonly KnownLocalFileRef[];
  plan: string;
  collapsedMaxHeight: number;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;

    let mutationObserver: MutationObserver | null = null;

    const sync = () => {
      const tooTall = el.offsetHeight > collapsedMaxHeight + 1;
      setOverflowing(tooTall);
      mutationObserver?.disconnect();
      syncClippedFocusability(el, tooTall && !expanded ? collapsedMaxHeight : null);
      mutationObserver?.observe(el, FOCUSABILITY_OBSERVE_OPTIONS);
    };

    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(sync);
    }
    sync();

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    resizeObserver?.observe(el);

    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [collapsedMaxHeight, plan, expanded]);

  const collapsed = !expanded && overflowing;

  return (
    <div className="flex flex-col gap-2">
      <div
        className={cn('min-w-0', collapsed && 'overflow-hidden')}
        onScroll={
          collapsed
            ? (event) => {
                event.currentTarget.scrollTop = 0;
                setExpanded(true);
              }
            : undefined
        }
        style={
          collapsed
            ? ({
                maxHeight: collapsedMaxHeight,
                WebkitMaskImage: COLLAPSED_FADE_MASK,
                maskImage: COLLAPSED_FADE_MASK,
              } as React.CSSProperties)
            : undefined
        }
      >
        <div
          ref={bodyRef}
          className={cn(
            'min-w-0 text-14 leading-[1.6]',
            'text-[var(--plan-bubble-body-text)]',
            '[&_.msg-markdown>*:first-child]:mt-0',
            '[&_.msg-markdown>*:last-child]:mb-0',
          )}
        >
          <MarkdownRenderer
            workingDir={workingDir}
            content={plan}
            currentSessionId={currentSessionId}
            currentSessionTitle={currentSessionTitle}
            localFileRefs={localFileRefs}
          />
        </div>
      </div>
      {overflowing && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            'inline-flex w-fit items-center gap-1 text-12',
            'text-[var(--ask-option-desc)] hover:text-[var(--ask-header-text)]',
            'transition-colors',
          )}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>
            {expanded
              ? t('chat.planReviewBubble.collapse')
              : t('chat.planReviewBubble.showFull')}
          </span>
        </button>
      )}
    </div>
  );
}
