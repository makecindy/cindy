import { useNativeSurfaceOccluder } from '@/lib/nativeSurfaceOcclusion';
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
  'z-tooltip select-none rounded-xl px-2.5 py-1.5 text-13 leading-snug shadow-[shadow:var(--shadow-menu)] ' +
  'border border-transparent bg-[var(--tooltip-bg)] text-[var(--tooltip-text)] ' +
  'max-w-[420px] break-all ' +
  'animate-fade-in data-[state=closed]:animate-float-out';

const MONO_TOOLTIP_CONTENT_CLASS = `${BASE_TOOLTIP_CONTENT_CLASS} font-mono`;

const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content> & {
    variant?: 'sans' | 'mono';
  }
>(({ className, side = 'top', sideOffset = 6, variant = 'sans', ...props }, ref) => {
  const occluderRef = useNativeSurfaceOccluder('local', ref);
  const baseClass = variant === 'mono' ? MONO_TOOLTIP_CONTENT_CLASS : BASE_TOOLTIP_CONTENT_CLASS;
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={occluderRef}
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

export interface TipProps {
  text: React.ReactNode | null | undefined;
  shortcut?: string;
  children: React.ReactElement;
  mono?: boolean;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  delay?: number;
  disabled?: boolean;
  forceOpen?: boolean;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  resetHoverOnControlChange?: boolean;
  contentClassName?: string;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
}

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

export const Tip = React.forwardRef<unknown, TipProps>(function Tip(props, forwardedRef) {
  const {
    text,
    shortcut,
    children,
    mono,
    side = 'top',
    align,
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

  const requestedOpen = controlledOpen ?? (forceOpen ? true : undefined);
  const [hoverOpen, setHoverOpen] = React.useState(false);
  const controlledRef = React.useRef(
    'controlledOpen' in props || 'forceOpen' in props || requestedOpen !== undefined,
  );
  if (requestedOpen !== undefined) controlledRef.current = true;
  const open = requestedOpen ?? (controlledRef.current ? hoverOpen : undefined);
  const [contentMounted, setContentMounted] = React.useState(() => open === true);
  React.useLayoutEffect(() => {
    if (resetHoverOnControlChange && requestedOpen !== undefined) setHoverOpen(false);
    if (open === true) setContentMounted(true);
  }, [resetHoverOnControlChange, requestedOpen, open]);

  const parentProvider = React.useContext(TooltipProviderConfigContext);
  const effectiveDelay = delay ?? DEFAULT_DELAY_DURATION;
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
    setHoverOpen(resetOnChange && currentRequestedOpen !== undefined ? false : next);
    if (!next) notifyOpenChange?.(false);
  }, []);

  const handleFocus = React.useCallback((event: React.FocusEvent<HTMLButtonElement>) => {
    callbackStateRef.current.callerOnFocus?.(event);
    if (!event.defaultPrevented && !focusOpenWanted) event.preventDefault();
  }, []);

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
        onFocus={handleFocus}
      >
        {children}
      </TooltipTrigger>
      {shouldRenderContent ? (
        <TooltipContent
          side={side}
          align={align}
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
