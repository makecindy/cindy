import { USAGE_DEVICE_ALL } from './UsageDeviceSelect';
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
  const { history, refreshing } = useUsageHistory({
    userId: owner,
    device: USAGE_DEVICE_ALL,
    paused: true,
    days: 'all',
    modelDays: 'all',
    allowPendingEstimates: true,
  });
  if (!history) return null;
  return (
    <YearRecapButton
      history={history}
      device={USAGE_DEVICE_ALL}
      refreshing={refreshing}
      gift={{ year, remember, hide }}
    />
  );
}
