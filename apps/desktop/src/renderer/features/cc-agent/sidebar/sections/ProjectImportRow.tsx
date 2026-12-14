import { memo, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ProjectImportJob } from '@cindy/maker-shared/project-alias-sync';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { ProjectIcon } from '../ProjectIcon';
import {
  formatProjectCloneProgress,
  formatProjectImportFailure,
} from '../../lib/projectImportStore';

export interface ProjectImportRowProps {
  deviceId: string | null;
  deviceName?: string | null;
  hideRemoteMachineLabel?: boolean;
  job: ProjectImportJob;
  onCancel: (deviceId: string | null, importId: string) => Promise<void> | void;
  onRetry: (deviceId: string | null, job: ProjectImportJob) => Promise<void> | void;
  onDismiss: (deviceId: string | null, importId: string) => Promise<void> | void;
}

export const ProjectImportRow = memo(function ProjectImportRow({
  deviceId,
  deviceName,
  hideRemoteMachineLabel = false,
  job,
  onCancel,
  onRetry,
  onDismiss,
}: ProjectImportRowProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [actionBusy, setActionBusy] = useState(false);

  const isFailed = job.status === 'failed';
  const isCancelling = job.status === 'cancelling';
  const percent = job.progress?.percent;
  const statusText = isFailed
    ? formatProjectImportFailure(job.errorCode, t)
    : isCancelling
      ? t('projectSettings.importProgress.cancelling')
      : formatProjectCloneProgress(job.progress, t);

  const runAction = async (fn: () => Promise<void> | void) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      await fn();
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div
      role="status"
      data-testid={`project-import-row-${job.id}`}
      className={cn(
        'group relative flex items-start gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover-soft)] px-2.5 py-2',
      )}
    >
      <div className="mt-0.5 shrink-0">
        <ProjectIcon
          value={job.icon}
          projectKey={`local:${job.directory}`}
          projectName={job.name}
          automaticEnabled={false}
          deviceId={deviceId}
          size={18}
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]">
            {job.name}
          </span>
          {!hideRemoteMachineLabel && deviceName ? (
            <span className="shrink-0 truncate text-11 text-[var(--text-tertiary)]">
              {deviceName}
            </span>
          ) : null}
          {isFailed ? (
            <span className="shrink-0 text-11 font-medium text-[var(--error-fg)]">
              {t('projectSettings.importStatus.failed')}
            </span>
          ) : null}
        </div>
        <p
          title={isFailed && job.errorDetail ? job.errorDetail : statusText}
          className={cn(
            'mt-0.5 text-11 tabular-nums',
            job.errorCode === 'git_missing' ? 'whitespace-normal' : 'truncate',
            isFailed ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
          )}
        >
          {statusText}
        </p>
        {!isFailed && (
          <div
            aria-hidden
            className="mt-1.5 h-0.5 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]"
          >
            {percent !== undefined ? (
              <div
                className={cn(
                  'h-full rounded-full bg-[var(--accent-emphasis)] motion-reduce:transition-none',
                  !reducedMotion &&
                    'transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]',
                )}
                style={{ width: `${Math.max(4, Math.min(100, percent))}%` }}
              />
            ) : (
              <div
                className={cn(
                  'h-full w-1/3 rounded-full bg-[var(--accent-emphasis)] motion-reduce:animate-none',
                  !reducedMotion && 'animate-pulse',
                )}
              />
            )}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {isFailed ? (
          <>
            <Tip text={t('projectSettings.importActions.retry')}>
              <Button
                variant="secondary"
                tone="quiet"
                size="xs"
                compact
                disabled={actionBusy}
                aria-label={t('projectSettings.importActions.retry')}
                onClick={() => void runAction(() => onRetry(deviceId, job))}
              >
                <RotateCcw size={13} />
              </Button>
            </Tip>
            <Tip text={t('projectSettings.importActions.dismiss')}>
              <Button
                variant="secondary"
                tone="quiet"
                size="xs"
                compact
                disabled={actionBusy}
                aria-label={t('projectSettings.importActions.dismiss')}
                onClick={() => void runAction(() => onDismiss(deviceId, job.id))}
              >
                <X size={13} />
              </Button>
            </Tip>
          </>
        ) : (
          <Tip text={t('projectSettings.importActions.cancel')}>
            <Button
              variant="secondary"
              tone="quiet"
              size="xs"
              compact
              disabled={isCancelling || actionBusy}
              aria-label={t('projectSettings.importActions.cancel')}
              onClick={() => void runAction(() => onCancel(deviceId, job.id))}
            >
              <X size={13} />
            </Button>
          </Tip>
        )}
      </div>
    </div>
  );
});
