import {
  useContext,
  useEffect,
  useRef,
  type CSSProperties,
  type PointerEventHandler,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Download, GripVertical, MoreHorizontal, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';
import { activateLightboxLayer, isLightboxCovered } from '@/lib/lightboxLayer';
import { ActivePreviewCollection } from './AttachmentCollectionContext';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

export function usePreviewFocusReturn() {
  return useContext(ActivePreviewCollection)?.restoreFocus;
}

export const PREVIEW_PANEL_MARGIN = 40;
export const PREVIEW_PANEL_MAX_WIDTH = 1440;

const PANEL_SIDE = `max(${PREVIEW_PANEL_MARGIN}px, calc((100vw - ${PREVIEW_PANEL_MAX_WIDTH}px) / 2))`;

export function previewPanelSize(viewport: { width: number; height: number }) {
  return {
    width: Math.max(
      0,
      Math.min(viewport.width - PREVIEW_PANEL_MARGIN * 2, PREVIEW_PANEL_MAX_WIDTH),
    ),
    height: Math.max(0, viewport.height - PREVIEW_PANEL_MARGIN * 2),
  };
}

export const PREVIEW_PANEL_CLASS = 'modal-panel';
export const PREVIEW_PANEL_STYLE = {
  position: 'fixed',
  top: PREVIEW_PANEL_MARGIN,
  bottom: PREVIEW_PANEL_MARGIN,
  left: PANEL_SIDE,
  right: PANEL_SIDE,
  overflow: 'hidden',
  '--preview-width': `min(calc(100vw - ${PREVIEW_PANEL_MARGIN * 2}px), ${PREVIEW_PANEL_MAX_WIDTH}px)`,
  '--preview-height': `calc(100vh - ${PREVIEW_PANEL_MARGIN * 2}px)`,
} as CSSProperties;

export function previewCompactPanelStyle(extraHeight = 0): CSSProperties {
  return {
    ...PREVIEW_PANEL_STYLE,
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    margin: 'auto',
    width: `min(480px, calc(100vw - ${PREVIEW_PANEL_MARGIN * 2}px))`,
    height: 360 + extraHeight,
    maxHeight: `calc(100vh - ${PREVIEW_PANEL_MARGIN * 2}px)`,
  };
}

export function LoadingPreview({ name, onClose }: { name: string; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing ||
        event.keyCode === 229 || document.fullscreenElement || !panel.current ||
        isLightboxCovered(panel.current) || document.querySelector('[data-radix-popper-content-wrapper]')
      ) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return createPortal(
    <>
      <PreviewScrim onClose={onClose} />
      <div
        ref={panel}
        data-lightbox-layer
        className={cn('z-fullscreen flex items-center justify-center', PREVIEW_PANEL_CLASS)}
        style={PREVIEW_PANEL_STYLE}
      >
        <PreviewHeader name={name} onClose={onClose} />
        <Spinner />
      </div>
    </>,
    document.body,
  );
}

export function PreviewScrim({ onClose, zIndex = Z_INDEX_LAYERS.fullscreen }: { onClose: () => void; zIndex?: number }) {
  return (
    <div
      aria-hidden
      data-preview-scrim
      className="modal-scrim fixed inset-0"
      style={{ ...WINDOW_NO_DRAG_STYLE, zIndex }}
      onClick={onClose}
    >
      <div
        className="absolute inset-x-0 top-0"
        style={{ height: PREVIEW_PANEL_MARGIN, ...WINDOW_DRAG_STYLE }}
      />
    </div>
  );
}

export function PreviewHeader({
  name,
  detail,
  onClose,
  onSave,
  actions,
  menu,
  onMenuClose,
  isDraggable = false,
  onPointerDown,
}: {
  name: string;
  detail?: ReactNode;
  onClose: () => void;
  onSave?: () => void;
  actions?: ReactNode;
  menu?: ReactNode;
  onMenuClose?: () => void;
  isDraggable?: boolean;
  onPointerDown?: PointerEventHandler<HTMLElement>;
}) {
  const { t } = useTranslation();
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    activateLightboxLayer(headerRef.current?.closest<HTMLElement>('[data-lightbox-layer]') ?? null);
  }, []);
  return (
    <header
      ref={headerRef}
      data-preview-drag-handle={isDraggable ? '' : undefined}
      className={cn(
        'absolute inset-x-0 top-0 z-raised flex h-16 min-w-0 items-center gap-3 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-6 text-[var(--text-primary)]',
        isDraggable && 'cursor-grab select-none',
      )}
      style={isDraggable ? { touchAction: 'none', ...WINDOW_NO_DRAG_STYLE } : undefined}
      onPointerDown={onPointerDown}
      onClick={(event) => event.stopPropagation()}
    >
      {isDraggable ? (
        <GripVertical aria-hidden className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
      ) : null}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium" title={name}>
          {name}
        </div>
        {detail ? (
          <div
            className="truncate text-xs text-[var(--text-secondary)]"
            title={typeof detail === 'string' ? detail : undefined}
          >
            {detail}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        {onSave ? (
          <PreviewButton label={t('chat.media.saveAs')} onClick={onSave}>
            <Download className="h-4 w-4" />
          </PreviewButton>
        ) : null}
        {menu ? (
          <DropdownMenu
            onOpenChange={(open) => {
              if (!open) onMenuClose?.();
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={PREVIEW_BUTTON_CLASS}
                aria-label={t('attachmentPreview.more')}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              onEscapeKeyDown={(event) => event.stopPropagation()}
              align="end"
            >
              {menu}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <PreviewButton label={t('chat.lightbox.close')} onClick={onClose}>
          <X className="h-4 w-4" />
        </PreviewButton>
      </div>
    </header>
  );
}

const PREVIEW_BUTTON_CLASS =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-primary)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-40 disabled:pointer-events-none';

export function PreviewButton({
  label,
  onClick,
  disabled,
  children,
  keepPointerFocus,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
  keepPointerFocus?: boolean;
}) {
  return (
    <Tip text={label}>
      <button
        type="button"
        aria-label={label}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        onClick={onClick}
        onMouseDown={keepPointerFocus ? (event) => event.preventDefault() : undefined}
        className={PREVIEW_BUTTON_CLASS}
      >
        {children}
      </button>
    </Tip>
  );
}

export function PreviewFooter({
  children,
  className,
  collectionOnly = false,
}: {
  children?: ReactNode;
  className?: string;
  collectionOnly?: boolean;
}) {
  const collection = useContext(ActivePreviewCollection);
  const { t } = useTranslation();
  if (collectionOnly && !collection) return null;
  return (
    <footer
      className={cn(
        'absolute inset-x-0 bottom-0 z-raised flex min-h-16 flex-wrap items-center justify-center gap-1 border-t border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3 text-[var(--text-primary)]',
        className,
      )}
      onClick={(event) => event.stopPropagation()}
    >
      {children}
      {collection ? (
        <div
          className={cn(
            'flex items-center gap-1',
            children && 'ml-4 border-l border-[var(--border-default)] pl-4',
          )}
        >
          <PreviewButton
            label={t('attachmentPreview.previous')}
            disabled={collection.index === 0}
            onClick={() => collection.select(collection.index - 1)}
          >
            <ChevronLeft className="h-4 w-4" />
          </PreviewButton>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="h-8 min-w-16 rounded-full px-3 text-xs tabular-nums hover:bg-[var(--surface-hover)]"
              >
                {collection.index + 1} / {collection.items.length}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              className="max-h-72 overflow-auto"
              onEscapeKeyDown={(event) => event.stopPropagation()}
            >
              {collection.items.map((item, index) => (
                <DropdownMenuItem key={item.id} onSelect={() => collection.select(index)}>
                  {index + 1}. {item.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <PreviewButton
            label={t('attachmentPreview.next')}
            disabled={collection.index === collection.items.length - 1}
            onClick={() => collection.select(collection.index + 1)}
          >
            <ChevronRight className="h-4 w-4" />
          </PreviewButton>
        </div>
      ) : null}
    </footer>
  );
}
