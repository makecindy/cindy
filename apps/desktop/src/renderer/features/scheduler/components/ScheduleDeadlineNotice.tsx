/**
 * 到期提示：截止时间与「已到期」。持续运行脚本主动结束后走同一条呈现
 * （引擎把截止时间提前到过去），不另做一套结束态。
 */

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
