import { Button } from '@/components/ui/button';

import { useTranslation } from 'react-i18next';
import { RotateCw, Settings, Square } from 'lucide-react';

interface Props {
  status: 'reconnecting' | 'host-offline' | 'degraded' | 'suspect-stall' | 'identity-untrusted' | 'sync-halted' | 'app-not-running';
  issue?: DeviceLinkConnectionIssuePayload | null;
  onResync: () => void;
  onFinalize?: () => void;
  onOpenSettings?: () => void;
}

export function RemoteSessionBanner({ status, issue, onResync, onFinalize, onOpenSettings }: Props) {
  const { t } = useTranslation();
  const activeIssue = status === 'reconnecting' ? (issue ?? null) : null;
  const dotColor =
    status === 'host-offline' || status === 'identity-untrusted' || status === 'sync-halted' || status === 'app-not-running' || activeIssue
      ? 'var(--remote-status-disconnected)'
      : 'var(--remote-status-progress)';
  const label = activeIssue
    ? t(`ccAgent.remoteSession.issue.${activeIssue.kind}`)
    : status === 'reconnecting'
      ? t('ccAgent.remoteSession.reconnecting')
      : status === 'identity-untrusted'
        ? t('ccAgent.remoteSession.identityUntrusted')
        : status === 'host-offline'
          ? t('ccAgent.remoteSession.hostOffline')
          : status === 'degraded'
            ? t('ccAgent.remoteSession.degraded')
            : status === 'sync-halted'
              ? t('ccAgent.remoteSession.syncHalted')
              : status === 'app-not-running'
                ? t('ccAgent.remoteSession.appNotRunning')
                : t('ccAgent.remoteSession.suspectStall');
  const pulse =
    !activeIssue &&
    (status === 'reconnecting' || status === 'degraded' || status === 'suspect-stall');

  return (
    <div className="flex select-none items-center gap-2 border-b border-[var(--border-default)] bg-[var(--surface-chip)] px-4 py-1.5">
      <span
        className={
          pulse
            ? 'h-1.5 w-1.5 shrink-0 animate-pulse rounded-full'
            : 'h-1.5 w-1.5 shrink-0 rounded-full'
        }
        style={{ backgroundColor: dotColor }}
        aria-hidden
      />
      <span className="flex-1 truncate text-12 text-[var(--text-secondary)]" title={label}>{label}</span>
      {status === 'identity-untrusted' && onOpenSettings && (
        <Button
          variant="secondary"
          size="sm"
          tone="quiet"
          compact
          type="button"
          onClick={onOpenSettings}
          className="shrink-0"
        >
          <Settings size={12} />
          {t('ccAgent.remoteSession.openRemoteSettings')}
        </Button>
      )}
      {(status === 'suspect-stall' || status === 'app-not-running') && onFinalize && (
        <Button
          variant="secondary"
          size="sm"
          tone="quiet"
          compact
          type="button"
          onClick={onFinalize}
          className="shrink-0"
        >
          <Square size={12} />
          {t('ccAgent.remoteSession.finalizeStuck')}
        </Button>
      )}
      {(status === 'suspect-stall' || status === 'sync-halted' || status === 'app-not-running') && (
        <Button
          variant="secondary"
          size="sm"
          tone="quiet"
          compact
          type="button"
          onClick={onResync}
          className="shrink-0"
        >
          <RotateCw size={12} />
          {t('ccAgent.remoteSession.resync')}
        </Button>
      )}
    </div>
  );
}
