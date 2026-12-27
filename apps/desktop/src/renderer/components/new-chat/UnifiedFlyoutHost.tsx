import { createPortal } from 'react-dom';
import { useContext, useEffect, useState, type ReactNode, type RefObject } from 'react';
import { DismissableLayer, DismissableLayerBranch } from '@radix-ui/react-dismissable-layer';

import type { ProviderView } from '@cindy/model-providers';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';
import { stopWheelPropagation } from '@/lib/stopWheelPropagation';

import { ProviderMark } from './ModelSelector';
import { PluginModelPickerRequestContext } from './PluginModelPickerRequestContext';
import { computeFlyoutPlacement, UNIFIED_FLYOUT_GAP } from './unifiedModelSelection';

export const FLYOUT_WIDTH = 264;

export const UNIFIED_PANEL_ATTR = 'data-unified-model-panel';

export function ProviderRailMark({
  providerId,
  providers,
}: {
  providerId: string;
  providers: readonly ProviderView[];
}) {
  const provider = providers.find((entry) => entry.id === providerId);
  return (
    <ProviderMark
      providerId={providerId}
      {...(provider?.name !== undefined ? { name: provider.name } : {})}
      {...(provider?.routing !== undefined ? { routing: provider.routing } : {})}
      {...(provider?.logoKind !== undefined ? { logoKind: provider.logoKind } : {})}
      customIcon={provider?.customIcon}
      colorClass="text-current"
      withMargin={false}
    />
  );
}

function resolvePanelRect(anchorEl: HTMLElement, panelElement: HTMLElement | null): DOMRect {
  if (panelElement) return panelElement.getBoundingClientRect();
  const owner = anchorEl.closest(`[${UNIFIED_PANEL_ATTR}]`);
  if (owner instanceof HTMLElement) return owner.getBoundingClientRect();
  const list = anchorEl.closest('[role="listbox"]');
  if (list instanceof HTMLElement) return list.getBoundingClientRect();
  return anchorEl.getBoundingClientRect();
}

export function UnifiedFlyoutHost({
  anchorEl,
  panelElement,
  flyoutRef,
  className,
  repositionKey,
  onDismiss,
  children,
}: {
  anchorEl: HTMLElement | null;
  panelElement: HTMLElement | null;
  flyoutRef: RefObject<HTMLDivElement | null>;
  className?: string;
  repositionKey?: unknown;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const pickerRequestId = useContext(PluginModelPickerRequestContext);
  const [placement, setPlacement] = useState<{
    left: number;
    top: number;
    side: 'left' | 'right';
  } | null>(null);
  useEffect(() => {
    if (!anchorEl || typeof window === 'undefined') return;
    let frame: number | null = null;
    const reposition = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!anchorEl.isConnected) return;
        const size = flyoutRef.current?.getBoundingClientRect();
        setPlacement(computeFlyoutPlacement({
          anchor: anchorEl.getBoundingClientRect(),
          panel: resolvePanelRect(anchorEl, panelElement),
          size: { width: FLYOUT_WIDTH, height: size?.height ?? 240 },
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }));
      });
    };
    const onScroll = (event: Event) => {
      if (!flyoutRef.current?.contains(event.target as Node)) reposition();
    };
    reposition();
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', reposition);
    const panelTarget = panelElement ?? anchorEl.closest(`[${UNIFIED_PANEL_ATTR}]`);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reposition);
    if (observer) {
      observer.observe(anchorEl);
      if (panelTarget instanceof HTMLElement && panelTarget !== anchorEl) {
        observer.observe(panelTarget);
      }
    }
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      observer?.disconnect();
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', reposition);
    };
  }, [anchorEl, flyoutRef, panelElement, repositionKey]);

  if (typeof document === 'undefined') return null;
  const side = placement?.side ?? 'left';
  return createPortal(
    <DismissableLayerBranch asChild>
      <div
        data-radix-popper-content-wrapper=""
        data-unified-flyout-wrapper=""
        data-plugin-model-picker={pickerRequestId}
        className={cn('fixed z-dropdown', className)}
        style={{
          width: FLYOUT_WIDTH + UNIFIED_FLYOUT_GAP,
          paddingLeft: side === 'right' ? UNIFIED_FLYOUT_GAP : 0,
          paddingRight: side === 'left' ? UNIFIED_FLYOUT_GAP : 0,
          left: placement ? (side === 'right' ? placement.left - UNIFIED_FLYOUT_GAP : placement.left) : -9999,
          top: placement?.top ?? -9999,
          visibility: placement ? undefined : 'hidden',
          ...WINDOW_NO_DRAG_STYLE,
        }}
      >
        <DismissableLayer
          asChild
          disableOutsidePointerEvents={false}
          onDismiss={onDismiss}
          onPointerDownOutside={(event) => {
            const target = event.detail.originalEvent.target;
            const owner = panelElement ?? anchorEl?.closest(`[${UNIFIED_PANEL_ATTR}]`);
            if (target instanceof Element && target.closest('[data-row-customize]') && owner?.contains(target)) {
              event.preventDefault();
            }
          }}
          onFocusOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onDismiss();
            if (anchorEl?.isConnected) anchorEl.focus({ preventScroll: true });
          }}
        >
          <div
            ref={flyoutRef}
            role="dialog"
            data-testid="unified-model-config-flyout"
            onWheel={stopWheelPropagation}
            className={cn(
              'w-full rounded-xl border p-3.5 pb-3 shadow-[shadow:var(--shadow-menu)]',
              'border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
              'transition-[top] duration-150 ease-out motion-reduce:transition-none',
              className,
            )}
          >
            {children}
          </div>
        </DismissableLayer>
      </div>
    </DismissableLayerBranch>,
    document.body,
  );
}
