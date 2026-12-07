/**
 * 「重启执行体」：只在自动化启用且执行体存在时可用；不改变启停状态。
 */

import type { ResidentExecutorStatus } from '@cindy/maker-shared/resident-executor';
import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

export function residentRestartDisabled(
  status: ResidentExecutorStatus | null,
  automationStatus: 'active' | 'paused' | 'expired',
  busy: boolean,
): boolean {
  return (
    busy ||
    automationStatus !== 'active' ||
    !status ||
    status.state === 'unknown' ||
    status.state === 'stopped'
  );
}

export function ResidentRestartButton({
  status,
  automationStatus,
  busy = false,
  onRestart,
}: {
  status: ResidentExecutorStatus | null;
  automationStatus: 'active' | 'paused' | 'expired';
  busy?: boolean;
  onRestart: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const label = t('scheduler.resident.restart');
  return (
    <Button
      variant="primary"
      size="md"
      compact
      type="button"
      onClick={() => void onRestart()}
      disabled={residentRestartDisabled(status, automationStatus, busy)}
      aria-label={label}
      title={label}
    >
      <RotateCcw size={12} strokeWidth={2} />
      {label}
    </Button>
  );
}
