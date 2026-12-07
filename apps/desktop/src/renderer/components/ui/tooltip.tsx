/**
 * Tooltip — shadcn/ui new-york 风格封装，基于 @radix-ui/react-tooltip。
 *
 * 用途：F-PJ-7 — Project 名 / Session 标题 / Toggle 按钮 hover 后显示完整路径或标题。
 *
 * 规格（prod_spec ccagent-projects-sidebar V1.7 F-PJ-7）：
 *   - delayDuration 500ms
 *   - 圆角 12（项目"非交互容器"统一规格）
 *   - 字号 13 / JetBrains Mono（用于路径展示）
 *   - 跨平台一致：用 Radix 而非原生 title，避免浏览器/系统差异
 *
 * 用法：
 *   <Tooltip.Provider>            // 顶层包裹一次
 *     <Tooltip.Root>
 *       <Tooltip.Trigger asChild>...</Tooltip.Trigger>
 *       <Tooltip.Content>...</Tooltip.Content>
 *     </Tooltip.Root>
 *   </Tooltip.Provider>
 */

import * as React from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';

import { cn } from '@/lib/utils';

interface TooltipProviderConfig {
  delayDuration: number;
  skipDelayDuration: number;
  disableHoverableContent: boolean;
}

const DEFAULT_DELAY_DURATION = 500;
const DEFAULT_SKIP_DELAY_DURATION = 200;
const DEFAULT_DISABLE_HOVERABLE_CONTENT = true;

const TooltipProviderConfigContext = React.createContext<TooltipProviderConfig | null>(null);

// 全局默认 delayDuration（F-PJ-7 规格 500ms）—— 调用方可在 Provider 上覆盖
// disableHoverableContent=true:鼠标离开 trigger 立即关闭,不允许移到 tip 内容
// 上"接住"它继续保持打开。我们所有 Tip 用法都是纯文本 label,没有需要 hover
// 交互的内容(链接 / 按钮),关掉这个对可访问性零成本,而开着会让用户感觉
// "tip 在按钮已经移开后还赖在屏幕上" —— 多次验收反馈的视觉延迟根因。
const TooltipProvider = ({
  delayDuration = DEFAULT_DELAY_DURATION,
  skipDelayDuration = DEFAULT_SKIP_DELAY_DURATION,
  disableHoverableContent = DEFAULT_DISABLE_HOVERABLE_CONTENT,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>) => {
  React.useEffect(() => {
    trackInputModality();
  }, []);
  const config = React.useMemo<TooltipProviderConfig>(
    () => ({ delayDuration, skipDelayDuration, disableHoverableContent }),
    [delayDuration, skipDelayDuration, disableHoverableContent],
  );
  return (
    <TooltipProviderConfigContext.Provider value={config}>
      <TooltipPrimitive.Provider
        delayDuration={delayDuration}
        skipDelayDuration={skipDelayDuration}
        disableHoverableContent={disableHoverableContent}
        {...props}
      >
        {children}
      </TooltipPrimitive.Provider>
    </TooltipProviderConfigContext.Provider>
  );
};

// 受控 open（行级 hover 浮层、按住展示等）的关闭全靠调用方复位,而 Radix 只在
// trigger 收到 pointerleave / 失焦 / 点击时请求关闭。切到别的窗口后指针事件断在
// 那边,trigger 收不到 leave,浮层就僵在屏幕上;窗口失活时替它请求一次关闭。
// 未受控的浮层仍完全交给 Radix,行为不变。
//
// 这条关闭不经过 Radix 自己的 setOpen,所以 Provider 的 skipDelay 计时不会被重置:
// 同一 Provider 下的下一次悬停会立即弹出、不再等 delayDuration。受控浮层本来就靠
// 调用方改 open 关闭(点击 / Esc / 外部状态),这里不额外模拟 pointerleave 去驱动
// Radix 的状态机。
// Share one window blur + document visibilitychange listener across every
// controlled TooltipRoot instead of attaching 2 DOM listeners per list row.
const controlledTooltipDismissers = new Set<() => void>();
let dismissListenersAttached = false;

function handleTooltipWindowBlur() {
  controlledTooltipDismissers.forEach((dismiss) => dismiss());
}

function handleTooltipVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    controlledTooltipDismissers.forEach((dismiss) => dismiss());
  }
}

function registerControlledTooltipDismiss(dismiss: () => void): () => void {
  controlledTooltipDismissers.add(dismiss);
  if (!dismissListenersAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
    dismissListenersAttached = true;
    window.addEventListener('blur', handleTooltipWindowBlur);
    document.addEventListener('visibilitychange', handleTooltipVisibilityChange);
  }
  return () => {
    controlledTooltipDismissers.delete(dismiss);
    if (controlledTooltipDismissers.size === 0 && dismissListenersAttached) {
      dismissListenersAttached = false;
      window.removeEventListener('blur', handleTooltipWindowBlur);
      document.removeEventListener('visibilitychange', handleTooltipVisibilityChange);
    }
  };
}

