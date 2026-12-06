import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, MonitorUp } from 'lucide-react';
import {
  isSharedTaskPeer,
  type TaskMigrationView,
  type TaskMoveBinding,
} from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { TaskMoveDialog } from './sidebar/TaskMoveDialog';
import {
  dismissTaskMove,
  formatTaskMoveBytes,
  isTaskMoveDismissed,
  openMovedTask,
  requestTaskMove,
  TASK_MOVE_CHANGED_EVENT,
  taskMoveBindingLabel,
  taskMoveErrorCode,
} from './sidebar/taskMoveClient';

/** While a move waits or runs, read it often enough to show progress; otherwise rarely. */
const ACTIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 10_000;

/** Observe only mounted task details, never idle sidebar rows. */
export function useTaskMigrationStatus(session: Session) {
  const [status, setStatus] = useState<TaskMigrationView | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // Reset for a different task/source, not a change in connection readiness.
  useEffect(() => {
    setStatus(null);
  }, [session.id, session.deviceLinkDeviceId, session.remoteHostId]);
  useEffect(() => {
    if (
      session.remoteHostId ||
      isSharedTaskPeer(session.deviceLinkDeviceId ?? '') ||
      (session.deviceLinkDeviceId && session.deviceLinkConnectionStatus === 'disconnected')
    )
      return;
    const owner = getDataOwnerGeneration();
    let disposed = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    let online = false;
    let connectionGeneration = 0;
    let receivedStatusPush = false;
    const current = () => !disposed && isDataOwnerGenerationCurrent(owner);
    const canPoll = (generation: number) =>
      current() && online && generation === connectionGeneration;
    const refresh = async (generation: number) => {
      if (!canPoll(generation)) return;
      let next: TaskMigrationView | null = null;
      try {
        next = await requestTaskMove(session, { action: 'status', sessionId: session.id });
        if (canPoll(generation)) setStatus(next);
      } catch {
        /* Old or disconnected hosts keep their existing connection UI. */
      }
      if (!canPoll(generation)) return;
      if (
        next?.moving &&
        next.stage === 'complete' &&
        (next.movedBindings !== undefined || next.pausedBindings !== undefined)
      )
        return;
      const active = next?.moving && (next.running || next.waitingForTurn);
      timer = setTimeout(() => void refresh(generation), active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    };
    const updateConnection = (nextOnline: boolean) => {
      if (!current() || online === nextOnline) return;
      online = nextOnline;
      connectionGeneration += 1;
      clearTimeout(timer);
      // Retain the last snapshot so a transient disconnect cannot unmount an open dialog.
      if (online) void refresh(connectionGeneration);
    };
    // Local mode has a machine ID but no relay identity. Observe readiness before
    // querying task-copy, and let pushes win over a delayed initial snapshot.
    const offStatus = window.electronAPI.deviceLink.onStatusChanged(({ status }) => {
      receivedStatusPush = true;
      updateConnection(status === 'online');
    });
    const readConnection = async () => {
      if (!current() || receivedStatusPush) return;
      try {
        const state = await window.electronAPI.deviceLink.getState();
        if (!receivedStatusPush) updateConnection(state.linkStatus === 'online');
      } catch {
        // Retry only the readiness read if bootstrap failed; never assume online.
        if (current() && !receivedStatusPush)
          timer = setTimeout(() => void readConnection(), 10_000);
      }
    };
    void readConnection();
    return () => {
      disposed = true;
      offStatus();
      clearTimeout(timer);
    };
  }, [
    session.id,
    session.deviceLinkDeviceId,
    session.deviceLinkConnectionStatus,
    session.remoteHostId,
    // A pushed move state (moving → moved, or released) reads the details again at once.
    session.taskMove?.state,
    refreshKey,
  ]);
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), []);
  // Started from the task menu: show "waiting for this turn" now, not at the next idle poll.
  useEffect(() => {
    const onChanged = (event: Event) => {
      if ((event as CustomEvent<unknown>).detail === session.id) refresh();
    };
    window.addEventListener(TASK_MOVE_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(TASK_MOVE_CHANGED_EVENT, onChanged);
  }, [session.id, refresh]);
  return { status, refresh };
}

type BannerKind = 'waiting' | 'moving' | 'confirming' | 'interrupted' | 'moved' | 'failed';

