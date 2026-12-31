import { useCallback, useRef, useSyncExternalStore } from 'react';
import { captureDraftRecoveryScope, subscribeDraftContent } from '@/lib/composerDraftStore';
import type { BotGroupQuoteView } from '../../../shared/botGroupChat';

export function useBotGroupQuoteDraft(attachmentScope: string) {
  const scope = useRef(captureDraftRecoveryScope(attachmentScope)).current;
  const subscribe = useCallback((notify: () => void) => subscribeDraftContent(attachmentScope, notify), [attachmentScope]);
  const quoteDraft = useSyncExternalStore(subscribe, () => scope.get()?.botGroupQuote ?? null);
  const setQuoteDraft = useCallback((quote: BotGroupQuoteView | null) => {
    const existing = scope.get();
    if (!existing && !quote) return;
    scope.save({
      ...existing, text: existing?.text ?? null, attachments: existing?.attachments ?? [],
      botGroupQuote: quote ?? undefined,
    });
  }, [scope]);
  const acceptQuote = useCallback((sent: BotGroupQuoteView) => {
    if (scope.get()?.botGroupQuote === sent) setQuoteDraft(null);
  }, [scope, setQuoteDraft]);
  return { quoteDraft, setQuoteDraft, acceptQuote };
}
