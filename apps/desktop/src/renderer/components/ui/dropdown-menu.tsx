import * as React from 'react';
import { createPortal } from 'react-dom';
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';

import { cn } from '@/lib/utils';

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

// Menu text, weight, width reservation and the glide highlight live in menu-row.tsx
// (DESIGN §4 Select & Dropdown), shared with the composer panels that keep their own shell.
const ROW_BASE = `relative flex select-none items-center rounded-lg py-1.5 outline-none ${MENU_ROW_TEXT} ${MENU_ROW_MOTION} data-[disabled]:pointer-events-none data-[disabled]:opacity-50`;
// Per-row focus fill (the transitioned background-color above), used only when the
// panel's glide highlight is off or the caller styles its own highlight.
const ROW_FOCUS_FILL = 'focus:bg-sidebar-item-hover';

/** True inside a panel whose single glide highlight replaces per-row focus fills. */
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
  /** Shared glide highlight between rows (default on). Turn off to keep per-row focus fills. */
  hoverHighlight?: boolean;
};

type DropdownMenuOutsideGuardContextValue = {
  /** Whether the menu is currently open (Content stays mounted in React while Presence hides it). */
  open: boolean;
  /** True for default <DropdownMenu> (modal omitted): use Radix modal={false} + capture guard. */
  blockOutsideClick: boolean;
  close: () => void;
  triggerRef: React.MutableRefObject<HTMLElement | null>;
};

const DropdownMenuOutsideGuardContext = React.createContext<DropdownMenuOutsideGuardContextValue>({
  open: false,
  blockOutsideClick: false,
  close: () => {},
  triggerRef: { current: null },
});

/**
 * 消费同一外部点击手势的后续 mousedown / pointerup / mouseup / click（在 DropdownMenuContent
 * 卸载后依然生效，避免 pointerdown 关菜单后松手触发底层按钮的 onClick，长按超过任意时长同样不穿透）。
 * 手势持续期间保持拦截，收到 click / pointercancel / window blur / 下一次新 pointerdown 或
 * 松手后的下一宏任务即解除；若起始节点已卸载或事件落在新打开的菜单内也立即自愈解除。
 */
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
    // pointerup / mouseup 之后，浏览器在同一手势尾部派发 click；若拖离未产生 click 则在下一宏任务解除。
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
    // 按 UI Events 规范，同一次按下-松手生成的 click 目标必为 downTarget 与 upTarget 的最近公共祖先，
    // 因此必然与 downTarget 存在包含关系；互不相交的独立合成 click 不属于本次手势，直接解除并放行。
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
    // 新一轮按下立即解除旧手势吞噬，不拦截新的交互。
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

// 默认对 Radix 传 modal={false}，同时启用轻量 capture 阶段外部点击拦截：
// - Radix modal={true} 会在打开瞬间往 <head> 注入 RemoveScroll <style> 并给 document.body 写
//   继承属性 pointer-events:none，导致 Floating UI 测距与 FocusScope.autoFocusOnMount 连续
//   触发两次全文档样式重算（2k-4k 节点）与全文档重排；
// - 省略 modal 时使用非模态底层 + capture 拦截器消费关闭当次的外部 pointerdown/click，
//   既做到零全文档样式失效，又阻止外部点击穿透误触底层按钮；
// - 显式传 modal={false}（如悬停菜单）不加拦截；显式传 modal={true} 保持 Radix 原生模态。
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
      blockOutsideClick: modal === undefined,
      close,
      triggerRef,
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

/**
 * 视口坐标锚点：把 0x0 的 position:fixed 触发器 portal 到 document.body（或指定全屏宿主），
 * 避免外层滚动容器加 contain:layout 后改变 fixed 的包含块、导致右键菜单坐标偏移。
 */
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

