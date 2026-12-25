import { useCallback, useRef, type RefObject } from 'react';
import { SelectionQuoteButton } from '@/components/chat/SelectionQuoteButton';
import type { BotGroupSelectionQuote } from '../../../shared/botGroupChat';
import { addBotGroupSelectionQuotes, readBotGroupSelectionQuotes } from './botGroupSelectionQuotes';

export function BotGroupSelectionQuoteButton({ draftKey, containerRef, onAdd }: {
  draftKey: string;
  containerRef: RefObject<HTMLElement | null>;
  onAdd?: () => void;
}) {
  const selected = useRef<BotGroupSelectionQuote[]>([]);
  const readQuotes = useCallback(() => {
    const range = window.getSelection()?.getRangeAt(0);
    selected.current = range && containerRef.current ? readBotGroupSelectionQuotes(containerRef.current, range) : [];
    return selected.current.map(quote => quote.text).join('\n');
  }, [containerRef]);
  const addQuotes = useCallback(() => {
    onAdd?.();
    addBotGroupSelectionQuotes(draftKey, selected.current);
  }, [draftKey, onAdd]);
  return <SelectionQuoteButton sessionId={draftKey} containerRef={containerRef} dismissOnCopy
    getQuoteText={readQuotes} onAddToChat={addQuotes} />;
}
