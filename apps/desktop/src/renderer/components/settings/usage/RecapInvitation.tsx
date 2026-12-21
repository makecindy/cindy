import { USAGE_DEVICE_ALL } from './UsageDeviceSelect';
import { YearRecapButton } from './YearRecapButton';

export default function RecapInvitation({ owner, remember, hide }: {
  owner: string;
  remember: () => void;
  hide: () => void;
}) {
  return <YearRecapButton owner={owner} device={USAGE_DEVICE_ALL} gift={{ remember, hide }} />;
}