// SubContent 必须走 Portal 挂到 body,不能作为父 Content 的 DOM 后代原地渲染。
// Radix 默认不给 SubContent 套 Portal,但我们的菜单 surface(共享默认与 MENU_CONTENT_CLASS
// 都是 bg-[var(--cmd-palette-bg)])在 CINDY 毛玻璃主题下会拿到 `backdrop-filter: blur`
// (globals.css 的 E4D 毛玻璃规则)。`backdrop-filter` 非 none 会让父 Content 成为
// fixed 定位后代的 containing block,于是子菜单的 Popper wrapper(position:fixed)不再
// 逃逸到外层 popper wrapper,而是被父 Content 的 `overflow-hidden` 裁掉 —— 表现为
// 「点了移动到项目/子菜单没反应」。Portal 到 body(无 filter、无 overflow 裁剪)可根治,
// 与 DropdownMenuContent 自身已 Portal 的做法一致。删除此 Portal 会让子菜单在毛玻璃
// 主题下重新消失。
const DropdownMenuSubContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent> & PanelHighlightProps
>(({ className, hoverHighlight = true, children, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.SubContent
      ref={useMenuPanel(ref, { highlight: hoverHighlight })}
      {...{ [MENU_PANEL_ATTR]: '' }}
      className={cn(
        'relative z-dropdown min-w-[8rem] overflow-hidden rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1 text-[var(--cmd-palette-item-text)] shadow-[shadow:var(--shadow-menu)] origin-[var(--radix-dropdown-menu-content-transform-origin)] data-[state=open]:animate-float-in data-[state=closed]:animate-float-out',
        className,
      )}
      {...props}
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
    /** Optional top-layer host, e.g. a menu above native fullscreen media. */
    portalContainer?: HTMLElement | null;
  }
>(
  (
    {
      className,
      sideOffset = 4,
      hoverHighlight = true,
      children,
      portalContainer,
      onPointerDownOutside,
      onFocusOutside,
      onInteractOutside,
      ...props
    },
    ref,
  ) => {
    const outsideGuard = React.useContext(DropdownMenuOutsideGuardContext);
    const contentElRef = React.useRef<HTMLDivElement | null>(null);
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

    const getContainingTrigger = React.useCallback(
      (target: EventTarget | null): HTMLElement | null => {
        if (!(target instanceof Node)) return null;
        const trigger = outsideGuard.triggerRef.current;
        if (trigger?.contains(target)) return trigger;
        const labelledBy = contentElRef.current?.getAttribute('aria-labelledby');
        if (labelledBy) {
          const labelledTrigger = document.getElementById(labelledBy);
          if (labelledTrigger?.contains(target)) return labelledTrigger;
        }
        return null;
      },
      [outsideGuard.triggerRef],
    );

    React.useEffect(() => {
      if (!outsideGuard.open || !outsideGuard.blockOutsideClick) return;
      const isInsideMenuOrTrigger = (target: EventTarget | null): boolean => {
        if (!(target instanceof Node)) return false;
        const content = contentElRef.current;
        if (content?.contains(target)) return true;
        // 含子菜单（DropdownMenuSubContent）与任意打开中的 Radix 菜单内容。
        if (target instanceof Element && target.closest('[data-radix-menu-content]')) return true;
        return getContainingTrigger(target) !== null;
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
        // 右键（含 macOS Ctrl+左键）允许关闭旧菜单并把 contextmenu 正常送达新目标，
        // 保持跨行/跨元素右键重定位右键菜单的交互流畅。
        const isContextClick = event.button === 2 || (event.button === 0 && event.ctrlKey);
        if (isContextClick) {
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
    }, [outsideGuard, getContainingTrigger]);

    return (
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          ref={mergedRef}
          {...{ [MENU_PANEL_ATTR]: '' }}
          sideOffset={sideOffset}
          onPointerDownOutside={(event) => {
            onPointerDownOutside?.(event);
            if (!outsideGuard.blockOutsideClick) return;
            const originalEvent = event.detail.originalEvent;
            const trigger = getContainingTrigger(originalEvent.target);
            const isPrimaryTriggerPress =
              trigger !== null &&
              !trigger.hasAttribute('data-disabled') &&
              !(trigger instanceof HTMLButtonElement && trigger.disabled) &&
              originalEvent.button === 0 &&
              !originalEvent.ctrlKey;
            // 默认菜单走 modal={false} + capture guard；关闭播放 animate-float-out 退场动画期间，
            // Radix Presence 仍保持 DismissableLayer 挂载。若此时左键点击触发器重开，Trigger 的
            // onPointerDown 会先切换 open=true，同一 pointerdown 随后冒泡到 document 时若不阻止
            // Radix 默认关闭，onDismiss() 会立刻把 open 撤销回 false（#15856）。
            // 退场期间或主按键点击启用态触发器（交由 Trigger.onPointerDown 切换）时阻止 onDismiss()。
            if (!outsideGuard.open || isPrimaryTriggerPress) {
              event.preventDefault();
            }
          }}
          onFocusOutside={(event) => {
            onFocusOutside?.(event);
            // 与 Radix MenuRootContentModal 对齐：默认菜单不因异步/程序化焦点回退（如上一个
            // 弹窗关闭后的 requestAnimationFrame(returnFocus)）而意外关闭。
            if (outsideGuard.blockOutsideClick) event.preventDefault();
          }}
          onInteractOutside={onInteractOutside}
          className={cn(
            'relative z-dropdown min-w-[8rem] overflow-hidden rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1 text-[var(--cmd-palette-item-text)] shadow-[shadow:var(--shadow-menu)]',
            'origin-[var(--radix-dropdown-menu-content-transform-origin)] data-[state=open]:animate-float-in data-[state=closed]:animate-float-out',
            className,
          )}
          {...props}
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
    /** Destructive action: the single menu danger red. */
    variant?: 'default' | 'danger';
  }
>(({ className, inset, variant = 'default', asChild, children, ...props }, ref) => {
  const row = useRowHighlight(className);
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
    /**
     * `start` (default): the shared leading check column. `none`: the row keeps the
     * checkbox semantics (menuitemcheckbox + aria-checked) while the caller draws its
     * own checked mark, e.g. an approved trailing slot (DESIGN.md §4 Select & Dropdown).
     */
    indicator?: 'start' | 'none';
  }
>(({ className, children, checked, indicator = 'start', ...props }, ref) => {
  const row = useRowHighlight(className);
  return (
    <DropdownMenuPrimitive.CheckboxItem
      ref={ref}
      {...row.attrs}
      className={cn(ROW_BASE, row.weight, 'cursor-default pr-2', indicator === 'start' ? 'pl-8' : 'pl-2', row.fill, className)}
      checked={checked}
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
>(({ className, children, ...props }, ref) => {
  const row = useRowHighlight(className);
  return (
    <DropdownMenuPrimitive.RadioItem
      ref={ref}
      {...row.attrs}
      className={cn(ROW_BASE, row.weight, 'cursor-default pl-8 pr-2', row.fill, className)}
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

// Separators use the Board divider --cmd-palette-border, the panel border colour.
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

// Shortcuts stay at 400 while their row turns 500, so the key hint never shifts.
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
