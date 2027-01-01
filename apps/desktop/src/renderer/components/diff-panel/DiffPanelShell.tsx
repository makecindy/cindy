import {
  createContext, useContext, useCallback, useEffect, useRef, useState,
  type HTMLAttributes, type ReactNode, type TransitionEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';

const FloatingPanelContainer = createContext<HTMLDivElement | null>(null);

export function DiffPanelContainer({ children, ...props }: HTMLAttributes<HTMLDivElement>) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <div {...props} ref={setContainer}>
      <FloatingPanelContainer.Provider value={container}>
        {children}
      </FloatingPanelContainer.Provider>
    </div>
  );
}

interface DiffPanelShellProps {
  open: boolean;
  onClose: () => void;
  variant?: 'drawer' | 'floating';
  ariaLabel: string;
  title: ReactNode;
  rightHeader?: ReactNode;
  headerActions?: ReactNode;
  defaultWidth?: number;
  storageKey?: string;
  children: ReactNode;
}

const MIN_WIDTH = 360;
const DEFAULT_STORAGE_KEY = 'diff-panel-shell:width';
const LEGACY_STORAGE_KEY = 'diff-panel-shell:width';

export function DiffPanelShell({
  open,
  onClose,
  variant = 'drawer',
  ariaLabel,
  title,
  rightHeader,
  headerActions,
  defaultWidth = 480,
  storageKey = DEFAULT_STORAGE_KEY,
  children,
}: DiffPanelShellProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const isFloating = variant === 'floating';
  const floatingContainer = useContext(FloatingPanelContainer);
  const [width, setWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return defaultWidth;
    const readWidth = (key: string): number | null => {
      const saved = window.localStorage.getItem(key);
      if (!saved) return null;
      const parsed = Number.parseInt(saved, 10);
      return Number.isFinite(parsed) && parsed >= MIN_WIDTH ? parsed : null;
    };
    const fromNew = readWidth(storageKey);
    if (fromNew !== null) return fromNew;
    if (storageKey !== LEGACY_STORAGE_KEY) {
      const fromLegacy = readWidth(LEGACY_STORAGE_KEY);
      if (fromLegacy !== null) return fromLegacy;
    }
    return defaultWidth;
  });
  const [retainShadow, setRetainShadow] = useState(open);

  const draggingRef = useRef(false);
  const resizeCleanupRef = useRef<((persist: boolean) => void) | null>(null);

  useEffect(() => {
    if (!open || isFloating) {
      resizeCleanupRef.current?.(false);
    }
  }, [open, isFloating]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    if (open) {
      setRetainShadow(true);
      return;
    }
    if (reducedMotion) setRetainShadow(false);
  }, [open, reducedMotion]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  const getMaxWidth = useCallback(() => {
    const max = Math.max(MIN_WIDTH, Math.floor(window.innerWidth * 0.9));
    return max;
  }, []);

  const clampWidth = useCallback((next: number) => {
    return Math.min(getMaxWidth(), Math.max(MIN_WIDTH, next));
  }, [getMaxWidth]);

  const onResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      resizeCleanupRef.current?.(false);
      const prevUserSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      draggingRef.current = true;
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';

      const finish = (persist: boolean) => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        if (resizeCleanupRef.current === finish) resizeCleanupRef.current = null;
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onCancel);
        document.removeEventListener('visibilitychange', onHidden);
        if (persist) {
          setWidth((current) => {
            window.localStorage.setItem(storageKey, String(current));
            return current;
          });
        }
      };
      const onMove = (ev: MouseEvent) => {
        if (!draggingRef.current) return;
        if (typeof ev.buttons === 'number' && ev.buttons === 0) {
          finish(false);
          return;
        }
        const next = clampWidth(window.innerWidth - ev.clientX);
        setWidth(next);
      };
      const onUp = () => finish(true);
      const onCancel = () => finish(false);
      const onHidden = () => {
        if (document.visibilityState === 'hidden') finish(false);
      };
      resizeCleanupRef.current = finish;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onCancel);
      document.addEventListener('visibilitychange', onHidden);
    },
    [clampWidth, storageKey],
  );

  const onResizeDoubleClick = useCallback(() => {
    setWidth(defaultWidth);
    window.localStorage.setItem(storageKey, String(defaultWidth));
  }, [defaultWidth, storageKey]);

  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const step = e.shiftKey ? 64 : 16;
      const getNextWidth = (current: number): number | null => {
        switch (e.key) {
          case 'ArrowLeft':
            return current + step;
          case 'ArrowRight':
            return current - step;
          case 'Home':
            return MIN_WIDTH;
          case 'End':
            return getMaxWidth();
          default:
            return null;
        }
      };
      const next = getNextWidth(width);
      if (next === null) return;
      e.preventDefault();
      const clamped = clampWidth(next);
      setWidth(clamped);
      window.localStorage.setItem(storageKey, String(clamped));
    },
    [clampWidth, getMaxWidth, storageKey, width],
  );

  const maxWidth = typeof window === 'undefined' ? Math.max(MIN_WIDTH, defaultWidth) : getMaxWidth();
  const panelWidth = isFloating ? defaultWidth : width;
  const showShadow = open || (!reducedMotion && retainShadow);

  const onShadowTransitionEnd = useCallback(
    (e: TransitionEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget || e.propertyName !== 'transform') return;
      if (!open) setRetainShadow(false);
    },
    [open],
  );

  const panel = (
    <DiffPanelLayers isFloating={isFloating} open={open} onClose={onClose}>
      <aside
        className={cn(
          'absolute',
          isFloating ? 'z-page-top' : open && 'pointer-events-auto',
          isFloating
            ? 'right-3 top-3 bottom-3 overflow-hidden rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] text-[var(--msg-assistant-text)]'
            : 'right-0 top-[46px] bottom-0 border-l border-border bg-popover text-popover-foreground',
          showShadow && 'shadow-[shadow:var(--shadow-menu)]',
          'flex flex-col',
          'transition-transform duration-200 ease-out',
          open ? 'translate-x-0' : isFloating ? 'pointer-events-none translate-x-[calc(100%+16px)]' : 'translate-x-full',
        )}
        style={{ width: `${panelWidth}px`, maxWidth: isFloating ? 'calc(100% - 24px)' : '90vw' }}
        onTransitionEnd={onShadowTransitionEnd}
        aria-hidden={!open}
        inert={!open}
        role={isFloating ? undefined : 'complementary'}
        aria-label={ariaLabel}
      >
        {!isFloating && (
          <>
            <hr
              aria-orientation="vertical"
              aria-label={t('diffPanel.shell.resizeHandleAria')}
              aria-valuemin={MIN_WIDTH}
              aria-valuemax={maxWidth}
              aria-valuenow={width}
              tabIndex={0}
              onMouseDown={onResizeStart}
              onDoubleClick={onResizeDoubleClick}
              onKeyDown={onResizeKeyDown}
              className="absolute -left-px top-0 z-float m-0 h-full w-[4px] cursor-col-resize border-0 bg-transparent transition-shadow hover:shadow-[inset_1px_0_0_var(--sidebar-action-icon)] focus-visible:outline-none focus-visible:shadow-[inset_1px_0_0_var(--focus-ring)]"
            />
          </>
        )}

        <header
          className={cn(
            'flex shrink-0 items-center justify-between gap-2 border-b',
            isFloating ? 'border-[var(--cmd-palette-border)] px-4 py-3' : 'border-border px-3 py-2',
          )}
        >
          <div className="flex items-baseline gap-2 min-w-0">
            <h2 className="min-w-0 truncate text-sm font-medium">{title}</h2>
            {rightHeader}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {headerActions}
            <button
              type="button"
              onClick={onClose}
              aria-label={t('diffPanel.shell.closeAria')}
              className={cn(
                'flex h-7 w-7 shrink-0 items-center justify-center focus-visible:outline-none',
                isFloating
                  ? 'rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-chip)]'
                  : 'rounded-lg hover:bg-titlebar-button-hover',
              )}
            >
              <X size={16} />
            </button>
          </div>
        </header>

        <div className={cn('min-h-0 flex-1 overflow-y-auto', isFloating && 'bg-[hsl(var(--content-area))]')}>
          {children}
        </div>
      </aside>
    </DiffPanelLayers>
  );
  return isFloating && floatingContainer ? createPortal(panel, floatingContainer) : panel;
}

function DiffPanelLayers({ isFloating, open, onClose, children }:
  Pick<DiffPanelShellProps, 'open' | 'onClose' | 'children'> & { isFloating: boolean },
) {
  return (
    <>
      <div
        className={cn(
          isFloating
            ? 'absolute inset-0 z-page-overlay bg-[var(--overlay-modal)] transition-opacity duration-200'
            : 'fixed inset-0 z-page-overlay bg-black/10 transition-opacity duration-200',
          open ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
        onClick={onClose}
        aria-hidden
      />
      {isFloating ? children : (
        <div className="pointer-events-none fixed inset-0 z-page-top overflow-clip" inert={!open}>
          {children}
        </div>
      )}
    </>
  );
}
