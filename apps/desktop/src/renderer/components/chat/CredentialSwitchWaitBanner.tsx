import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import * as sessionService from '@/lib/sessionService';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

interface CredentialSwitchWaitBannerProps {
  sessionId: string | null | undefined;
  blockedBySessionIds: string[];
  onCancel?: () => void;
  style?: React.CSSProperties;
  className?: string;
}

export function CredentialSwitchWaitBanner({
  sessionId,
  blockedBySessionIds,
  onCancel,
  style,
  className,
}: CredentialSwitchWaitBannerProps) {
  const { t, i18n } = useTranslation();
  const [blockerTitles, setBlockerTitles] = useState<string[]>([]);
  const blockersKey = blockedBySessionIds.filter((id) => id !== sessionId).join(',');
  const waitsOnItself = !blockersKey && blockedBySessionIds.length > 0;

  useEffect(() => {
    let cancelled = false;
    const ids = blockersKey ? blockersKey.split(',') : [];
    if (ids.length === 0) {
      setBlockerTitles([]);
      return;
    }
    void Promise.all(
      ids.map((id) =>
        sessionService
          .get(id)
          .then((session) => session.title?.trim() || null)
          .catch(() => null),
      ),
    ).then((titles) => {
      if (cancelled) return;
      setBlockerTitles(titles.filter((title): title is string => Boolean(title)));
    });
    return () => {
      cancelled = true;
    };
  }, [blockersKey]);

  if (waitsOnItself) return null;

  const displayTitles = blockerTitles.map(
    (title) => projectDraftSessionTitle(title, t('ccAgent.common.unnamedSession')),
  );
  let joinedTitles = '';
  if (displayTitles.length > 0) {
    try {
      joinedTitles = new Intl.ListFormat(i18n.language || 'en', {
        style: 'narrow',
        type: 'unit',
      }).format(displayTitles);
    } catch {
      joinedTitles = displayTitles.join(', ');
    }
  }
  const message = displayTitles.length > 0
    ? t('chat.credentialSwitchWait.waitingForNamed', { titles: joinedTitles })
    : t('chat.credentialSwitchWait.waiting');

  return (
    <div
      className={cn(
        'mx-auto flex select-none items-start gap-2 rounded-xl px-3 py-2',
        'bg-[var(--upgrade-banner-bg)] border border-[var(--upgrade-banner-border)]',
        className,
      )}
      style={style}
    >
      <Spinner size={14} className="mt-0.5 text-[var(--upgrade-banner-fg)]" />
      <span className="flex-1 min-w-0 text-xs text-[var(--upgrade-banner-fg)] break-all">
        {message}
      </span>
      {onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className={cn(
            'shrink-0 flex items-center gap-1 text-xs font-medium',
            'text-[var(--upgrade-banner-fg)]',
            'hover:opacity-70 transition-opacity',
          )}
          title={t('chat.credentialSwitchWait.cancelTitle')}
        >
          <X size={12} />
          {t('chat.credentialSwitchWait.cancel')}
        </button>
      )}
    </div>
  );
}
