import * as React from 'react';
import { createPortal } from 'react-dom';
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';

import { cn } from '@/lib/utils';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { deferMenuFocusToConfirmation } from './confirm-dialog-focus';

import {
  MENU_OWN_HIGHLIGHT_ATTR,
  MENU_PANEL_ATTR,
  MENU_ROW_ATTR,
  hasOwnHighlight,
} from './dropdown-menu-highlight';
import {
  MENU_DANGER_TEXT,
  MENU_ROW_MOTION,
  MENU_ROW_OWN_WEIGHT,
  MENU_ROW_TEXT,
  MENU_ROW_WEIGHT,
  MenuHighlightLayer,
  useMenuPanel,
  withMenuLabels,
} from './menu-row';

const ROW_BASE = `relative flex select-none items-center rounded-lg py-1.5 outline-none ${MENU_ROW_TEXT} ${MENU_ROW_MOTION} data-[disabled]:pointer-events-none data-[disabled]:opacity-50`;
const ROW_FOCUS_FILL = 'focus:bg-sidebar-item-hover';

const MenuHighlightContext = React.createContext(false);

function useRowHighlight(className: string | undefined) {
  const glide = React.useContext(MenuHighlightContext);
  const ownHighlight = hasOwnHighlight(className);
  return {
    fill: glide && !ownHighlight ? '' : ROW_FOCUS_FILL,
    weight: MENU_ROW_OWN_WEIGHT.test(className ?? '') ? '' : MENU_ROW_WEIGHT,
    attrs: { [MENU_ROW_ATTR]: '', ...(ownHighlight ? { [MENU_OWN_HIGHLIGHT_ATTR]: '' } : {}) },
  };
}

type PanelHighlightProps = {
  hoverHighlight?: boolean;
};

type DropdownMenuOutsideGuardContextValue = {
  open: boolean;
  modal: boolean;
  blockOutsideClick: boolean;
  close: () => void;
  triggerRef: React.MutableRefObject<HTMLElement | null>;
  selectingItemRef: React.MutableRefObject<boolean>;
};

const DropdownMenuOutsideGuardContext = React.createContext<DropdownMenuOutsideGuardContextValue>({
  open: false,
  modal: false,
  blockOutsideClick: false,
  close: () => {},
  triggerRef: { current: null },
  selectingItemRef: { current: false },
});

function useMenuItemSelect(onSelect?: (event: Event) => void) {
  const { selectingItemRef } = React.useContext(DropdownMenuOutsideGuardContext);
  return React.useCallback(
    (event: Event) => {
      selectingItemRef.current = true;
      let threw = true;
      try {
        onSelect?.(event);
        threw = false;
      } finally {
        if (threw || event.defaultPrevented) {
          selectingItemRef.current = false;
        } else {
          queueMicrotask(() => {
            selectingItemRef.current = false;
          });
        }
      }
    },
    [onSelect, selectingItemRef],
  );
}

