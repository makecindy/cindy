import { useNativeSurfaceOccluder } from '@/lib/nativeSurfaceOcclusion';
import * as React from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';

import { cn } from '@/lib/utils';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';

const Popover = PopoverPrimitive.Root;

const PopoverTrigger = PopoverPrimitive.Trigger;

const PopoverAnchor = PopoverPrimitive.Anchor;

const PopoverContent = React.forwardRef<
  React.ComponentRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & {
    portalContainer?: HTMLElement | null;
  }
>(({ className, style, align = 'center', sideOffset = 4, portalContainer, ...props }, ref) => (
  <PopoverPrimitive.Portal container={portalContainer ?? undefined}>
    <PopoverPrimitive.Content
      ref={useNativeSurfaceOccluder('local', ref)}
      align={align}
      sideOffset={sideOffset}
      className={cn(
        'z-dropdown w-72 rounded-xl border bg-popover p-4 text-popover-foreground shadow-[shadow:var(--shadow-menu)] outline-none',
        'origin-[var(--radix-popover-content-transform-origin)]',
        'data-[state=open]:animate-float-in data-[state=closed]:animate-float-out',
        className,
      )}
      {...props}
      style={{ ...WINDOW_NO_DRAG_STYLE, ...style }}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
