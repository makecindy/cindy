import { useLayoutEffect, useState, type RefObject } from 'react';

const FALLBACK_LINE_HEIGHT_PX = 22;

function lineHeightOf(el: HTMLTextAreaElement): number {
  const value = Number.parseFloat(window.getComputedStyle(el).lineHeight);
  return Number.isFinite(value) && value > 0 ? value : FALLBACK_LINE_HEIGHT_PX;
}

export function useAnswerComposerExpanded(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
  maxHeight: (el: HTMLTextAreaElement) => number,
): boolean {
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    if (!value) {
      if (expanded) setExpanded(false);
      return;
    }
    if (expanded) return;
    const el = textareaRef.current;
    if (!el) return;
    if (value.includes('\n') || el.scrollHeight > lineHeightOf(el) * 1.5) setExpanded(true);
  });

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const cap = maxHeight(el);
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, cap)}px`;
    el.style.overflowY = el.scrollHeight > cap ? 'auto' : 'hidden';
  }, [expanded, value]);

  return expanded;
}

export function sixAnswerRows(el: HTMLTextAreaElement): number {
  return 6 * lineHeightOf(el);
}
