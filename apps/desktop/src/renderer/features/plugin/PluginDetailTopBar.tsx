import { useCallback, useEffect, useState, type ReactNode, type UIEvent } from 'react';
import { ArrowLeft } from 'lucide-react';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import { cn } from '@/lib/utils';
import { PluginDetailArticle, type usePluginDetailLayout } from './PluginDetailRecord';
import { PLUGIN_MANAGEMENT_FRAME_CLASS } from './PluginManagementLayout';

interface PluginDetailTopBarProps {
  label: string;
  onBack: () => void;
  scrolled: boolean;
  frameClassName?: string;
  actions?: ReactNode;
}

export function usePluginDetailScrolled(): {
  scrolled: boolean;
  onScroll: (event: UIEvent<HTMLElement>) => void;
} {
  const [scrolled, setScrolled] = useState(false);
  const onScroll = useCallback((event: UIEvent<HTMLElement>) => {
    setScrolled(event.currentTarget.scrollTop > 0);
  }, []);
  return { scrolled, onScroll };
}

export function PluginInstalledDetailFrame({ label, onBack, layout, actions, children }: {
  label: string;
  onBack: () => void;
  layout: ReturnType<typeof usePluginDetailLayout>;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { scrolled, onScroll } = usePluginDetailScrolled();
  return (
    <main
      className="app-wallpaper-surface plugin-motion-root h-full min-h-0 w-full overflow-y-auto bg-[var(--surface)] [scrollbar-gutter:stable_both-edges]"
      onScroll={onScroll}
    >
      <PluginDetailTopBar label={label} onBack={onBack} scrolled={scrolled} actions={actions} />
      <PluginDetailArticle layout={layout} className={cn(PLUGIN_MANAGEMENT_FRAME_CLASS, 'plugin-detail-frame pb-16 pt-5')}>
        {children}
      </PluginDetailArticle>
    </main>
  );
}

export function PluginDetailTopBar({
  label,
  onBack,
  scrolled,
  frameClassName,
  actions,
}: PluginDetailTopBarProps) {
  const { isMac } = useMacFullscreen();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.repeat ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isEditableKeyboardTarget(event.target)
      ) {
        return;
      }
      event.preventDefault();
      onBack();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onBack]);

  return (
    <div
      data-testid="plugin-detail-top-bar"
      className={cn(
        'plugin-wallpaper-header sticky top-0 z-page-float w-full',
        'transition-[background-color] duration-[var(--motion-fast,150ms)] motion-reduce:transition-none',
        scrolled ? 'plugin-wallpaper-scroll-mask bg-[var(--surface)]' : 'bg-transparent',
        isMac && [
          'after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-[var(--border-default)]',
          'after:transition-opacity after:duration-[var(--motion-fast,150ms)] motion-reduce:after:transition-none',
          scrolled ? 'after:opacity-100' : 'after:opacity-0',
        ],
      )}
      style={isMac ? WINDOW_DRAG_STYLE : undefined}
    >
      <div
        className={cn(
          'flex h-[calc(var(--space-16)+var(--space-1))] items-center justify-between gap-3',
          frameClassName ?? PLUGIN_MANAGEMENT_FRAME_CLASS,
        )}
      >
        <button
          type="button"
          onClick={onBack}
          className="-ml-3 inline-flex h-9 w-fit select-none items-center gap-2 whitespace-nowrap rounded-full px-3 text-13 text-[var(--text-secondary)] transition-colors duration-[var(--motion-fast,150ms)] hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [&_svg]:shrink-0"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <ArrowLeft size={16} aria-hidden="true" />
          {label}
        </button>
        {actions ? (
          <div className="flex shrink-0 items-center gap-2" style={WINDOW_NO_DRAG_STYLE}>
            {actions}
          </div>
        ) : null}
      </div>
    </div>
  );
}
