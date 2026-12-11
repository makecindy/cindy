import { ActivityInk } from '@/features/cc-agent/InkIndicator';
import { formatSessionDuration as formatDuration } from '@/lib/sessionDurationFormat';
import { useTranslation } from 'react-i18next';

import { CHAT_CHEVRON_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';
import {
  ACTIVITY_ROW_RADIUS_CLASS,
  ACTIVITY_ROW_HOVER_SURFACE_CLASS,
  ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
} from './activityRowChrome';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Sparkles, ChevronRight, Lock } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';

import { ThinkingText } from './ThinkingText';

interface ThinkingCardProps {
  renderItemKey?: string;
  content: string;
  isStreaming?: boolean;
  startedAt?: number;
  durationMs?: number;
  isRedacted?: boolean;
  aborted?: boolean;
  blockKey?: string;
}

export { formatDuration };

function BodyRail({ children }: { children: React.ReactNode }) {
  return (
    <div
      className={cn(
        'select-text mt-1 pl-3 py-1.5',
        'border-l-2 border-[var(--agent-actions-rail)]',
      )}
    >
      {children}
    </div>
  );
}

export const ThinkingCard = memo(function ThinkingCard({
  renderItemKey,
  content,
  isStreaming,
  startedAt,
  durationMs,
  isRedacted,
  aborted,
  blockKey,
}: ThinkingCardProps) {
  const { t } = useTranslation();
  const [elapsedMs, setElapsedMs] = useState(0);
  useEffect(() => {
    if (!isStreaming || !startedAt) return;
    setElapsedMs(Date.now() - startedAt);
    const id = setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 500);
    return () => clearInterval(id);
  }, [isStreaming, startedAt]);

  const persistedKey = useMemo(() => {
    if (blockKey) return `thinking:${blockKey}`;
    if (startedAt) return `thinking:${startedAt}`;
    return 'thinking:unknown';
  }, [blockKey, startedAt]);
  const { expanded, setExpanded } = useExpandedBlockMemory(persistedKey);

  const onToggle = useCallback(() => {
    setExpanded((v) => !v);
  }, [setExpanded]);

  if (isRedacted) {
    return (
      <div data-render-item-key={renderItemKey} className="flex w-full justify-start">
        <div className="w-full">
          <div className="flex select-none items-center gap-1.5 px-2 py-0.5">
            <span className="inline-flex h-[1lh] items-center shrink-0">
              <Sparkles
                size={14}
                className="text-[var(--msg-tool-card-chevron)]"
              />
            </span>
            <span className="text-14 italic text-[var(--msg-tool-card-chevron)] translate-y-[1px]">
              Thinking hidden
            </span>
            <div className="flex-1" />
            <Lock
              size={14}
              className="shrink-0 text-[var(--text-secondary)]"
            />
          </div>
        </div>
      </div>
    );
  }

  if (isStreaming) {
    return (
      <div data-render-item-key={renderItemKey} className="flex w-full justify-start">
        <div className="w-full">
          <button
            type="button"
            onClick={onToggle}
            className={cn(
              'flex w-full items-center gap-1.5 px-2 py-0.5',
              'select-none cursor-pointer',
              ACTIVITY_ROW_RADIUS_CLASS,
              ACTIVITY_ROW_HOVER_SURFACE_CLASS,
              ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
              CHAT_FOCUS_CLASS,
              'text-left',
            )}
            aria-expanded={expanded}
          >
            <span className="inline-flex h-[1lh] items-center shrink-0">
              <ActivityInk phase="thinking" still={false}><Sparkles
                size={14}
                className="text-[var(--msg-tool-card-chevron)]"
              /></ActivityInk>
            </span>
            <span className="text-14 text-[var(--msg-tool-card-chevron)] translate-y-[1px]">
              Thinking
            </span>
            <div className="flex items-center gap-0.5 translate-y-[2px]">
              <span className="thinking-dot thinking-dot-1" />
              <span className="thinking-dot thinking-dot-2" />
              <span className="thinking-dot thinking-dot-3" />
            </div>
            <div className="flex-1" />
            <span className="text-12 tabular-nums text-[var(--msg-tool-card-chevron)]">
              {formatDuration(elapsedMs, t)}
            </span>
            <ChevronRight
              size={14}
              className={cn(
                'shrink-0 text-[var(--msg-tool-card-chevron)]',
                CHAT_CHEVRON_TRANSITION_CLASS,
                expanded && 'rotate-90',
              )}
            />
          </button>

          <Collapse open={expanded}>
            <BodyRail>
              {content ? (
                <p className="whitespace-pre-wrap italic text-14 leading-[1.6] text-[var(--thinking-body-text)]">
                  <ThinkingText content={content} />
                </p>
              ) : (
                <p className="italic text-14 leading-[1.6] text-[var(--thinking-body-text)]">
                  (no thinking content captured yet)
                </p>
              )}
            </BodyRail>
          </Collapse>
        </div>
      </div>
    );
  }

  const summary = t(aborted ? 'chat.thinking.aborted' : 'chat.thinking.completed', {
    duration: formatDuration(durationMs ?? 0, t),
  });
  return (
    <div data-render-item-key={renderItemKey} className="flex w-full justify-start">
      <div className="w-full">
        <button
          type="button"
          onClick={onToggle}
          className={cn(
            'flex w-full items-center gap-1.5 px-2 py-0.5',
            'select-none cursor-pointer',
            ACTIVITY_ROW_RADIUS_CLASS,
            ACTIVITY_ROW_HOVER_SURFACE_CLASS,
            ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
            CHAT_FOCUS_CLASS,
            'text-left',
          )}
          aria-expanded={expanded}
        >
          <span className="inline-flex h-[1lh] items-center shrink-0">
            <Sparkles
              size={14}
              className="text-[var(--msg-tool-card-chevron)]"
            />
          </span>
          <span className="text-14 text-[var(--msg-tool-card-chevron)] translate-y-[1px]">
            {summary}
          </span>
          <div className="flex-1" />
          <ChevronRight
            size={14}
            className={cn(
              'shrink-0 text-[var(--msg-tool-card-chevron)]',
              CHAT_CHEVRON_TRANSITION_CLASS,
              expanded && 'rotate-90',
            )}
          />
        </button>

        <Collapse open={expanded}>
          <BodyRail>
            {content ? (
              <p className="whitespace-pre-wrap italic text-14 leading-[1.6] text-[var(--thinking-body-text)]">
                <ThinkingText content={content} />
              </p>
            ) : (
              <p className="italic text-14 leading-[1.6] text-[var(--thinking-body-text)]">
                (no thinking content captured)
              </p>
            )}
          </BodyRail>
        </Collapse>
      </div>
    </div>
  );
});
