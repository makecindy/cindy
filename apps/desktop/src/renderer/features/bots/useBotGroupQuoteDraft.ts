import { useCallback, useEffect, useRef, useState } from 'react';
import { captureDraftRecoveryScope } from '@/lib/composerDraftStore';
import type { BotGroupQuoteView } from '../../../shared/botGroupChat';

export function useBotGroupQuoteDraft(attachmentScope: string) {
  const quoteDraftScope = useRef(captureDraftRecoveryScope(attachmentScope)).current;
  const [quoteDraft, setQuoteDraft] = useState<BotGroupQuoteView | null>(
    () => quoteDraftScope.get()?.botGroupQuote ?? null,
  );
  useEffect(() => {
    const existing = quoteDraftScope.get();
    if (!existing && !quoteDraft) return;
    quoteDraftScope.save({
      ...existing, text: existing?.text ?? null, attachments: existing?.attachments ?? [],
      botGroupQuote: quoteDraft ?? undefined,
    });
  }, [quoteDraftScope, quoteDraft]);
  const acceptQuote = useCallback((sent: BotGroupQuoteView) => {
    const existing = quoteDraftScope.get();
    if (existing?.botGroupQuote === sent) quoteDraftScope.save({ ...existing, botGroupQuote: undefined });
    setQuoteDraft(current => (current === sent ? null : current));
  }, [quoteDraftScope]);
  return { quoteDraft, setQuoteDraft, acceptQuote };
}
