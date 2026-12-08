import { Button } from '@/components/ui/button';

import { useState } from 'react';
import { RadioTower, Undo2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { isHostImProvider } from '../../../shared/imClientControl';

interface TakeoverMaskProps {
  sessionId: string;
  channel: string;
  userId: string | null;
  displayName?: string | null;
  unavailable?: boolean;
  onAlreadyDetached?(): void;
}

function maskUserId(userId: string | null, fallback: string): string {
  if (!userId) return fallback;
  if (userId.length <= 8) return userId;
  return `…${userId.slice(-6)}`;
}

export function TakeoverMask(props: TakeoverMaskProps) {
  return <SessionTakeoverMask key={props.sessionId} {...props} />;
}

function SessionTakeoverMask({ sessionId, channel, userId, displayName, unavailable, onAlreadyDetached }: TakeoverMaskProps) {
  const { t } = useTranslation();
  const [revoking, setRevoking] = useState(false);
  const [revokeUnavailable, setRevokeUnavailable] = useState(false);
  const channelLabels: Record<string, string> = {
    feishu: t('newChat.takeoverMask.channels.feishu'),
  };
  const channelLabel = channelLabels[channel] ?? channel;
  const userLabel = displayName?.trim() || maskUserId(userId, t('newChat.takeoverMask.remoteUser'));
  const clientMode = window.electronAPI.hostClientMode === true;
  const desktopOnly = clientMode && !isHostImProvider(channel);

  const handleRevoke = async () => {
    if (revoking || unavailable || desktopOnly) return;
    setRevokeUnavailable(false);
    setRevoking(true);
    try {
      const result = await window.electronAPI.binding.revoke(sessionId);
      if (result.alreadyDetached) onAlreadyDetached?.();
    } catch {
      if (clientMode) setRevokeUnavailable(true);
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div
      className={cn(
        'flex w-full items-center justify-between gap-3',
        'h-[90px] rounded-xl px-4',
        'bg-[hsl(var(--content-area))]',
        'border border-[hsl(var(--sidebar-border))]',
      )}
    >
      <div className="flex items-center gap-2.5">
        <div
          className={cn(
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
            'bg-[hsl(var(--sidebar-item-hover))]',
          )}
        >
          <RadioTower size={16} className="text-[var(--workingdir-icon)]" />
        </div>
        <div className="flex flex-col gap-0.5">
          <div className="text-14 font-medium leading-tight text-[var(--msg-assistant-text)]">
            {unavailable ? t('newChat.takeoverMask.bindingUnavailable') : t('newChat.takeoverMask.heading', { user: userLabel, channel: channelLabel })}
          </div>
          {!unavailable && <div className="text-12 font-normal leading-tight text-[var(--workingdir-text)]">
            {t(desktopOnly ? 'newChat.takeoverMask.desktopOnly' : revokeUnavailable ? 'newChat.takeoverMask.revokeUnavailable' : 'newChat.takeoverMask.subtitle')}
          </div>}
        </div>
      </div>
      {!unavailable && !desktopOnly && <Button
        variant="secondary"
        size="md"
        compact
        loading={revoking}
        type="button"
        onClick={handleRevoke}
        disabled={revoking}
        aria-label={t('newChat.takeoverMask.revokeAria')}
        className="shrink-0"
      >
        <Undo2 size={14} />
        <span className="relative top-[2px]">{t('newChat.takeoverMask.revoke')}</span>
      </Button>}
    </div>
  );
}
