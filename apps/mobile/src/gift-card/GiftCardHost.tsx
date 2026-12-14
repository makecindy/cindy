import { useRef } from 'react';
import { GiftCardSheet } from './GiftCardSheet';
import { closeGiftCard, setGiftCardBusy, useGiftCardIntent } from './giftCardIntent';

export function GiftCardHost({ ready }: { ready: boolean }) {
  const intent = useGiftCardIntent();
  const presentedId = useRef<number | null>(null);
  if (intent && intent.id !== presentedId.current) presentedId.current = intent.id;
  const id = presentedId.current;
  if (id === null) return null;
  return <GiftCardSheet key={id} visible={ready && !!intent} code={intent?.code} invalidLink={intent?.invalidLink}
    onClose={() => closeGiftCard(id)} onBusyChange={busy => setGiftCardBusy(id, busy)} />;
}
