import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Maximize2, Minimize2, Minus, Pencil, Plus, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import type { PendingPlanReview, PlanViewerState } from '@/lib/makerChatStore';

interface PlanViewerCardProps {
  pending: PendingPlanReview;
  viewerState: PlanViewerState;
  workingDir: string;
  lastExpandedState: 'expanded' | 'half' | 'edit';
  onStateChange: (next: PlanViewerState) => void;
  onCancel?: () => void;
  onPlanContentChange?: (
    requestId: string,
    planFilePath: string,
    content: string,
    onWriteError?: (message: string) => void,
  ) => void;
}

interface OutlineEntry {
  id: string;
  label: string;
  level: number;
}

export function PlanViewerCard({
  pending,
  viewerState,
  workingDir,
  onCancel,
  lastExpandedState,
  onStateChange,
  onPlanContentChange,
}: PlanViewerCardProps) {
  const { t } = useTranslation();
  const [saveError, setSaveError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  useEffect(() => {
    if (viewerState !== 'edit') setSaveError(null);
  }, [viewerState]);
  useEffect(() => {
    if (viewerState === 'edit') return;
    const handle = window.requestAnimationFrame(() => {
      const root = contentRef.current;
      if (!root) return;
      const headings = root.querySelectorAll<HTMLElement>('h1, h2, h3');
      const next: OutlineEntry[] = [];
      headings.forEach((el) => {
        const id = el.id;
        const label = (el.textContent ?? '').trim();
        if (!id || !label) return;
        const level = Number(el.tagName.slice(1)) || 2;
        next.push({ id, label, level });
      });
      setOutline((prev) => {
        if (
          prev.length === next.length &&
          prev.every((p, i) => p.id === next[i].id && p.label === next[i].label)
        ) {
          return prev;
        }
        return next;
      });
    });
    return () => window.cancelAnimationFrame(handle);
  }, [pending.plan, viewerState]);
  const [activeAnchor, setActiveAnchor] = useState<string | null>(null);

  if (viewerState === 'minimized') {
    return (
      <div data-theme-decor="planCard"
        className={cn(
          'w-full max-w-[914px] rounded-xl border',
          'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
          'flex h-[44px] items-center justify-between pl-5 pr-2.5',
        )}
      >
        <span className="text-14 font-medium text-[var(--plan-min-title)]">
          {t('newChat.planReview.title')}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onStateChange(lastExpandedState)}
            aria-label={t('newChat.planReview.restoreAria')}
            className={cn(
              'flex h-[28px] w-[28px] items-center justify-center rounded-lg',
              'transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
            )}
          >
            <Plus size={16} className="text-[var(--plan-min-icon)]" />
          </button>
          {onCancel && (
            <ToolbarButton
              icon={X}
              label={`${t('newChat.planReview.cancel')} (Esc)`}
              onClick={onCancel}
            />
          )}
        </div>
      </div>
    );
  }

  const isEdit = viewerState === 'edit';
  const hint = isEdit
    ? t('newChat.planReview.hintEditMode')
    : t('newChat.planReview.hintSelect');

  const cardHeightClass = viewerState === 'half'
    ? 'h-[280px]'
    : 'h-[calc(100vh-260px)] min-h-[320px]';

  const handleScrollToAnchor = (id: string) => {
    const root = contentRef.current;
    const target = root?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setActiveAnchor(id);
  };

  return (
    <div data-theme-decor="planCard"
      className={cn(
        'flex w-full max-w-[914px] flex-col overflow-hidden rounded-xl border',
        'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
        cardHeightClass,
      )}
    >
      <div
        className={cn(
          'flex h-[44px] shrink-0 items-center justify-between border-b pl-5 pr-2.5',
          'border-[var(--plan-header-divider)]',
        )}
      >
        <div className="flex items-center gap-3">
          <span className="text-14 font-medium text-[var(--plan-header-title)]">
            {t('newChat.planReview.title')}
          </span>
          <span className="text-12 font-normal text-[var(--plan-header-hint)]">
            {hint}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <ToolbarButton
            icon={Pencil}
            label={isEdit ? t('newChat.planReview.toolbar.exitEdit') : t('newChat.planReview.toolbar.edit')}
            active={isEdit}
            onClick={() => onStateChange(isEdit ? 'expanded' : 'edit')}
          />
          <ToolbarButton
            icon={Minus}
            label={t('newChat.planReview.toolbar.minimize')}
            onClick={() => onStateChange('minimized')}
          />
          <ToolbarButton
            icon={viewerState === 'half' ? Maximize2 : Minimize2}
            label={
              viewerState === 'half'
                ? t('newChat.planReview.toolbar.expand')
                : t('newChat.planReview.toolbar.collapseHalf')
            }
            onClick={() =>
              onStateChange(viewerState === 'half' ? 'expanded' : 'half')
            }
          />
          {onCancel && (
            <ToolbarButton
              icon={X}
              label={`${t('newChat.planReview.cancel')} (Esc)`}
              onClick={onCancel}
            />
          )}
        </div>
      </div>

      {isEdit ? (
        <div
          className={cn(
            'flex flex-1 flex-col overflow-hidden',
            'bg-[var(--plan-content-bg)]',
          )}
        >
          <textarea
            ref={textareaRef}
            value={pending.plan}
            onChange={(e) => {
              const next = e.target.value;
              if (saveError) setSaveError(null);
              onPlanContentChange?.(
                pending.requestId,
                pending.planFilePath,
                next,
                (msg) => setSaveError(msg),
              );
            }}
            spellCheck={false}
            wrap="soft"
            className={cn(
              'flex-1 resize-none overflow-y-auto px-7 py-5',
              'whitespace-pre-wrap break-words bg-transparent outline-none',
              'font-mono text-13 leading-[1.7]',
              'text-[var(--plan-edit-body)]',
            )}
            aria-label={t('newChat.planReview.toolbar.edit')}
          />
          {saveError && (
            <div
              className={cn(
                'shrink-0 border-t px-7 py-2 text-12',
                'border-[var(--plan-header-divider)]',
                'bg-[var(--plan-content-bg)] text-[var(--error-fg)]',
              )}
              role="status"
            >
              {t('newChat.planReview.saveFailed', { message: saveError })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-1 overflow-hidden">
          <div
            className={cn(
              'flex w-[180px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r px-3 py-4',
              'bg-[var(--plan-outline-bg)] border-[var(--plan-outline-border)]',
            )}
          >
            <div className="pb-1">
              <span className="text-12 font-semibold text-[var(--plan-outline-label)]">
                {t('newChat.planReview.outlineLabel')}
              </span>
            </div>
            {outline.length === 0 ? (
              <span className="px-2 py-1.5 text-12 text-[var(--plan-outline-item-text)]">
                {t('newChat.planReview.outlineEmpty')}
              </span>
            ) : (
              outline.map((entry) => {
                const isActive = activeAnchor === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => handleScrollToAnchor(entry.id)}
                    className={cn(
                      'flex items-center rounded-lg px-[8px] py-[6px] text-left',
                      'text-12',
                      'transition-colors hover:bg-[var(--plan-outline-active-bg)]',
                      isActive
                        ? 'bg-[var(--plan-outline-active-bg)] text-[var(--plan-outline-active-text)] font-medium'
                        : 'text-[var(--plan-outline-item-text)]',
                      entry.level >= 3 && 'pl-4',
                    )}
                  >
                    <span className="truncate">{entry.label}</span>
                  </button>
                );
              })
            )}
          </div>

          <div
            ref={contentRef}
            className={cn(
              'flex-1 overflow-y-auto px-7 py-5',
              'bg-[var(--plan-content-bg)]',
            )}
          >
            <MarkdownRenderer
              workingDir={workingDir}
              content={pending.plan}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function ToolbarButton({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <Tip text={label}>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className={cn(
          'flex h-[28px] w-[28px] items-center justify-center rounded-lg',
          'transition-colors hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
          active && 'bg-[var(--plan-toolbar-btn-hover-bg)]',
        )}
      >
        <Icon size={14} className="text-[var(--plan-toolbar-btn-icon)]" />
      </button>
    </Tip>
  );
}

