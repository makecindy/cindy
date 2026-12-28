import { parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

const NOTE_KEY = {
  sharedTask: 'sharedTask.officialRelayNote',
  providerShare: 'providerShare.officialRelayNote',
} as const;

export function OwnRelayCrossAccountNotice({ feature, link, className }: {
  link?: string;
  feature: keyof typeof NOTE_KEY;
  className?: string;
}) {
  const { t } = useTranslation();
  const [ownRelay, setOwnRelay] = useState(false);
  useEffect(() => {
    const api = window.electronAPI?.selfHostedRelay;
    if (!api) return;
    let active = true;
    void api.command({ type: 'state' })
      .then((result) => { if (active) setOwnRelay(result.state.mode === 'self-hosted'); })
      .catch(() => undefined);
    const off = api.onChanged((next) => { if (active) setOwnRelay(next.mode === 'self-hosted'); });
    return () => {
      active = false;
      off();
    };
  }, []);
  const privateShare = feature === 'providerShare' && link
    && parseAgentNetSharingInvitation(link, 'provider-share')?.receipt.v === 3;
  if (!privateShare && !ownRelay) return null;
  return <p className={cn('text-12 leading-[1.5] text-[var(--text-secondary)]', className)}>{t(privateShare ? 'providerShare.privateDeviceNote' : NOTE_KEY[feature])}</p>;
}
