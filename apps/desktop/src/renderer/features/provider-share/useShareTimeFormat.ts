import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { formatRelative } from '@/hooks/useRelativeTime';
import appI18n from 'i18next';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface ShareTimeFormat {
  relative: (atMs: number) => string;
  date: (atMs: number) => string;
}

export function useShareTimeFormat(): ShareTimeFormat {
  const { t, i18n } = useTranslation();
  const language = i18n?.language;

  const date = useCallback(
    (atMs: number) => {
      const value = new Date(atMs);
      if (Number.isNaN(value.getTime())) return '';
      const sameYear = value.getFullYear() === new Date().getFullYear();
      try {
        return new Intl.DateTimeFormat(language || undefined, {
          ...(sameYear ? {} : { year: 'numeric' as const }),
          month: 'short',
          day: 'numeric',
        }).format(value);
      } catch {
        return value.toLocaleDateString(appI18n.language);
      }
    },
    [language],
  );

  const relative = useCallback(
    (atMs: number) => {
      const now = Date.now();
      if (!Number.isFinite(atMs)) return '';
      if (now - atMs >= SEVEN_DAYS_MS) return date(atMs);
      return formatRelative(atMs, now, t as (key: string, options?: Record<string, unknown>) => string);
    },
    [date, t],
  );

  return { relative, date };
}
