import * as React from 'react';
import { LoaderCircle } from 'lucide-react';

import { cn } from '@/lib/utils';

export type SpinnerIconComponent = React.ComponentType<{
  size?: number | string;
  strokeWidth?: number | string;
  className?: string;
  'aria-hidden'?: React.AriaAttributes['aria-hidden'];
  focusable?: React.SVGAttributes<SVGElement>['focusable'];
}>;

export interface SpinnerProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'> {
  icon?: SpinnerIconComponent;
  size?: number | string;
  strokeWidth?: number | string;
  spinning?: boolean;
}

const Spinner = React.forwardRef<HTMLSpanElement, SpinnerProps>(function Spinner(
  {
    icon: Icon = LoaderCircle,
    size = 16,
    strokeWidth,
    spinning = true,
    className,
    ...props
  },
  ref,
) {
  return (
    <span
      ref={ref}
      className={cn(
        'inline-flex shrink-0 items-center justify-center',
        spinning && 'animate-spinner motion-reduce:animate-none',
        className,
      )}
      {...props}
    >
      <Icon size={size} strokeWidth={strokeWidth} aria-hidden="true" focusable="false" />
    </span>
  );
});

export { Spinner };