function TooltipRoot({
  open,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>) {
  const controlled = open !== undefined;
  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  React.useEffect(() => {
    if (!controlled) return undefined;
    return registerControlledTooltipDismiss(() => onOpenChangeRef.current?.(false));
  }, [controlled]);
  return <TooltipPrimitive.Root {...props} open={open} onOpenChange={onOpenChange} />;
}
const TooltipTrigger = TooltipPrimitive.Trigger;

const BASE_TOOLTIP_CONTENT_CLASS =
  // F-PJ-7 视觉规格：12px 圆角 / 13px 文本 / 8px×10px 内边距
  // select-none:tooltip 是 hover 提示 chrome,role="tooltip" 不在
  // globals.css 的全局禁选名单里,不加会让全 app 提示文字可被划选。
  'z-tooltip select-none rounded-xl px-2.5 py-1.5 text-13 leading-snug shadow-[shadow:var(--shadow-menu)] ' +
  // Cindy tooltip 两模式都是深底白字；Board 浅描边叠在深底上会看成一圈白边。
  'border border-transparent bg-[var(--tooltip-bg)] text-[var(--tooltip-text)] ' +
  'max-w-[420px] break-all ' + // 长路径允许任意位置截断换行
  // 入场/出场动画:tooltip 是信息不是对象,入场纯 opacity 不缩放,
  // 退场走轻浮层统一的 float-out(--motion-instant)。
  // 注意 Radix Tooltip 的 data-state 是 delayed-open / instant-open /
  // closed(没有 "open"),所以入场直接挂 mount 动画,closed 态靠更高
  // 特异性的规则覆盖成退场动画。
  'animate-fade-in data-[state=closed]:animate-float-out';

const MONO_TOOLTIP_CONTENT_CLASS = `${BASE_TOOLTIP_CONTENT_CLASS} font-mono`;

const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content> & {
    /** 内容字体：mono 用于路径展示（F-PJ-7），sans 用于普通文本（默认） */
    variant?: 'sans' | 'mono';
  }
>(({ className, side = 'top', sideOffset = 6, variant = 'sans', ...props }, ref) => {
  const baseClass = variant === 'mono' ? MONO_TOOLTIP_CONTENT_CLASS : BASE_TOOLTIP_CONTENT_CLASS;
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={ref}
        side={side}
        sideOffset={sideOffset}
        className={className ? cn(baseClass, className) : baseClass}
        {...props}
      />
    </TooltipPrimitive.Portal>
  );
});
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export const Tooltip = {
  Provider: TooltipProvider,
  Root: TooltipRoot,
  Trigger: TooltipTrigger,
  Content: TooltipContent,
};

// Radix 不只在 hover 时打开提示，trigger 获得焦点也会打开。菜单 / 弹层关闭会把焦点
// 还给触发按钮——用鼠标点空白关掉也一样——指针早已不在按钮上，提示却冒出来，而且没有
// pointerleave / blur 能再把它收掉（会话标题栏「更多操作」就是这么复现的）。
// 用最近一次输入模态判断这次焦点是不是键盘来的：指针交互之后的焦点不弹，键盘焦点照旧。
// 初值保持原有行为：应用启动后还没有任何输入时，程序化焦点仍然可以弹提示。
let focusOpenWanted = true;
let inputModalityTracked = false;
function trackInputModality() {
  if (inputModalityTracked || typeof document === 'undefined') return;
  inputModalityTracked = true;
  document.addEventListener(
    'pointerdown',
    () => {
      focusOpenWanted = false;
    },
    true,
  );
  document.addEventListener(
    'keydown',
    () => {
      focusOpenWanted = true;
    },
    true,
  );
}

