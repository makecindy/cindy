import { ThemeProgressArt } from '@/components/ui/ThemeProgressArt';
import { memo, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Circle,
  ListTodo,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MessageRenderTodoItem } from '@cindy/maker-shared/message-render';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export type TodoItem = MessageRenderTodoItem;

type FlyoutOpenMode = 'closed' | 'hover' | 'pinned';

function ProgressRing({
  progress,
  size,
  strokeWidth = 1.75,
  className,
}: {
  progress: number;
  size: number;
  strokeWidth?: number;
  className?: string;
}) {
  const clampedProgress = Math.min(1, Math.max(0, progress));
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clampedProgress);

  return (
    <svg
      data-plan-progress-ring="true"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={cn('shrink-0', className)}
      aria-hidden="true"
      focusable="false"
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="var(--msg-tool-card-chevron)"
        strokeWidth={strokeWidth}
        opacity={0.45}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="var(--msg-tool-card-text)"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        className="transition-[stroke-dashoffset] duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))] motion-reduce:transition-none"
      />
      <ThemeProgressArt role="plan" value={clampedProgress} color="var(--msg-tool-card-text)" />
    </svg>
  );
}

function PlanInProgressIcon({
  animated,
  variant,
}: {
  animated: boolean;
  variant: 'flyout' | 'inline';
}) {
  return (
    <span
      className="relative inline-flex size-[18px] shrink-0 items-center justify-center text-[var(--msg-tool-card-text)]"
      data-theme-icon="plan-active"
      data-plan-step-active={variant === 'flyout' ? 'true' : undefined}
      data-inline-plan-step-active={variant === 'inline' ? 'true' : undefined}
      data-plan-step-light={animated ? 'breathing' : 'steady'}
    >
      <Circle
        size={18}
        strokeWidth={1.5}
        aria-hidden="true"
        focusable="false"
        data-plan-step-ring="true"
        className="shrink-0"
      />
      <span
        aria-hidden="true"
        data-plan-step-light-dot="true"
        className={cn(
          'pointer-events-none absolute inset-0 inline-flex items-center justify-center',
          animated && 'plan-step-light-breathing',
        )}
      >
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          aria-hidden="true"
          focusable="false"
          className="shrink-0"
        >
          <circle cx="12" cy="12" r="4" fill="currentColor" />
        </svg>
      </span>
    </span>
  );
}

