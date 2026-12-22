import { useTranslation } from 'react-i18next';

import { useVisibleNow } from '@/hooks/useWindowVisible';

import { botListTimestampAt, formatBotListTimestamp } from './botListDisplay';

const RELATIVE_TIMESTAMP_REFRESH_MS = 30_000;

export function BotRelativeTimestamp({
  timestampAt,
  working = false,
  now: nowProp,
  className,
}: {
  timestampAt: number | null | undefined;
  working?: boolean;
  now?: number;
  className?: string;
}) {
  const { t } = useTranslation();
  const hasTimestamp =
    typeof timestampAt === 'number' && Number.isFinite(timestampAt) && timestampAt > 0;
  const subscribeClock = nowProp === undefined && !working && hasTimestamp;
  const liveNow = useVisibleNow(RELATIVE_TIMESTAMP_REFRESH_MS, subscribeClock);
  const now = nowProp ?? liveNow;
  const effectiveAt = working
    ? botListTimestampAt({ lastMessageAt: timestampAt, working: true }, now)
    : timestampAt;
  const text = formatBotListTimestamp(effectiveAt, now, t);
  if (className) {
    return text ? <span className={className}>{text}</span> : null;
  }
  return <>{text}</>;
}
