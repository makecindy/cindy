import * as React from 'react';
import { flushSync } from 'react-dom';
import * as SliderPrimitives from '@radix-ui/react-slider';

import { cn } from '@/lib/utils';
import './slider.css';

const Slider = React.forwardRef<
  React.ComponentRef<typeof SliderPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SliderPrimitives.Root> & {
    commitOnReturnToStart?: boolean;
    onValueCancel?: (restored: number[]) => void;
  }
>(
  (
    {
      className,
      'aria-label': label,
      'aria-labelledby': labelledBy,
      'aria-describedby': describedBy,
      'aria-valuetext': valueText,
      onPointerDown,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onValueChange,
      onValueCommit,
      onValueCancel,
      commitOnReturnToStart = false,
      value,
      defaultValue = [0],
      ...props
    },
    ref,
  ) => {
    const [internalValue, setInternalValue] = React.useState(defaultValue);
    const values = value ?? internalValue;
    const [pressed, setPressed] = React.useState(false);
    const gesture = React.useRef<{
      id: number;
      target: Element;
      before: number[];
      commitOnReturnToStart: boolean;
      returnedToStart: boolean;
    } | null>(null);
    const change = (next: number[]) => {
      setInternalValue(next);
      onValueChange?.(next);
    };
    const preview = (next: number[]) => {
      const current = gesture.current;
      if (!current?.commitOnReturnToStart) {
        change(next);
        return;
      }
      current.returnedToStart = next.every((pct, index) => pct === current.before[index]);
      flushSync(() => change(next));
    };
    const cancel = () => {
      const current = gesture.current;
      if (!current) return;
      gesture.current = null;
      setPressed(false);
      onValueCancel?.(current.before);
      change(current.before);
      if (current.target.hasPointerCapture(current.id))
        current.target.releasePointerCapture(current.id);
    };
    React.useEffect(() => {
      if (props.disabled) cancel();
      const view = gesture.current?.target.ownerDocument.defaultView;
      view?.addEventListener('blur', cancel);
      return () => view?.removeEventListener('blur', cancel);
    });
    return (
      <SliderPrimitives.Root
        ref={ref}
        className={cn('cindy-slider', className)}
        {...props}
        value={values}
        onValueChange={preview}
        onValueCommit={onValueCommit}
        data-pressed={pressed || undefined}
        onPointerDown={(event) => {
          onPointerDown?.(event);
          if (props.disabled || event.button !== 0 || event.isPrimary === false || gesture.current)
            event.preventDefault();
          if (event.defaultPrevented) return;
          gesture.current = {
            id: event.pointerId,
            target: event.target as Element,
            before: [...values],
            commitOnReturnToStart,
            returnedToStart: false,
          };
          setPressed(true);
        }}
        onPointerUp={(event) => {
          onPointerUp?.(event);
          const current = gesture.current;
          if (current?.id !== event.pointerId) {
            event.preventDefault();
            return;
          }
          gesture.current = null;
          setPressed(false);
          if (
            current.returnedToStart &&
            !props.disabled &&
            !event.defaultPrevented &&
            current.target.hasPointerCapture(current.id) &&
            values.length === current.before.length &&
            values.every((value, index) => value === current.before[index])
          ) {
            onValueCommit?.(current.before);
          }
        }}
        onPointerCancel={(event) => {
          onPointerCancel?.(event);
          if (gesture.current?.id === event.pointerId) cancel();
        }}
        onLostPointerCapture={(event) => {
          onLostPointerCapture?.(event);
          if (gesture.current?.id === event.pointerId) cancel();
        }}
      >
        <SliderPrimitives.Track className="cindy-slider-track">
          <SliderPrimitives.Range className="cindy-slider-fill" />
        </SliderPrimitives.Track>
        <SliderPrimitives.Thumb
          aria-label={label}
          aria-labelledby={labelledBy}
          aria-describedby={describedBy}
          aria-valuetext={valueText}
          className="cindy-slider-thumb"
        />
      </SliderPrimitives.Root>
    );
  },
);
Slider.displayName = 'Slider';
export { Slider };
