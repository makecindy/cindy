import { useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

export function useBotGroupNow(enabled: boolean, intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [enabled, intervalMs]);
  return now;
}

export function formatBotGroupElapsed(ms: number, t: TFunction): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return t('bots.groupChat.elapsed.seconds', { count: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('bots.groupChat.elapsed.minutes', { count: minutes });
  return t('bots.groupChat.elapsed.hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

export function BotGroupElapsed({ since, className }: { since: number | null; className?: string }) {
  const { t } = useTranslation();
  const now = useBotGroupNow(since !== null);
  if (since === null) return null;
  return <span className={className}>{formatBotGroupElapsed(now - since, t)}</span>;
}
