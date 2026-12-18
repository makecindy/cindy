import { useTranslation } from 'react-i18next';
import { useUsageHistory } from '@/hooks/useUsageHistory';
import { YearRecapButton } from './YearRecapButton';

export default function RecapInvitation({
  owner,
  year,
  remember,
  hide,
}: {
  owner: string;
  year: number;
  remember: () => void;
  hide: () => void;
}) {
  const { t } = useTranslation();
  const { history, refreshing } = useUsageHistory({
    userId: owner,
    device: 'local',
    paused: true,
    days: 'all',
    modelDays: 'all',
    allowPendingEstimates: true,
  });
  if (!history) return null;
  return (
    <YearRecapButton
      history={history}
      deviceKind="self"
      scope={t('usageHistory.device.self')}
      partial={!!history.stale || refreshing}
      gift={{ year, remember, hide }}
    />
  );
}
