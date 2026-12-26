import { useCallback, useRef, useSyncExternalStore } from 'react';
import { captureDraftRecoveryScope, getDraft, saveDraft, subscribeDraftContent } from '@/lib/composerDraftStore';
import { readSelectionRangeText } from '@/components/chat/SelectionQuoteButton';
import { clipBotGroupSelection, type BotGroupSelectionQuote } from '../../../shared/botGroupChat';

const NO_QUOTES: readonly BotGroupSelectionQuote[] = [];

export function addBotGroupSelectionQuotes(draftKey: string, added: readonly BotGroupSelectionQuote[]): void {
  if (!added.length) return;
  const existing = getDraft(draftKey);
  saveDraft(draftKey, {
    ...existing, text: existing?.text ?? null, attachments: existing?.attachments ?? [],
    botGroupSelectionQuotes: [...(existing?.botGroupSelectionQuotes ?? []), ...added],
  });
}

export function useBotGroupSelectionQuotes(draftKey: string) {
  const scope = useRef(captureDraftRecoveryScope(draftKey)).current;
  const subscribe = useCallback((notify: () => void) => subscribeDraftContent(draftKey, notify), [draftKey]);
  const quotes = useSyncExternalStore(subscribe, () => scope.get()?.botGroupSelectionQuotes ?? NO_QUOTES);
  const setQuotes = useCallback((next: readonly BotGroupSelectionQuote[]) => {
    const existing = scope.get();
    if (!existing && !next.length) return;
    scope.save({
      ...existing, text: existing?.text ?? null, attachments: existing?.attachments ?? [],
      botGroupSelectionQuotes: next.length ? next : undefined,
    });
  }, [scope]);
  const removeQuotes = useCallback((removed: readonly BotGroupSelectionQuote[]) => {
    const current = scope.get()?.botGroupSelectionQuotes;
    if (current && removed.length) setQuotes(current.filter(quote => !removed.includes(quote)));
  }, [scope, setQuotes]);
  return { quotes, setQuotes, removeQuotes };
}

export function readBotGroupSelectionQuotes(container: HTMLElement, range: Range): BotGroupSelectionQuote[] {
  const quotes: BotGroupSelectionQuote[] = [];
  for (const body of container.querySelectorAll<HTMLElement>('[data-selection-quote-author]')) {
    if (!range.intersectsNode(body)) continue;
    const part = document.createRange();
    part.selectNodeContents(body);
    if (body.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
    if (body.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
    const text = readSelectionRangeText(part);
    if (!text.trim()) continue;
    const authorName = body.dataset.selectionQuoteAuthor!;
    const previous = quotes.at(-1);
    if (previous?.authorName === authorName) previous.text += `\n${text}`;
    else quotes.push({ authorName, text });
  }
  return quotes.map(quote => ({ ...quote, text: clipBotGroupSelection(quote.text) }));
}