export const InlinePlanCard = memo(function InlinePlanCard({
  todos,
  animated = false,
}: {
  todos: TodoItem[];
  animated?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);

  if (!todos || todos.length === 0) return null;

  const completed = todos.filter((todo) => todo.status === 'completed').length;
  const total = todos.length;
  const progress = total > 0 ? (completed / total) * 100 : 0;
  const activeItem = todos.find((todo) => todo.status === 'in_progress');
  const summary = activeItem?.content ?? todos[todos.length - 1]?.content ?? '';

  return (
    <div className="flex w-full justify-start" data-inline-plan-card="true">
      <div
        data-theme-plan-live={animated || undefined}
        data-theme-decor="planCard"
        className={cn(
          'max-w-full overflow-hidden rounded-xl border border-[var(--msg-tool-card-border)]',
          'bg-[var(--msg-tool-card-bg)]',
        )}
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className={cn(
            'flex w-full cursor-pointer select-none items-center gap-2 px-3.5 py-2.5',
            'transition-opacity hover:opacity-80',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset',
            'focus-visible:ring-[var(--focus-ring)]',
          )}
        >
          {expanded ? (
            <span
              data-theme-icon="plan-chevron-down"
              className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-chevron)]"
            >
              <ChevronDown size={14} className="shrink-0 text-current" />
            </span>
          ) : (
            <span
              data-theme-icon="plan-chevron-right"
              className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-chevron)]"
            >
              <ChevronRight size={14} className="shrink-0 text-current" />
            </span>
          )}
          <span
            data-theme-icon="plan-list-todo"
            className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-text)]"
          >
            <ListTodo size={16} className="shrink-0 text-current" />
          </span>
          <span className="shrink-0 text-13 font-medium leading-none tabular-nums text-[var(--msg-tool-card-text)]">
            {completed}/{total}
          </span>
          <span className="shrink-0 text-13 leading-none text-[var(--msg-tool-card-chevron)]">
            ·
          </span>
          <span className="mt-px truncate text-13 leading-none text-[var(--msg-tool-card-text)]">
            {summary}
          </span>
        </button>

        {!expanded && (
          <div
            data-inline-plan-progress-track="true"
            className="h-[2px] w-full bg-[var(--todo-bar-track)]"
          >
            <div
              data-inline-plan-progress-fill="true"
              className="h-full bg-[var(--msg-tool-card-text)] transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none"
              style={{ width: `${progress}%` }}
            />
          </div>
        )}

        {expanded && (
          <div
            data-inline-plan-divider="true"
            className="border-t border-[var(--msg-tool-card-border)] px-3.5 pb-3 pt-2.5"
          >
            <div className="flex flex-col gap-0.5">
              {todos.map((todo, index) => (
                <div
                  data-theme-plan-state={todo.status}
                  key={`${todo.content}:${index}`}
                  className="flex min-h-[30px] items-center gap-2.5"
                >
                  {todo.status === 'completed' && (
                    <span
                      data-theme-icon="plan-check"
                      className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-chevron)]"
                    >
                      <CircleCheck
                        size={18}
                        strokeWidth={1.5}
                        className="shrink-0 text-current"
                      />
                    </span>
                  )}
                  {todo.status === 'in_progress' && (
                    <PlanInProgressIcon animated={animated} variant="inline" />
                  )}
                  {todo.status === 'pending' && (
                    <span
                      data-theme-icon="plan-pending"
                      className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-text)]"
                    >
                      <Circle
                        size={18}
                        strokeWidth={1.5}
                        className="shrink-0 text-current"
                      />
                    </span>
                  )}
                  <span
                    className={cn(
                      'min-w-0 break-words text-13 leading-[1.45]',
                      todo.status === 'completed' &&
                        'font-normal text-[var(--msg-tool-card-chevron)]',
                      todo.status === 'in_progress' &&
                        'font-medium text-[var(--msg-tool-card-text)]',
                      todo.status === 'pending' && 'font-normal text-[var(--msg-tool-card-text)]',
                    )}
                  >
                    {todo.content}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

export const TodoListCard = memo(function TodoListCard({
  todos,
  animated = false,
  maxWidth,
  onDismiss,
}: {
  todos: TodoItem[];
  animated?: boolean;
  maxWidth?: CSSProperties['maxWidth'];
  onDismiss?: () => void;
}) {
  const { t } = useTranslation();
  const flyoutId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const [openMode, setOpenMode] = useState<FlyoutOpenMode>('closed');
  const [renderFlyout, setRenderFlyout] = useState(false);
  const revealed = openMode !== 'closed';

  useEffect(() => {
    if (openMode !== 'pinned') return;

    const handlePointerDownOutside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      setOpenMode('closed');
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMode('closed');
    };

    document.addEventListener('pointerdown', handlePointerDownOutside, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDownOutside, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMode]);

  useEffect(() => {
    if (revealed) setRenderFlyout(true);
  }, [revealed]);

  if (!todos || todos.length === 0) return null;

  const completed = todos.filter((todo) => todo.status === 'completed').length;
  const total = todos.length;
  const allDone = completed >= total;
  const activeIndex = todos.findIndex((todo) => todo.status === 'in_progress');
  const pendingIndex = todos.findIndex((todo) => todo.status === 'pending');
  const currentIndex =
    activeIndex >= 0
      ? activeIndex
      : pendingIndex >= 0
        ? pendingIndex
        : Math.min(completed, total - 1);
  const currentStep = allDone ? total : currentIndex + 1;
  const stepProgress = total > 0 ? currentStep / total : 0;
  const flyoutMaxWidth =
    typeof maxWidth === 'number' && Number.isFinite(maxWidth) && maxWidth > 0
      ? `${Math.floor(maxWidth)}px`
      : typeof maxWidth === 'string' && maxWidth.length > 0
        ? maxWidth
        : null;

  return (
    <div className="pointer-events-none flex w-auto shrink-0 justify-center">
      <div
        ref={cardRef}
        className="pointer-events-auto inline-flex items-center justify-center"
        onMouseEnter={() => {
          setOpenMode((current) => (current === 'closed' ? 'hover' : current));
        }}
        onMouseLeave={() => {
          setOpenMode((current) => (current === 'hover' ? 'closed' : current));
        }}
      >
        <div
          data-plan-pill-anchor="true"
          className="pointer-events-auto relative inline-flex items-center justify-center"
        >
          <button
            type="button"
            data-plan-pill-trigger="true"
            onClick={() => {
              setOpenMode((current) => (current === 'pinned' ? 'closed' : 'pinned'));
            }}
            aria-controls={flyoutId}
            aria-expanded={revealed}
            className={cn(
              'flex items-center gap-2 rounded-full',
              'border border-[var(--msg-tool-card-border)]',
              'bg-[var(--msg-tool-card-bg)]',
              'px-3.5 py-1.5',
              'cursor-pointer select-none',
              'hover:opacity-80 transition-opacity',
            )}
          >
            {allDone ? (
              <span
                data-theme-icon="plan-check"
                className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-text)]"
              >
                <CircleCheck
                  size={14}
                  strokeWidth={2}
                  className="shrink-0 text-current"
                />
              </span>
            ) : (
              <ProgressRing progress={stepProgress} size={16} strokeWidth={2} />
            )}
            <span className="text-13 leading-none tabular-nums text-[var(--msg-tool-card-text)]">
              {t('chat.planPill.step', { current: currentStep, total })}
            </span>
          </button>

          {renderFlyout && (
            <div
              className="absolute bottom-full left-1/2 h-3 min-w-full -translate-x-1/2"
              aria-hidden="true"
            />
          )}
        </div>

        {renderFlyout && (
          <div
            id={flyoutId}
            data-plan-flyout-positioner="composer"
            data-wallpaper-opaque="true"
            className={cn(
              'absolute bottom-full left-1/2 z-raised mb-2 -translate-x-1/2',
              'w-max',
              flyoutMaxWidth === null && 'min-w-[220px] max-w-[min(420px,calc(100vw-32px))]',
            )}
            style={
              flyoutMaxWidth === null
                ? undefined
                : {
                    minWidth: `min(220px, ${flyoutMaxWidth})`,
                    maxWidth: `min(420px, ${flyoutMaxWidth}, calc(100vw - 32px))`,
                  }
            }
          >
            <div
              data-theme-plan-live={animated || undefined}
              data-theme-decor="planCard"
              aria-hidden={!revealed}
              className={cn(
                'relative w-full origin-bottom overflow-hidden rounded-xl',
                'border border-[var(--msg-tool-card-border)]',
                'bg-[var(--msg-tool-card-bg)]',
                revealed ? 'animate-float-in' : 'animate-float-out',
              )}
              onAnimationEnd={() => {
                if (!revealed) setRenderFlyout(false);
              }}
            >
              {onDismiss && revealed && (
                <Tip text={t('chat.planPill.dismiss')}>
                  <button
                    type="button"
                    onClick={onDismiss}
                    aria-label={t('chat.planPill.dismiss')}
                    className={cn(
                      'absolute right-2 top-2 z-raised flex h-7 w-7 items-center justify-center rounded-full',
                      'text-[var(--msg-tool-card-chevron)] transition-colors',
                      'hover:bg-[var(--model-item-hover)] hover:text-[var(--msg-tool-card-text)]',
                      'active:scale-[0.98]',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    )}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </Tip>
              )}
              <div
                className={cn(
                  'flex max-h-[280px] flex-col gap-0.5 overflow-y-auto py-2.5 pl-3.5',
                  onDismiss ? 'pr-10' : 'pr-3.5',
                )}
              >
                {todos.map((todo, i) => (
                  <div key={i} data-theme-plan-state={todo.status} className="flex h-[30px] items-center gap-2.5">
                    {todo.status === 'completed' && (
                      <span
                        data-theme-icon="plan-check"
                        className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-chevron)]"
                      >
                        <CircleCheck
                          size={18}
                          strokeWidth={1.5}
                          className="shrink-0 text-current"
                        />
                      </span>
                    )}
                    {todo.status === 'in_progress' && (
                      <PlanInProgressIcon animated={animated} variant="flyout" />
                    )}
                    {todo.status === 'pending' && (
                      <span
                        data-theme-icon="plan-pending"
                        className="inline-flex shrink-0 items-center justify-center text-[var(--msg-tool-card-text)]"
                      >
                        <Circle
                          size={18}
                          strokeWidth={1.5}
                          className="shrink-0 text-current"
                        />
                      </span>
                    )}

                    <span
                      className={cn(
                        'mt-px truncate text-13',
                        todo.status === 'completed' &&
                          'font-normal text-[var(--msg-tool-card-chevron)]',
                        todo.status === 'in_progress' &&
                          'font-semibold text-[var(--msg-tool-card-text)]',
                        todo.status === 'pending' && 'font-normal text-[var(--msg-tool-card-text)]',
                      )}
                    >
                      {todo.content}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