let disarmPendingSwallow: (() => void) | null = null;
function armOutsideClickSwallow(downTarget: EventTarget | null): void {
  disarmPendingSwallow?.();
  if (typeof document === 'undefined') return;
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;
  const disarm = () => {
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
    }
    document.removeEventListener('mousedown', swallowMouseDown, true);
    document.removeEventListener('pointerup', swallowRelease, true);
    document.removeEventListener('mouseup', swallowRelease, true);
    document.removeEventListener('pointercancel', swallowCancel, true);
    document.removeEventListener('click', swallowClick, true);
    document.removeEventListener('pointerdown', onNextPointerDown, true);
    if (typeof window !== 'undefined') {
      window.removeEventListener('blur', disarm);
    }
    if (disarmPendingSwallow === disarm) disarmPendingSwallow = null;
  };
  const isStaleOrMenu = (target: EventTarget | null): boolean => {
    if (downTarget instanceof Node && !downTarget.isConnected) return true;
    if (target instanceof Element && target.closest('[data-radix-menu-content]')) return true;
    return false;
  };
  const schedulePostReleaseDisarm = () => {
    if (releaseTimer !== null) return;
    releaseTimer = setTimeout(disarm, 0);
  };
  const swallowMouseDown = (event: Event) => {
    if (isStaleOrMenu(event.target)) {
      disarm();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const swallowRelease = (event: Event) => {
    if (isStaleOrMenu(event.target)) {
      disarm();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    schedulePostReleaseDisarm();
  };
  const swallowCancel = (event: Event) => {
    if (!isStaleOrMenu(event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    disarm();
  };
  const swallowClick = (event: Event) => {
    if (isStaleOrMenu(event.target)) {
      disarm();
      return;
    }
    if (
      downTarget instanceof Node &&
      event.target instanceof Node &&
      !event.target.contains(downTarget) &&
      !downTarget.contains(event.target)
    ) {
      disarm();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    disarm();
  };
  const onNextPointerDown = () => {
    disarm();
  };
  document.addEventListener('mousedown', swallowMouseDown, true);
  document.addEventListener('pointerup', swallowRelease, true);
  document.addEventListener('mouseup', swallowRelease, true);
  document.addEventListener('pointercancel', swallowCancel, true);
  document.addEventListener('click', swallowClick, true);
  document.addEventListener('pointerdown', onNextPointerDown, true);
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', disarm);
  }
  disarmPendingSwallow = disarm;
}

function DropdownMenu({
  modal,
  open: openProp,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Root>) {
  const isControlled = openProp !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false);
  const open = isControlled ? openProp : uncontrolledOpen;
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const selectingItemRef = React.useRef(false);

  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  const close = React.useCallback(() => {
    handleOpenChange(false);
  }, [handleOpenChange]);

  const guardContext = React.useMemo<DropdownMenuOutsideGuardContextValue>(
    () => ({
      open,
      modal: modal === true,
      blockOutsideClick: modal === undefined,
      close,
      triggerRef,
      selectingItemRef,
    }),
    [open, modal, close],
  );

  return (
    <DropdownMenuOutsideGuardContext.Provider value={guardContext}>
      <DropdownMenuPrimitive.Root
        modal={modal === true}
        open={open}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </DropdownMenuOutsideGuardContext.Provider>
  );
}

function DropdownMenuFixedAnchor({
  x,
  y,
  portalContainer,
}: {
  x: number;
  y: number;
  portalContainer?: HTMLElement | null;
}) {
  const trigger = (
    <DropdownMenuPrimitive.Trigger asChild>
      <span
        aria-hidden
        data-fixed-menu-anchor=""
        style={{
          position: 'fixed',
          left: x,
          top: y,
          width: 0,
          height: 0,
          pointerEvents: 'none',
        }}
      />
    </DropdownMenuPrimitive.Trigger>
  );
  if (typeof document === 'undefined' || !document.body) return trigger;
  return createPortal(trigger, portalContainer ?? document.body);
}

const DropdownMenuTrigger = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Trigger>
>((props, forwardedRef) => {
  const { triggerRef } = React.useContext(DropdownMenuOutsideGuardContext);
  const mergedRef = React.useCallback(
    (node: React.ComponentRef<typeof DropdownMenuPrimitive.Trigger> | null) => {
      triggerRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef, triggerRef],
  );
  return <DropdownMenuPrimitive.Trigger ref={mergedRef} {...props} />;
});
DropdownMenuTrigger.displayName = DropdownMenuPrimitive.Trigger.displayName;

const DropdownMenuGroup = DropdownMenuPrimitive.Group;

const DropdownMenuPortal = DropdownMenuPrimitive.Portal;

const DropdownMenuSub = DropdownMenuPrimitive.Sub;

const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup;

const DropdownMenuSubTrigger = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> & {
    inset?: boolean;
  }
>(({ className, inset, children, ...props }, ref) => {
  const row = useRowHighlight(className);
  return (
    <DropdownMenuPrimitive.SubTrigger
      ref={ref}
      {...row.attrs}
      className={cn(
        ROW_BASE,
        row.weight,
        'cursor-default px-2',
        row.fill && `${row.fill} data-[state=open]:bg-sidebar-item-hover`,
        inset && 'pl-8',
        className,
      )}
      {...props}
    >
      {withMenuLabels(children)}
    </DropdownMenuPrimitive.SubTrigger>
  );
});
DropdownMenuSubTrigger.displayName = DropdownMenuPrimitive.SubTrigger.displayName;

const DropdownMenuSubContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent> & PanelHighlightProps
>(({ className, style, hoverHighlight = true, children, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.SubContent
      ref={useMenuPanel(ref, { highlight: hoverHighlight })}
      {...{ [MENU_PANEL_ATTR]: '' }}
      className={cn(
        'relative z-dropdown min-w-[8rem] overflow-hidden rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1 text-[var(--cmd-palette-item-text)] shadow-[shadow:var(--shadow-menu)] origin-[var(--radix-dropdown-menu-content-transform-origin)] data-[state=open]:animate-float-in data-[state=closed]:animate-float-out',
        className,
      )}
      {...props}
      style={{ ...WINDOW_NO_DRAG_STYLE, ...style }}
    >
      <MenuHighlightContext.Provider value={hoverHighlight}>
        {hoverHighlight && <MenuHighlightLayer />}
        {children}
      </MenuHighlightContext.Provider>
    </DropdownMenuPrimitive.SubContent>
  </DropdownMenuPrimitive.Portal>
));
DropdownMenuSubContent.displayName = DropdownMenuPrimitive.SubContent.displayName;

const DropdownMenuContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> & PanelHighlightProps & {
    portalContainer?: HTMLElement | null;
  }
>(
  (
    {
      className,
      style,
      sideOffset = 4,
      hoverHighlight = true,
      children,
      portalContainer,
      onPointerDownOutside,
      onFocusOutside,
      onInteractOutside,
      onCloseAutoFocus,
      ...props
    },
    ref,
  ) => {
    const outsideGuard = React.useContext(DropdownMenuOutsideGuardContext);
    const contentElRef = React.useRef<HTMLDivElement | null>(null);
    const interactedOutsideRef = React.useRef(false);
    const wasOpenRef = React.useRef(outsideGuard.open);
    if (outsideGuard.open && !wasOpenRef.current) {
      interactedOutsideRef.current = false;
      outsideGuard.selectingItemRef.current = false;
    }
    wasOpenRef.current = outsideGuard.open;
    const menuPanelRef = useMenuPanel(ref, { highlight: hoverHighlight });
    const mergedRef = React.useCallback(
      (node: HTMLDivElement | null) => {
        contentElRef.current = node;
        menuPanelRef(node);
      },
      [menuPanelRef],
    );

    const callbacksRef = React.useRef({ onPointerDownOutside, onInteractOutside });
    callbacksRef.current = { onPointerDownOutside, onInteractOutside };

    React.useEffect(() => {
      if (!outsideGuard.open || !outsideGuard.blockOutsideClick) return;
      const isInsideMenuOrTrigger = (target: EventTarget | null): boolean => {
        if (!(target instanceof Node)) return false;
        const content = contentElRef.current;
        if (content?.contains(target)) return true;
        if (target instanceof Element && target.closest('[data-radix-menu-content]')) return true;
        const trigger = outsideGuard.triggerRef.current;
        if (trigger?.contains(target)) return true;
        const labelledBy = content?.getAttribute('aria-labelledby');
        if (labelledBy) {
          const labelledTrigger = document.getElementById(labelledBy);
          if (labelledTrigger?.contains(target)) return true;
        }
        return false;
      };

      const dispatchOutsideDismiss = (originalEvent: PointerEvent | MouseEvent): boolean => {
        const customEvent = new CustomEvent('dismissableLayer.pointerDownOutside', {
          bubbles: false,
          cancelable: true,
          detail: { originalEvent },
        }) as unknown as Parameters<NonNullable<typeof onPointerDownOutside>>[0];
        callbacksRef.current.onPointerDownOutside?.(customEvent);
        callbacksRef.current.onInteractOutside?.(customEvent);
        if (customEvent.defaultPrevented) return false;
        outsideGuard.close();
        return true;
      };

      const onDocumentPointerDown = (event: PointerEvent) => {
        if (isInsideMenuOrTrigger(event.target)) return;
        const isContextClick = event.button === 2 || (event.button === 0 && event.ctrlKey);
        if (isContextClick) {
          interactedOutsideRef.current = true;
          outsideGuard.close();
          return;
        }
        if (!dispatchOutsideDismiss(event)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        armOutsideClickSwallow(event.target);
      };

      document.addEventListener('pointerdown', onDocumentPointerDown, true);
      return () => {
        document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      };
    }, [outsideGuard]);

    return (
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          ref={mergedRef}
          {...{ [MENU_PANEL_ATTR]: '' }}
          sideOffset={sideOffset}
          inert={!outsideGuard.open}
          onCloseAutoFocus={(event) => {
            const interactedOutside = interactedOutsideRef.current;
            interactedOutsideRef.current = false;
            outsideGuard.selectingItemRef.current = false;
            onCloseAutoFocus?.(event);
            if (
              !interactedOutside &&
              !event.defaultPrevented &&
              deferMenuFocusToConfirmation(outsideGuard.triggerRef.current)
            ) {
              event.preventDefault();
            }
          }}
          onPointerDownOutside={(event) => {
            onPointerDownOutside?.(event);
            const { button, ctrlKey, target } = event.detail.originalEvent;
            if (
              outsideGuard.blockOutsideClick &&
              button === 0 &&
              !ctrlKey &&
              target instanceof Node &&
              outsideGuard.triggerRef.current?.contains(target)
            ) {
              event.preventDefault();
            }
          }}
          onFocusOutside={(event) => {
            onFocusOutside?.(event);
            if (outsideGuard.blockOutsideClick) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            onInteractOutside?.(event);
            if (!event.defaultPrevented) {
              const originalEvent = event.detail.originalEvent;
              if (
                !('button' in originalEvent) &&
                (!outsideGuard.open || outsideGuard.selectingItemRef.current)
              ) return;
              const isRightClick =
                'button' in originalEvent &&
                (originalEvent.button === 2 || (originalEvent.button === 0 && originalEvent.ctrlKey === true));
              if (!outsideGuard.modal || isRightClick) {
                interactedOutsideRef.current = true;
              }
            }
          }}
          className={cn(
            'relative z-dropdown min-w-[8rem] overflow-hidden rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1 text-[var(--cmd-palette-item-text)] shadow-[shadow:var(--shadow-menu)]',
            'origin-[var(--radix-dropdown-menu-content-transform-origin)] data-[state=open]:animate-float-in data-[state=closed]:animate-float-out',
            className,
          )}
          {...props}
          style={{ ...WINDOW_NO_DRAG_STYLE, ...style }}
        >
          <MenuHighlightContext.Provider value={hoverHighlight}>
            {hoverHighlight && <MenuHighlightLayer />}
            {children}
          </MenuHighlightContext.Provider>
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    );
  },
);
DropdownMenuContent.displayName = DropdownMenuPrimitive.Content.displayName;

const DropdownMenuItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> & {
    inset?: boolean;
    variant?: 'default' | 'danger';
  }
>(({ className, inset, variant = 'default', asChild, children, onSelect, ...props }, ref) => {
  const row = useRowHighlight(className);
  const handleSelect = useMenuItemSelect(onSelect);
  return (
    <DropdownMenuPrimitive.Item
      ref={ref}
      {...row.attrs}
      className={cn(
        ROW_BASE,
        row.weight,
        'cursor-pointer px-2',
        row.fill,
        variant === 'danger' && MENU_DANGER_TEXT,
        inset && 'pl-8',
        className,
      )}
      asChild={asChild}
      onSelect={handleSelect}
      {...props}
    >
      {asChild ? children : withMenuLabels(children)}
    </DropdownMenuPrimitive.Item>
  );
});
DropdownMenuItem.displayName = DropdownMenuPrimitive.Item.displayName;

const DropdownMenuCheckboxItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem> & {
    indicator?: 'start' | 'none';
  }
>(({ className, children, checked, indicator = 'start', onSelect, ...props }, ref) => {
  const row = useRowHighlight(className);
  const handleSelect = useMenuItemSelect(onSelect);
  return (
    <DropdownMenuPrimitive.CheckboxItem
      ref={ref}
      {...row.attrs}
      className={cn(ROW_BASE, row.weight, 'cursor-default pr-2', indicator === 'start' ? 'pl-8' : 'pl-2', row.fill, className)}
      checked={checked}
      onSelect={handleSelect}
      {...props}
    >
      {indicator === 'start' && (
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <svg
            width="15"
            height="15"
            viewBox="0 0 15 15"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M11.4669 3.72684C11.7558 3.91574 11.8369 4.30308 11.648 4.59198L7.39799 11.092C7.29783 11.2452 7.13556 11.3467 6.95402 11.3699C6.77247 11.3931 6.58989 11.3354 6.45446 11.2124L3.70446 8.71241C3.44905 8.48022 3.43023 8.08494 3.66242 7.82953C3.89461 7.57412 4.28989 7.5553 4.5453 7.78749L6.75292 9.79441L10.6018 3.90792C10.7907 3.61902 11.178 3.53795 11.4669 3.72684Z"
              fill="currentColor"
              fillRule="evenodd"
              clipRule="evenodd"
            />
          </svg>
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      )}
      {withMenuLabels(children)}
    </DropdownMenuPrimitive.CheckboxItem>
  );
});
DropdownMenuCheckboxItem.displayName = DropdownMenuPrimitive.CheckboxItem.displayName;

const DropdownMenuRadioItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.RadioItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>
>(({ className, children, onSelect, ...props }, ref) => {
  const row = useRowHighlight(className);
  const handleSelect = useMenuItemSelect(onSelect);
  return (
    <DropdownMenuPrimitive.RadioItem
      ref={ref}
      {...row.attrs}
      className={cn(ROW_BASE, row.weight, 'cursor-default pl-8 pr-2', row.fill, className)}
      onSelect={handleSelect}
      {...props}
    >
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <svg
            width="15"
            height="15"
            viewBox="0 0 15 15"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M7.49991 0.876953C3.84222 0.876953 0.877075 3.8421 0.877075 7.49979C0.877075 11.1575 3.84222 14.123 7.49991 14.123C11.1576 14.123 14.1227 11.1575 14.1227 7.49979C14.1227 3.8421 11.1576 0.876953 7.49991 0.876953ZM7.49991 1.82695C10.6329 1.82695 13.1727 4.3668 13.1727 7.49979C13.1727 10.6328 10.6329 13.173 7.49991 13.173C4.36692 13.173 1.82708 10.6328 1.82708 7.49979C1.82708 4.3668 4.36692 1.82695 7.49991 1.82695ZM7.49991 4.37695C5.77492 4.37695 4.37708 5.77479 4.37708 7.49979C4.37708 9.22479 5.77492 10.623 7.49991 10.623C9.22491 10.623 10.6227 9.22479 10.6227 7.49979C10.6227 5.77479 9.22491 4.37695 7.49991 4.37695Z"
              fill="currentColor"
              fillRule="evenodd"
              clipRule="evenodd"
            />
          </svg>
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {withMenuLabels(children)}
    </DropdownMenuPrimitive.RadioItem>
  );
});
DropdownMenuRadioItem.displayName = DropdownMenuPrimitive.RadioItem.displayName;

const DropdownMenuLabel = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & {
    inset?: boolean;
  }
>(({ className, inset, ...props }, ref) => (
  <DropdownMenuPrimitive.Label
    ref={ref}
    className={cn(
      'px-2 py-1.5 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta)]',
      inset && 'pl-8',
      className,
    )}
    {...props}
  />
));
DropdownMenuLabel.displayName = DropdownMenuPrimitive.Label.displayName;

const DropdownMenuSeparator = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Separator
    ref={ref}
    className={cn('-mx-1 my-1 h-px bg-[var(--cmd-palette-border)]', className)}
    {...props}
  />
));
DropdownMenuSeparator.displayName = DropdownMenuPrimitive.Separator.displayName;

function DropdownMenuShortcut({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        'ml-auto pl-4 text-12 font-normal leading-[1.33] tracking-widest text-[var(--cmd-palette-item-meta)]',
        className,
      )}
      {...props}
    />
  );
}
DropdownMenuShortcut.displayName = 'DropdownMenuShortcut';

export {
  DropdownMenu,
  DropdownMenuFixedAnchor,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuRadioGroup,
};