export function taskMoveBannerKind(
  session: Pick<Session, 'taskMove'>,
  status: TaskMigrationView | null,
): BannerKind | null {
  const move = status?.moving ? status : null;
  if (session.taskMove?.state === 'moved' || move?.stage === 'complete') return 'moved';
  if (move?.waitingForTurn && move.stage === 'preparing') return 'waiting';
  if (move?.running) return 'moving';
  if (move?.stage === 'transferring') return 'confirming';
  if (move?.stage === 'preparing') return 'interrupted';
  if (session.taskMove?.state === 'moving') return 'moving';
  if (move?.stage === 'cancelled' && move.error) return 'failed';
  return null;
}

/**
 * Where a task stands on its way to another computer, on the task it leaves: waiting for its turn
 * to end, moving, moved (read-only, open it there), or failed (still here, try again).
 */
export function TaskMoveBanner({
  session,
  className,
  style,
}: {
  session: Session;
  className?: string;
  style?: CSSProperties;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { status, refresh } = useTaskMigrationStatus(session);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [retryDevice, setRetryDevice] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);
  const owner = useRef(getDataOwnerGeneration()).current;
  useEffect(() => {
    setActionError('');
    setDismissed(false);
    setShowSkipped(false);
  }, [session.id, status?.targetSessionId]);
  const kind = taskMoveBannerKind(session, status);
  if (!kind) return null;
  if (
    kind === 'failed' &&
    (dismissed || (status?.targetSessionId && isTaskMoveDismissed(status.targetSessionId)))
  )
    return null;
  const name =
    session.taskMove?.deviceName ||
    status?.targetDeviceName ||
    t('taskMove.divider.anotherComputer');
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await action();
    } catch (e) {
      if (isDataOwnerGenerationCurrent(owner)) setActionError(taskMoveErrorCode(e));
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) {
        setBusy(false);
        refresh();
      }
    }
  };
  const cancel = () => run(() => requestTaskMove(session, { action: 'cancel', sessionId: session.id }));
  const retry = () => run(() => requestTaskMove(session, { action: 'retry', sessionId: session.id }));
  const errorText = (code: string) =>
    t(`taskMigration.errors.${code}`, { defaultValue: t('taskMigration.failed', { code }) });
  // Which file blocked the move, or how much room it needed, when the source says.
  const errorDetail =
    [
      status?.errorPath ? t('taskMigration.errorPath', { path: status.errorPath }) : '',
      status?.errorSize
        ? t('taskMigration.errorSize', {
            needed: formatTaskMoveBytes(status.errorSize.needed),
            limit: formatTaskMoveBytes(status.errorSize.limit),
          })
        : '',
    ]
      .filter(Boolean)
      .join(' ') || null;
  const progress = status?.progress;
  const percent =
    kind === 'moving' && progress && progress.totalBytes > 0
      ? Math.min(100, Math.max(0, Math.floor((progress.sentBytes / progress.totalBytes) * 100)))
      : undefined;
  const targetDevice = session.taskMove?.deviceId ?? status?.targetDeviceId;
  const targetSession = session.taskMove?.sessionId ?? status?.targetSessionId;
  let message: ReactNode;
  let description: ReactNode = null;
  let actions: ReactNode = null;
  switch (kind) {
    case 'waiting':
      message = t('taskMove.banner.waiting', { name });
      actions = (
        <Button size="sm" compact disabled={busy} onClick={() => void cancel()}>
          {t('taskMove.banner.keepHere')}
        </Button>
      );
      break;
    case 'moving':
      message =
        percent !== undefined
          ? t('taskMove.banner.movingProgress', { name, percent })
          : t('taskMove.banner.moving', { name });
      description = t('taskMove.banner.movingLocked');
      actions = status?.cancellable ? (
        <Button size="sm" compact disabled={busy || !!status.cancelling} onClick={() => void cancel()}>
          {t('taskMove.banner.cancel')}
        </Button>
      ) : null;
      break;
    case 'confirming':
    case 'interrupted':
      message =
        kind === 'confirming'
          ? t('taskMove.banner.confirming', { name })
          : t('taskMove.banner.interrupted', { name });
      description = status?.error
        ? [errorText(status.error), errorDetail].filter(Boolean).join(' ')
        : null;
      actions = (
        <>
          <Button size="sm" compact disabled={busy} onClick={() => void retry()}>
            {t('taskMove.banner.retry')}
          </Button>
          <Button size="sm" compact tone="quiet" disabled={busy} onClick={() => void cancel()}>
            {t('taskMove.banner.keepHere')}
          </Button>
        </>
      );
      break;
    case 'moved': {
      message = t('taskMove.banner.moved', { name });
      const list = (bindings: TaskMoveBinding[]) =>
        [...new Set(bindings.map((binding) => taskMoveBindingLabel(t, binding)))].join(
          t('taskMove.banner.listSeparator'),
        );
      const moved = status?.movedBindings ?? [];
      const paused = status?.pausedBindings ?? [];
      description =
        [
          moved.length
            ? t('taskMove.banner.movedBindings', { count: moved.length, list: list(moved), name })
            : null,
          paused.length
            ? t('taskMove.banner.pausedBindings', { count: paused.length, list: list(paused), name })
            : null,
        ]
          .filter(Boolean)
          .join(' ') || null;
      actions = (
        <>
          {targetDevice && targetSession && (
            <Button
              size="sm"
              compact
              disabled={busy}
              onClick={() => void run(() => openMovedTask(navigate, targetDevice, targetSession))}
            >
              {t('taskMove.banner.open', { name })}
            </Button>
          )}
          {status?.skipped && (
            <Button
              size="sm"
              compact
              tone="quiet"
              aria-expanded={showSkipped}
              onClick={() => setShowSkipped((value) => !value)}
            >
              {t('taskMove.banner.skipped', { count: status.skipped.total })}
            </Button>
          )}
        </>
      );
      break;
    }
    case 'failed': {
      const keptHere = status?.error === 'MIGRATION_KEPT_HERE';
      message = keptHere
        ? errorText('MIGRATION_KEPT_HERE')
        : t('taskMove.banner.failed', { name, reason: errorText(status?.error ?? '') });
      description = keptHere ? null : errorDetail;
      const dismiss = () => {
        if (status?.targetSessionId) dismissTaskMove(status.targetSessionId);
        setDismissed(true);
      };
      actions = (
        <>
          {!keptHere && status?.targetDeviceId && (
            <Button size="sm" compact disabled={busy} onClick={() => setRetryDevice(status.targetDeviceId!)}>
              {t('taskMove.banner.retry')}
            </Button>
          )}
          <Button size="sm" compact tone="quiet" onClick={dismiss}>
            {t('taskMove.banner.dismiss')}
          </Button>
        </>
      );
      break;
    }
  }
  return (
    <>
      <div
        role={kind === 'failed' || kind === 'confirming' ? 'alert' : 'status'}
        data-task-move-banner={kind}
        className={cn(
          'mx-auto flex items-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3',
          className,
        )}
        style={style}
      >
        <span
          aria-hidden
          className={cn(
            'mt-0.5 inline-flex shrink-0',
            kind === 'failed' || kind === 'confirming'
              ? 'text-[var(--error-fg)]'
              : 'text-[var(--text-secondary)]',
          )}
        >
          {kind === 'moving' || (kind === 'waiting' && busy) ? (
            <Spinner size={16} />
          ) : kind === 'failed' || kind === 'confirming' ? (
            <AlertCircle size={16} />
          ) : (
            <MonitorUp size={16} />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="break-words text-13 leading-[1.54] text-[var(--text-primary)]">{message}</div>
          {description && (
            <div className="mt-1 text-12 leading-[1.667] text-[var(--text-secondary)]">
              {description}
            </div>
          )}
          {kind === 'moving' && percent !== undefined && (
            <div
              role="progressbar"
              aria-label={t('taskMove.banner.moving', { name })}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--surface-chip)]"
            >
              <div
                className="h-full rounded-full bg-[var(--accent-cta-bg)] transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]"
                style={{ width: `${percent}%` }}
              />
            </div>
          )}
          {showSkipped && status?.skipped && (
            <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto text-12 text-[var(--text-secondary)]">
              {status.skipped.entries.map((entry) => (
                <li key={entry.path} className="break-all">
                  <span className="text-[var(--text-primary)]">{entry.path}</span>
                  {' · '}
                  {t(`taskMigration.skippedReasons.${entry.code}`, { defaultValue: entry.code })}
                </li>
              ))}
              {status.skipped.total > status.skipped.entries.length && (
                <li>
                  {t('taskMigration.skippedMore', {
                    count: status.skipped.total - status.skipped.entries.length,
                  })}
                </li>
              )}
            </ul>
          )}
          {actionError && (
            <div className="mt-1 text-12 leading-[1.667] text-[var(--error-fg)]">
              {errorText(actionError)}
            </div>
          )}
          {actions && <div className="mt-2 flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      </div>
      {retryDevice && (
        <TaskMoveDialog
          session={session}
          initialDeviceId={retryDevice}
          onDismiss={() => {
            setRetryDevice(null);
            refresh();
          }}
        />
      )}
    </>
  );
}
