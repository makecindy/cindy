import { RECAP_SUMMARY_SCOPE } from '@cindy/maker-shared/recap-invitation';
import { USAGE_DEVICE_ALL, USAGE_DEVICE_LOCAL } from './UsageDeviceSelect';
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
    device: RECAP_SUMMARY_SCOPE,
    paused: true,
    days: 'all',
    allowPendingEstimates: true,
  });
  if (!history) return null;
  return (
    <YearRecapButton
      history={history}
      device={USAGE_DEVICE_ALL}
      refreshing={refreshing}
      loadHistory={(crossDevice) => window.electronAPI.maker.usage.getHistory({
        device: crossDevice ? USAGE_DEVICE_ALL : USAGE_DEVICE_LOCAL,
        days: 'all',
        modelDays: 'all',
        forceRefresh: true,
      })}
      gift={{ year, remember, hide }}
    />
  );
}