// ── <Tip> ───────────────────────────────────────────────────────────────────
// 一行包装,替代浏览器原生 title 属性。有外层 Tooltip.Provider 时直接复用它（按
// TooltipRoot 的 delayDuration 覆盖单条延迟）；无外层 Provider 时自动补一层兜底,
// 任何位置都能直接用。
//
// 用法:
//   <Tip text="提示文案"><button>...</button></Tip>
//   <Tip text={longPath} mono><span>...</span></Tip>          // 长路径用 mono 字体
//   <Tip text="..." side="bottom" delay={200}>...</Tip>      // 自定义方位/延迟
//   <Tip text={maybeNull}>...</Tip>                          // text 为空时直接渲染 children,不挂 tooltip
//   <Tip text="..." forceOpen>...</Tip>                       // 由调用方强制展示
//   <Tip text="..." controlledOpen={false}>...</Tip>          // 由调用方强制关闭
//
// children 必须是单个能接受 ref + onMouseEnter/Leave 等事件的元素(button / a / div / span / 自定义 forwardRef 组件)。
// 普通文本节点请先包一层 <span>。
//
// ── 复合 trigger 场景 ──
// 用在其他 asChild Trigger(Popover / Dropdown 等)内部时,把 Tip 当作 children 传入即可:
//   <PopoverTrigger asChild>
//     <Tip text="..."><button>...</button></Tip>
//   </PopoverTrigger>
// Tip 是 forwardRef + 透传 props,会把外层 Trigger 注入的 ref/事件正确合并给 button。

export interface TipProps {
  /** 提示文案;为 null/undefined/空字符串时直接渲染 children,不挂 tooltip */
  text: React.ReactNode | null | undefined;
  /** 可选快捷键提示（通常来自 useAppShortcutDisplay，自动跟随平台与用户改绑，空串时不显示）。 */
  shortcut?: string;
  children: React.ReactElement;
  /** 字体:mono 用于路径/命令展示;sans 默认 */
  mono?: boolean;
  /** 弹出方位,默认 top */
  side?: 'top' | 'right' | 'bottom' | 'left';
  /** 延迟显示(ms),默认沿用 Provider 的 500 */
  delay?: number;
  /** 强制禁用,等价于 text 为空 */
  disabled?: boolean;
  /** 强制展示,用于按住、拖拽等不会触发默认 hover 的状态 */
  forceOpen?: boolean;
  /** 受控开关。提供时优先于 forceOpen,用于需要明确关闭 tooltip 的拖拽态。 */
  controlledOpen?: boolean;
  /** 受控开关的关闭请求(点别处 / Esc / 窗口失活);受控调用方必须据此复位,否则浮层关不掉。 */
  onOpenChange?: (open: boolean) => void;
  /** Discard hover requests while temporarily controlled (e.g. recording). */
  resetHoverOnControlChange?: boolean;
  /** 自定义 Content 样式(覆盖默认宽度等) */
  contentClassName?: string;
  /** Let a containing surface handle Escape while this Tip is the topmost layer. */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
}

/** Tooltip 内部统一快捷键键帽：沿用 DESIGN.md §14.6（4px 键帽 + --tooltip-text 混色，无新增 token）。 */
export function TooltipShortcutKbd({ shortcut }: { shortcut?: string }) {
  if (!shortcut) return null;
  return (
    <kbd
      aria-hidden="true"
      className="shrink-0 rounded-[4px] bg-[color-mix(in_srgb,var(--tooltip-text)_14%,transparent)] px-1 py-px font-mono text-11 font-normal leading-none text-[color-mix(in_srgb,var(--tooltip-text)_78%,transparent)]"
    >
      {shortcut}
    </kbd>
  );
}

