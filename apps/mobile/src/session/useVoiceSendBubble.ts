import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useStableCallback } from '@/hooks/useStableCallback';
import { noteLocalSend } from './localSendMotion';
import type { MobilePendingSendItem } from './pendingSendItems';
import { createOutboxClientId } from './sessionOutbox';

interface VoiceSendEntry {
  clientId: string;
  sentAt: number;
  sending: boolean;
}

export function useVoiceSendBubble({ scope, buildItem, onShown }: {
  scope: string;
  buildItem(input: { clientId: string; sentAt: number; transcript: string; initial: boolean; confirmed: boolean }): MobilePendingSendItem | null;
  onShown?(clientId: string): void;
}) {
  const [item, setItem] = useState<MobilePendingSendItem | null>(null);
  const current = useRef<VoiceSendEntry | null>(null);
  const clear = useCallback(() => {
    current.current = null;
    setItem(null);
  }, []);
  const readClientId = useCallback(() => current.current?.clientId, []);
  const show = (transcript: string, confirmed: boolean) => {
    const entry = current.current ?? { clientId: createOutboxClientId(), sentAt: Date.now(), sending: false };
    const next = buildItem({ clientId: entry.clientId, sentAt: entry.sentAt, transcript, initial: !current.current, confirmed });
    if (!next) return;
    setItem(next);
    if (current.current) return;
    current.current = entry;
    noteLocalSend(entry.clientId, entry.sentAt);
    onShown?.(entry.clientId);
  };
  const update = useStableCallback((transcript: string | null, confirmed?: boolean) => {
    if (transcript !== null) show(transcript, confirmed === true);
    else if (!current.current?.sending) clear();
  });
  const send = useStableCallback((transcript: string, run: (clientId?: string) => Promise<unknown>) => {
    show(transcript, true);
    const entry = current.current;
    if (entry) entry.sending = true;
    void run(entry?.clientId).finally(() => {
      if (entry && current.current === entry) clear();
    });
  });
  useLayoutEffect(() => clear, [clear, scope]);
  return { item, readClientId, update, send };
}
