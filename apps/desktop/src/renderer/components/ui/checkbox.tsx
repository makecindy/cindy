import * as React from 'react';
import { Check } from 'lucide-react';

import { cn } from '@/lib/utils';

export type CheckCircleSize = 16 | 20;

export function CheckCircleMark({
  checked,
  size,
  className,
}: {
  checked: boolean;
  size: CheckCircleSize;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      data-check-circle-mark=""
      data-checked={checked ? 'true' : 'false'}
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full transition-colors',
        size === 20 ? 'size-5' : 'size-4 border',
        checked
          ? cn(
              'bg-[var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)]',
              size === 16 && 'border-[var(--accent-cta-bg-pure)]',
            )
          : size === 20
            ? 'border border-[var(--border-default)] bg-transparent'
            : 'border-[var(--text-tertiary)] bg-transparent',
        className,
      )}
    >
      {checked ? <Check size={size === 20 ? 12 : 11} strokeWidth={2.5} aria-hidden /> : null}
    </span>
  );
}

type CheckboxBaseProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'>;

export type CheckboxProps = CheckboxBaseProps &
  (
    | {
        shape?: 'square';
        size?: never;
        indeterminate?: boolean;
      }
    | {
        shape: 'circle';
        size?: CheckCircleSize;
        checked: boolean;
        indeterminate?: never;
      }
  );

const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ className, indeterminate = false, onChange, shape = 'square', size = 20, ...props }, forwardedRef) => {
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    React.useLayoutEffect(() => {
      if (innerRef.current) innerRef.current.indeterminate = indeterminate;
    });
    const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      onChange?.(event);
      event.currentTarget.indeterminate = indeterminate;
    };
    const setRef = React.useCallback((node: HTMLInputElement | null) => {
      innerRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    }, [forwardedRef]);
    if (shape === 'circle') {
      return (
        <span className={cn('relative inline-flex shrink-0', className)}>
          <input
            ref={setRef}
            type="checkbox"
            className={cn(
              'peer absolute inset-0 m-0 size-full cursor-pointer appearance-none rounded-full',
              'outline-none disabled:cursor-not-allowed',
            )}
            {...props}
            onChange={handleChange}
          />
          <CheckCircleMark
            checked={props.checked === true}
            size={size}
            className={cn(
              'pointer-events-none peer-disabled:opacity-60',
              'peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--focus-ring)]',
              size === 20 && !props.checked && 'peer-enabled:peer-hover:border-[var(--text-secondary)]',
            )}
          />
        </span>
      );
    }
    return (
      <input
        ref={setRef}
        type="checkbox"
        data-theme-decor="checkboxCheck"
        aria-checked={indeterminate ? 'mixed' : undefined}
        className={cn(
          'cindy-checkbox size-4 shrink-0 cursor-pointer accent-[var(--text-primary)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-1',
          'disabled:cursor-not-allowed disabled:opacity-60',
          className,
        )}
        {...props}
        onChange={handleChange}
      />
    );
  },
);
Checkbox.displayName = 'Checkbox';

export { Checkbox };
