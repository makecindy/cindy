import { useId, type ReactNode, type Ref } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { ThreadPanelResize } from './useThreadPanelResize';
import './ThreadPanel.css';

/** Shared chrome for group and private topics. Each keeps its existing reply runtime. */
export function ThreadPanel({ children, leading, title, actions, onClose, panelRef, resize, rootClientId, inlineActions = true, embedded = false }: {
  children: ReactNode;
  leading?: ReactNode;
  title?: string;
  actions?: ReactNode;
  onClose: () => void;
  panelRef?: Ref<HTMLElement>;
  resize?: ThreadPanelResize;
  rootClientId?: string;
  /** Private topics keep controls in flow; group topics use the main timeline layout. */
  inlineActions?: boolean;
  /** True when hosted inside a RightSidebar tab body (tab strip owns title, close, popout & resize). */
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const activeResize = embedded ? undefined : resize;
  const hasEmbeddedToolbar = embedded && Boolean(leading || actions);
  return <aside ref={panelRef} aria-labelledby={embedded ? undefined : titleId}
    aria-label={embedded ? (title ?? t('bots.groupChat.server.topic')) : undefined}
    data-dm-thread-panel={rootClientId}
    data-thread-panel-embedded={embedded ? '' : undefined}
    style={activeResize?.width === undefined ? undefined : { width: activeResize.width, maxWidth: 'none' }}
    className={cn(
      'thread-panel',
      inlineActions && 'thread-panel-inline-actions',
      'app-wallpaper-surface relative flex h-full min-w-0 flex-col overflow-hidden bg-[var(--surface)]',
      embedded
        ? 'w-full flex-1'
        : 'w-1/2 max-w-[min(50%,28rem)] shrink-0 border-l border-[var(--border-default)]',
    )}>
    {!embedded ? (
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] px-5">
        <div className="flex min-w-0 items-center gap-1.5">
          {leading}
          <h2 id={titleId} className="truncate text-15 font-medium text-[var(--text-primary)]">{title ?? t('bots.groupChat.server.topic')}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {actions}
          <Tip text={t('bots.close')}>
            <Button variant="secondary" tone="quiet" size="md"
              className="w-8 rounded-none px-0 [&::before]:rounded-full"
              aria-label={t('bots.close')} onClick={onClose}><X size={17} aria-hidden /></Button>
          </Tip>
        </div>
      </header>
    ) : hasEmbeddedToolbar ? (
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] px-3">
        <div className="flex min-w-0 items-center gap-1.5">{leading}</div>
        <div className="flex shrink-0 items-center gap-1">{actions}</div>
      </div>
    ) : null}
    {children}
    {/* Keep the Shift+Tab route from Close back into the parent chat. */}
    {activeResize && <div role="separator" aria-orientation="vertical" aria-label={t('diffPanel.shell.resizeHandleAria')}
      tabIndex={0} {...activeResize.handleProps}
      className="absolute inset-y-0 left-0 z-raised w-2 touch-none cursor-col-resize hover:border-l hover:border-[var(--text-tertiary)] focus-visible:border-l focus-visible:border-[var(--focus-ring)] focus-visible:outline-none" />}
  </aside>;
}

/** Lives inside the reply scroller: the root never gets a separate height cap or scrollbar. */
export function ThreadPanelRoot({ children, replyCount, testId }: {
  children: ReactNode;
  replyCount?: number;
  testId?: string;
}) {
  const { t } = useTranslation();
  return <>
    {children}
    <div data-testid={testId} data-thread-replies="" className="mt-4 flex select-none items-center gap-3 text-12 text-[var(--text-tertiary)]">
      <span className="shrink-0">{replyCount ? t('bots.groupChat.server.replyCount', { count: replyCount }) : t('bots.groupChat.server.replies')}</span>
      <span aria-hidden className="h-px flex-1 bg-[var(--border-default)]" />
    </div>
  </>;
}
