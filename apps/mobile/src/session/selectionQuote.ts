import { createContext } from 'react';

import { i18n } from '@/i18n';

export function selectionQuoteMenuLabel(): string {
  return i18n.t('message.quote.menuLabel');
}

export interface SelectionQuoteContextValue {
  commitQuote: (text: string) => void;
  askInSideChat?: (text: string) => void;
}

export const SelectionQuoteContext = createContext<SelectionQuoteContextValue | null>(null);

export function sliceRenderedSelection(
  lines: readonly string[],
  start: number,
  end: number,
): string | null {
  if (lines.length === 0 || end <= start) return null;
  const full = lines.join('');
  const clampedStart = Math.max(0, Math.min(start, full.length));
  const clampedEnd = Math.max(clampedStart, Math.min(end, full.length));
  const text = full.slice(clampedStart, clampedEnd);
  return text.trim().length > 0 ? text : null;
}

export interface SelectionQuoteMenuEvent {
  nativeEvent: { target: number; start: number; end: number };
}

export function handleSelectionQuoteMenuAction(
  event: SelectionQuoteMenuEvent,
  lines: readonly string[],
  ctx: SelectionQuoteContextValue,
  action: 'quote' | 'side-chat' = 'quote',
): void {
  const { start, end } = event.nativeEvent;
  const text = sliceRenderedSelection(lines, start, end);
  if (text) commitSelectionMenuAction(action, text, ctx);
}

export function commitSelectionMenuAction(
  action: string,
  text: string,
  ctx: SelectionQuoteContextValue,
): void {
  if (!text.trim()) return;
  if (action === 'quote') ctx.commitQuote(text);
  if (action === 'side-chat') ctx.askInSideChat?.(text);
}
