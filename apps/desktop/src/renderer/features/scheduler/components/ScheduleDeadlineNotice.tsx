import { useTranslation } from 'react-i18next';

import appI18n from 'i18next';

export function ScheduleDeadlineNotice({
  expireAt,
  expired,
}: {
  expireAt: number;
  expired: boolean;
}) {
  const { t } = useTranslation();
  return (
    <p className="text-xs text-[var(--text-secondary)]">
      {t('scheduler.deadline.label')} · {new Date(expireAt).toLocaleString(appI18n.language)} ·{' '}
      {Intl.DateTimeFormat().resolvedOptions().timeZone}
      {expired && expireAt <= Date.now() && <> · {t('scheduler.deadline.expired')}</>}
    </p>
  );
}
