import { forwardRef, type TextareaHTMLAttributes, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';
import {
  computeTextareaBackspace,
  computeTextareaContinuation,
  type TextareaListEdit,
} from '@/lib/composerListTextarea';

type ListComposerTextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;

function withinMaxLength(el: HTMLTextAreaElement, next: string): boolean {
  return el.maxLength < 0 || next.length <= el.maxLength;
}

function plainNewlineEdit(value: string, selStart: number, selEnd: number): TextareaListEdit {
  return { value: value.slice(0, selStart) + '\n' + value.slice(selEnd), caret: selStart + 1 };
}

function applyEdit(el: HTMLTextAreaElement, edit: TextareaListEdit): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  if (setter) {
    setter.call(el, edit.value);
  } else {
    el.value = edit.value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.setSelectionRange(edit.caret, edit.caret);
}

export const ListComposerTextarea = forwardRef<HTMLTextAreaElement, ListComposerTextareaProps>(
  function ListComposerTextarea({ onKeyDown, className, ...rest }, ref) {
    const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
      const el = event.currentTarget;
      const selStart = el.selectionStart;
      const selEnd = el.selectionEnd;
      if (!event.nativeEvent.isComposing && selStart !== null && selEnd !== null) {
        const noHardMods = !event.metaKey && !event.ctrlKey;
        if (event.key === 'Enter' && (event.shiftKey || event.altKey) && noHardMods) {
          const edit = computeTextareaContinuation(el.value, selStart, selEnd);
          if (edit && withinMaxLength(el, edit.value)) {
            event.preventDefault();
            applyEdit(el, edit);
            return;
          }
          if (event.altKey) {
            event.preventDefault();
            const nl = plainNewlineEdit(el.value, selStart, selEnd);
            if (withinMaxLength(el, nl.value)) applyEdit(el, nl);
            return;
          }
        }
        else if (event.key === 'Backspace' && noHardMods && !event.altKey && !event.shiftKey) {
          const edit = computeTextareaBackspace(el.value, selStart, selEnd);
          if (edit) {
            event.preventDefault();
            applyEdit(el, edit);
            return;
          }
        }
      }
      onKeyDown?.(event);
    };

    return (
      <textarea
        ref={ref}
        onKeyDown={handleKeyDown}
        className={cn('tabular-nums', className)}
        {...rest}
      />
    );
  },
);