// 注意:不写出 React.HTMLAttributes 的具体类型,因为外层 Trigger(Popover/Dropdown 等)
// 注入的 props 形态各异——用 ...rest 直接转发即可,Radix 的 Slot 会正确合并。
// ref 类型用 unknown:外层 Trigger 可能是任何元素(button/span/img 等),Tip 不该限定。
export const Tip = React.forwardRef<unknown, TipProps>(function Tip(props, forwardedRef) {
  const {
    text,
    shortcut,
    children,
    mono,
    side = 'top',
    delay,
    disabled,
    forceOpen,
    controlledOpen,
    onOpenChange,
    resetHoverOnControlChange = false,
    contentClassName,
    onEscapeKeyDown,
    ...rest
  } = props;
  const { onFocus: callerOnFocus, ...triggerProps } = rest as React.HTMLAttributes<HTMLElement>;
  const isEmpty =
    disabled ||
    text === null ||
    text === undefined ||
    (typeof text === 'string' && text.length === 0);

  // Radix Tooltip 要求 open 在整个生命周期里要么一直受控、要么一直非受控,来回切换
  // 会抛 "changing from uncontrolled to controlled"。调用方常按状态临时受控(拖拽、
  // 录音精修中),之后又交回 hover 驱动 —— 只要调用方**声明了**受控意图(传了
  // controlledOpen / forceOpen 这两个 prop,哪怕当前值是 undefined),就从挂载起
  // 走受控路径,交回时用本地 hover 状态模拟非受控行为。
  const requestedOpen = controlledOpen ?? (forceOpen ? true : undefined);
  const [hoverOpen, setHoverOpen] = React.useState(false);
  const controlledRef = React.useRef(
    'controlledOpen' in props || 'forceOpen' in props || requestedOpen !== undefined,
  );
  if (requestedOpen !== undefined) controlledRef.current = true;
  const open = requestedOpen ?? (controlledRef.current ? hoverOpen : undefined);
  // Defer mounting TooltipContent (Portal + Presence) until this tooltip has
  // opened at least once, avoiding portal/presence work on unhovered lists while
  // preserving Radix exit animations once opened and never remounting children.
  const [contentMounted, setContentMounted] = React.useState(() => open === true);
  React.useLayoutEffect(() => {
    if (resetHoverOnControlChange && requestedOpen !== undefined) setHoverOpen(false);
    if (open === true) setContentMounted(true);
  }, [resetHoverOnControlChange, requestedOpen, open]);

  const parentProvider = React.useContext(TooltipProviderConfigContext);
  const effectiveDelay = delay ?? DEFAULT_DELAY_DURATION;
  // Reuse any compatible ancestor Provider regardless of per-Tip `delay`, passing
  // `delayDuration` directly to TooltipRoot so dynamic `delay` prop updates never
  // flip JSX tree shape or remount `children`.
  const hasCompatibleParentProvider =
    parentProvider !== null &&
    parentProvider.skipDelayDuration === DEFAULT_SKIP_DELAY_DURATION;

  const callbackStateRef = React.useRef({
    resetHoverOnControlChange,
    requestedOpen,
    onOpenChange,
    callerOnFocus,
  });
  callbackStateRef.current.resetHoverOnControlChange = resetHoverOnControlChange;
  callbackStateRef.current.requestedOpen = requestedOpen;
  callbackStateRef.current.onOpenChange = onOpenChange;
  callbackStateRef.current.callerOnFocus = callerOnFocus;

  const handleOpenChange = React.useCallback((next: boolean) => {
    if (next) setContentMounted(true);
    const {
      resetHoverOnControlChange: resetOnChange,
      requestedOpen: currentRequestedOpen,
      onOpenChange: notifyOpenChange,
    } = callbackStateRef.current;
    // A hover callback during forced display must not reopen a different
    // label when control returns to the pointer after recording stops.
    setHoverOpen(resetOnChange && currentRequestedOpen !== undefined ? false : next);
    // 只回灌关闭请求。开关状态该由调用方自己的谓词决定,Radix 的打开请求写回去
    // 会绕过它们(例如行内动作按钮上禁止弹行级浮层)。
    if (!next) notifyOpenChange?.(false);
  }, []);

  const handleFocus = React.useCallback((event: React.FocusEvent<HTMLButtonElement>) => {
    callbackStateRef.current.callerOnFocus?.(event);
    if (!event.defaultPrevented && !focusOpenWanted) event.preventDefault();
  }, []);

  // 没有 tooltip 内容时,Tip 仍要保持"透明传递":把外层 props/ref 直接合并到 children,
  // 避免在复合 trigger 里成为 ref/事件断点。React 18 的 cloneElement 类型签名不接受 ref
  // 在 props 字面量里,需要用 ref 字段单独传。这里用类型断言把它当成附加属性透传。
  if (isEmpty) {
    return React.cloneElement(children, {
      ...rest,
      ref: forwardedRef,
    } as Partial<unknown>);
  }

  const shouldRenderContent = contentMounted || open === true;
  const rootTree = (
    <TooltipRoot
      open={open}
      onOpenChange={handleOpenChange}
      delayDuration={effectiveDelay}
      disableHoverableContent={DEFAULT_DISABLE_HOVERABLE_CONTENT}
    >
      <TooltipTrigger
        asChild
        ref={forwardedRef as React.Ref<HTMLButtonElement>}
        {...triggerProps}
        // 指针交互带来的焦点（含菜单关闭后的焦点回收）不弹提示；键盘焦点照旧。
        onFocus={handleFocus}
      >
        {children}
      </TooltipTrigger>
      {shouldRenderContent ? (
        <TooltipContent
          side={side}
          variant={mono ? 'mono' : 'sans'}
          className={contentClassName}
          onEscapeKeyDown={onEscapeKeyDown}
        >
          {shortcut ? (
            <span className="inline-flex items-center gap-1.5">
              <span>{text}</span>
              <TooltipShortcutKbd shortcut={shortcut} />
            </span>
          ) : (
            text
          )}
        </TooltipContent>
      ) : null}
    </TooltipRoot>
  );

  if (hasCompatibleParentProvider) {
    return rootTree;
  }

  return <TooltipProvider delayDuration={effectiveDelay}>{rootTree}</TooltipProvider>;
});
Tip.displayName = 'Tip';
