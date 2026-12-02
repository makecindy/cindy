import { Minus, Plus } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

export type InteractionPromptViewerState = 'expanded' | 'minimized';

interface InteractionPromptCardShellProps {
  viewerState: InteractionPromptViewerState;
  onViewerStateChange: (next: InteractionPromptViewerState) => void;
  /** Setup-style prompts can opt out when collapse/restore adds no value. */
  collapsible?: boolean;
  minimizedTitle: ReactNode;
  minimizedMeta?: ReactNode;
  restoreAriaLabel: string;
  minimizeAriaLabel: string;
  headerLeading?: ReactNode;
  /**
   * Optional non-scrolling sub-header rendered between the top header row and
   * the scrollable body (e.g. queued async question switcher / step tabs).
   */
  headerSubContent?: ReactNode;
  minimizeDisabled?: boolean;
  children: ReactNode;
  /**
   * Rendered between the scroll region and the footer, outside the scrollport
   * so it stays visible while long content scrolls. Used for permanent entries
   * that must always remain reachable (see DESIGN.md §4 catalog dialogs).
   */
  pinnedContent?: ReactNode;
  footer?: ReactNode;
  className?: string;
  /** Receives the card's outer element (restore button or expanded card) so a
   * feature can tell its own controls apart from the rest of the page. */
  rootRef?: (node: HTMLElement | null) => void;
}

/**
 * Shared visual shell for composer-replacing interaction prompts.
 *
 * It intentionally owns only the Ask card chrome and fold/restore behavior.
 * Question navigation, setup state, commands, and persistence stay in their
 * feature components.
 */
export function InteractionPromptCardShell({
  viewerState,
  onViewerStateChange,
  collapsible = true,
  minimizedTitle,
  minimizedMeta,
  restoreAriaLabel,
  minimizeAriaLabel,
  headerLeading,
  headerSubContent,
  minimizeDisabled = false,
  children,
  pinnedContent,
  footer,
  className,
  rootRef,
}: InteractionPromptCardShellProps) {
  if (collapsible && viewerState === 'minimized') {
    return (
      <button
        ref={rootRef}
        type="button"
        onClick={() => onViewerStateChange('expanded')}
        aria-label={restoreAriaLabel}
        className={cn(
          'w-full rounded-xl border',
          'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
          'flex h-[44px] items-center justify-between pl-5 pr-2.5',
          'cursor-pointer text-left transition-colors',
          'hover:bg-[var(--plan-toolbar-btn-hover-bg)]',
        )}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className="min-w-0 truncate text-14 font-medium text-[var(--plan-min-title)]">
            {minimizedTitle}
          </span>
          {minimizedMeta ? (
            <span className="shrink-0 text-13 font-normal text-[var(--plan-min-icon)]">
              {minimizedMeta}
            </span>
          ) : null}
        </div>
        <span
          aria-hidden="true"
          className="flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-lg"
        >
          <Plus size={16} className="text-[var(--plan-min-icon)]" />
        </span>
      </button>
    );
  }

  return (
    <div
      ref={rootRef}
      className={cn(
        'w-full rounded-xl border p-4',
        'border-[var(--ask-card-border)] bg-[var(--ask-card-bg)]',
        className,
      )}
    >
      <div className="flex flex-col gap-3">
        {(headerLeading || collapsible) ? (
          <div className="flex min-h-7 items-start justify-between gap-2">
            <div className="flex min-h-7 min-w-0 flex-1 items-center">{headerLeading}</div>
            {collapsible ? (
              <button
                type="button"
                onClick={() => onViewerStateChange('minimized')}
                disabled={minimizeDisabled}
                aria-label={minimizeAriaLabel}
                className={cn(
                  'flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg',
                  'border border-[var(--confirm-btn-secondary-border)] bg-transparent',
                  'text-[var(--confirm-btn-secondary-text)] transition-colors',
                  'hover:bg-[var(--confirm-btn-secondary-hover)]',
                  minimizeDisabled && 'cursor-not-allowed opacity-40 hover:bg-transparent',
                )}
              >
                <Minus size={16} />
              </button>
            ) : null}
          </div>
        ) : null}

        {headerSubContent}

        {/* Compensate the global 12px ::-webkit-scrollbar gutter (-mr-3) so the
            scrolled body stays flush with the header, pinned entry, and footer. */}
        <div
          data-testid="interaction-prompt-scroll-region"
          className="-mr-3 min-h-0 max-h-[min(320px,42vh)] overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
        >
          <div className="flex flex-col gap-3">{children}</div>
        </div>
        {pinnedContent ? (
          <div data-testid="interaction-prompt-pinned" className="min-w-0 overflow-hidden">
            {pinnedContent}
          </div>
        ) : null}
        {footer}
      </div>
    </div>
  );
}
