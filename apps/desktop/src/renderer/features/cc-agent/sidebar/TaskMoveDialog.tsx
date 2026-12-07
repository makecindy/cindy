import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { TASK_MIGRATION_MAX_FILES, type TaskMigrationView } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import { FormField } from '@/components/ui/form-field';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  formatTaskMoveBytes,
  readTaskMoveAutoContinue,
  requestTaskMove,
  taskMoveBindingLabel,
  taskMoveErrorCode,
  writeTaskMoveAutoContinue,
} from './taskMoveClient';
import { moveTaskNow } from './taskMoveDispatch';

// Same action-button treatment as the shared confirm dialog: this dialog paints the
// confirmation surface, where the default button palette has almost no contrast.
const actionButton = {
  size: 'lg',
  palette: 'confirmation',
  className:
    'h-auto min-h-9 min-w-[96px] max-w-full whitespace-normal [overflow-wrap:anywhere] py-1.5',
} as const;

/** How often the open dialog checks again whether the task is running. */
const MOVE_INFO_REFRESH_MS = 2000;

/** Why a computer cannot take the task, or null when it can. */
type Unavailable = 'offline' | 'remoteControl' | 'upgrade' | 'model' | 'unreachable' | 'checking';
interface Candidate {
  device: DeviceLinkDeviceView;
  unavailable: Unavailable | null;
  projects: string[];
  /** Takes a repository's changes alone and rebuilds the rest from its remote. */
  gitMove: boolean;
}

/** A well-formed estimate from the source, else throws so the dialog shows no numbers. */
const checkedEstimate = (value: TaskMigrationView['estimate']) => {
  if (
    !value ||
    !Number.isSafeInteger(value.fileCount) ||
    !Number.isSafeInteger(value.bytes) ||
    value.fileCount < 0 ||
    value.bytes < 0
  )
    throw new Error('MIGRATION_FAILED');
  return value;
};

/** Without a chosen project, a chat stays a chat and a project task gets a new project folder. */
export const moveDefaultLabelKey = (session: Pick<Session, 'workspaceKind'>) =>
  session.workspaceKind === 'dialogue' ? 'taskMigration.dialogue' : 'taskMigration.newProject';

/**
 * "Continue on another computer": pick a computer and how the task arrives. Starting closes the
 * dialog; the banner on the task follows the move from there.
 */
export function TaskMoveDialog({
  session,
  initialDeviceId,
  onDismiss,
}: {
  session: Session;
  /** Preselected computer: picked in the Move menu, or when trying a failed move again. */
  initialDeviceId?: string;
  onDismiss(): void;
}) {
  const { t } = useTranslation();
  const owner = useRef(getDataOwnerGeneration()).current;
  const live = useRef(true);
  const current = () => live.current && isDataOwnerGenerationCurrent(owner);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [target, setTarget] = useState(initialDeviceId ?? '');
  const [project, setProject] = useState('');
  const [info, setInfo] = useState<TaskMigrationView['moveInfo'] | null>(null);
  const [sourceError, setSourceError] = useState('');
  const [autoContinue, setAutoContinue] = useState(readTaskMoveAutoContinue);
  const [whenRunning, setWhenRunning] = useState<'wait' | 'stop'>('wait');
  const [estimate, setEstimate] = useState<TaskMigrationView['estimate']>();
  const [estimateError, setEstimateError] = useState('');
  /** The whole folder, counted only for a computer that would receive it all. */
  const [wholeEstimate, setWholeEstimate] = useState<TaskMigrationView['estimate']>();
  const [wholeEstimateError, setWholeEstimateError] = useState('');
  const wholeRequested = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    live.current = true;
    let disposed = false;
    const alive = () => !disposed && current();
    const team = session.orcaRole === 'lead';
    void (async () => {
      try {
        const [list, source] = await Promise.all([
          window.electronAPI.deviceLink.listDevices(),
          requestTaskMove(session, { action: 'caps' }),
        ]);
        if (!alive()) return;
        if (source.taskMove !== true) throw new Error('MIGRATION_SOURCE_UNSUPPORTED');
        const devices = list.devices.filter(
          (d) => d.deviceId !== source.deviceId && !['ios', 'android'].includes(d.platform ?? ''),
        );
        const base = devices.map(
          (device): Candidate => ({
            device,
            unavailable: !device.online
              ? 'offline'
              : !device.remoteControlEnabled || !device.controlEnabled
                ? 'remoteControl'
                : 'checking',
            projects: [],
            gitMove: false,
          }),
        );
        setCandidates(base);
        // Each computer answers for itself; one slow or old computer never holds up the rest.
        base.forEach((candidate, index) => {
          if (candidate.unavailable !== 'checking') return;
          const { device } = candidate;
          void window.electronAPI.deviceLink
            .taskMigration(device.isSelf ? null : device.deviceId, { action: 'caps' })
            .then(
              (caps): Candidate => ({
                device,
                unavailable:
                  caps.taskMove !== true || (team && caps.teamMigration !== true)
                    ? 'upgrade'
                    : session.agentKind && !caps.agents?.includes(session.agentKind)
                      ? 'model'
                      : null,
                projects: caps.projects ?? [],
                gitMove: caps.gitMove === true,
              }),
              (e: unknown): Candidate => ({
                device,
                unavailable:
                  taskMoveErrorCode(e) === 'MIGRATION_UNSUPPORTED' ? 'upgrade' : 'unreachable',
                projects: [],
                gitMove: false,
              }),
            )
            .then((next) => {
              if (!alive()) return;
              setCandidates((prev) => prev && prev.map((c, i) => (i === index ? next : c)));
            });
        });
      } catch (e) {
        if (alive()) setSourceError(taskMoveErrorCode(e));
      }
    })();
    void requestTaskMove(session, { action: 'move-info', sessionId: session.id })
      .then((view) => {
        if (alive()) setInfo(view.moveInfo ?? { running: false, bindings: [] });
      })
      .catch((e: unknown) => {
        if (alive()) setSourceError((prev) => prev || taskMoveErrorCode(e));
      });
    // A repository whose changes can go alone is counted that way; see `wholeEstimate`.
    void requestTaskMove(session, { action: 'estimate', sessionId: session.id, changesOnly: true })
      .then((view) => {
        const value = checkedEstimate(view.estimate);
        if (alive()) setEstimate(value);
      })
      .catch((e: unknown) => {
        if (alive()) setEstimateError(taskMoveErrorCode(e));
      });
    return () => {
      disposed = true;
      live.current = false;
    };
  }, [session.id, session.deviceLinkDeviceId]);
  // A turn can start or end while the dialog is open: keep asking, so the "task is running"
  // choice appears and disappears with it. The move itself checks again when it starts.
  // Paused while the window is hidden; asks right away when it shows again.
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let asking = false;
    let windowHidden = isWindowHidden();
    const hidden = () => windowHidden || document.visibilityState === 'hidden';
    const later = () => {
      window.clearTimeout(timer);
      if (!disposed && !hidden()) timer = window.setTimeout(ask, MOVE_INFO_REFRESH_MS);
    };
    const ask = () => {
      if (disposed || asking || hidden()) return;
      asking = true;
      void requestTaskMove(session, { action: 'move-info', sessionId: session.id })
        .then((view) => {
          const next = view.moveInfo;
          if (disposed || !current() || !next) return;
          setInfo((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        })
        .catch(() => {})
        .finally(() => {
          asking = false;
          later();
        });
    };
    const onVisibility = () => {
      if (hidden()) window.clearTimeout(timer);
      else ask();
    };
    later();
    document.addEventListener('visibilitychange', onVisibility);
    const unsubscribe = window.electronAPI.onWindowHiddenChange?.((next) => {
      windowHidden = next;
      onVisibility();
    });
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribe?.();
    };
  }, [session.id, session.deviceLinkDeviceId]);
  // The first computer that can take the task, unless the user already chose one. A computer
  // picked before the dialog opened stays chosen even when it cannot take the task, so its reason
  // shows instead of another computer quietly taking its place.
  useEffect(() => {
    if (!candidates) return;
    const chosen = candidates.find((c) => c.device.deviceId === target);
    if (chosen && (chosen.unavailable === null || chosen.unavailable === 'checking')) return;
    if (chosen && target === initialDeviceId) return;
    setTarget(candidates.find((c) => c.unavailable === null)?.device.deviceId ?? '');
  }, [candidates, target]);
  useEffect(() => setProject(''), [target]);
  const selected = candidates?.find((c) => c.device.deviceId === target && c.unavailable === null);
  // Only the changes go when the source can send them alone and the chosen computer takes them.
  const changesOnly = !!estimate?.changesOnly && selected?.gitMove !== false;
  const needsWholeEstimate = !!estimate?.changesOnly && selected?.gitMove === false;
  useEffect(() => {
    if (!needsWholeEstimate || wholeRequested.current) return;
    wholeRequested.current = true;
    void requestTaskMove(session, { action: 'estimate', sessionId: session.id })
      .then((view) => {
        const value = checkedEstimate(view.estimate);
        if (current()) setWholeEstimate(value);
      })
      .catch((e: unknown) => {
        if (current()) setWholeEstimateError(taskMoveErrorCode(e));
      });
  }, [needsWholeEstimate]);
  const blocked = sourceError || info?.blocked || '';
  const start = async () => {
    if (!selected || busy || !current()) return;
    setBusy(true);
    setError('');
    writeTaskMoveAutoContinue(autoContinue);
    try {
      await moveTaskNow(session.id, session.deviceLinkDeviceId, async () => {
        if (!current()) return;
        await requestTaskMove(session, {
          action: 'start',
          sessionId: session.id,
          targetDeviceId: selected.device.deviceId,
          targetProject: project || null,
          move: { autoContinue, ...(info?.running ? { whenRunning } : {}) },
        });
      });
      if (current()) onDismiss();
    } catch (e) {
      if (current()) setError(taskMoveErrorCode(e));
    } finally {
      if (current()) setBusy(false);
    }
  };
  const errorText = (code: string) =>
    t(`taskMigration.errors.${code}`, { defaultValue: t('taskMigration.failed', { code }) });
  const shownEstimate = needsWholeEstimate ? wholeEstimate : estimate;
  const shownEstimateError = needsWholeEstimate ? wholeEstimateError : estimateError;
  const estimateText =
    shownEstimateError === 'MIGRATION_TOO_MANY_FILES'
      ? t('taskMigration.estimateTooManyFiles', { limit: TASK_MIGRATION_MAX_FILES })
      : shownEstimateError === 'MIGRATION_TIMEOUT'
        ? t('taskMigration.estimateTimeout')
        : shownEstimateError
          ? null
          : shownEstimate
            ? t(changesOnly ? 'taskMigration.changesSummary' : 'taskMigration.fileSummary', {
                count: shownEstimate.fileCount,
                size: formatTaskMoveBytes(shownEstimate.bytes),
              })
            : t('taskMigration.estimating');
  // Lands in the same repository there when only the changes go and no project is chosen.
  const sameRepository = changesOnly && session.workspaceKind !== 'dialogue';
  const name = selected
    ? selected.device.name
    : t('taskMigration.selectedComputer');
  const movingBindings = info?.bindings.filter((binding) => binding.moves) ?? [];
  const stayingBindings = info?.bindings.filter((binding) => !binding.moves) ?? [];
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onDismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
          onClick={(e) => e.stopPropagation()}
        />
        <Dialog.Content
          className="modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[calc(100vh-64px)] w-[calc(100%-32px)] max-w-[480px] -translate-x-1/2 -translate-y-1/2 flex-col p-4 [-webkit-app-region:no-drag]"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          // 按 DESIGN.md 关闭规则:点遮罩不关闭,只能用取消按钮或 Esc。
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <Dialog.Title className="text-lg font-medium text-[var(--confirm-title)]">
            {t('taskMove.dialog.title')}
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-[var(--confirm-desc)]">
            {t('taskMove.dialog.description')}
          </Dialog.Description>
          <div className="-mx-1 mt-4 min-h-0 flex-1 overflow-y-auto px-1">
            {blocked ? (
              <p role="alert" className="text-sm text-[var(--error-fg)]">
                {blocked === 'MIGRATION_SOURCE_UNSUPPORTED'
                  ? t('taskMove.dialog.sourceUpgrade')
                  : errorText(blocked)}
              </p>
            ) : (
              <>
                <p className="mb-2 text-13 font-medium text-[var(--confirm-title)]">
                  {t('taskMove.dialog.device')}
                </p>
                {candidates === null ? (
                  <p role="status" className="text-sm text-[var(--confirm-desc)]">
                    {t('taskMove.loading')}
                  </p>
                ) : candidates.length === 0 ? (
                  <p className="text-sm text-[var(--confirm-desc)]">{t('taskMigration.noDevices')}</p>
                ) : (
                  <div
                    role="radiogroup"
                    aria-label={t('taskMove.dialog.device')}
                    className="flex flex-col gap-1"
                  >
                    {candidates.map(({ device, unavailable }) => {
                      const checked = device.deviceId === target && unavailable === null;
                      const disabled = unavailable !== null || busy;
                      return (
                        <button
                          key={device.deviceId}
                          type="button"
                          role="radio"
                          aria-checked={checked}
                          disabled={disabled}
                          onClick={() => setTarget(device.deviceId)}
                          className={cn(
                            'flex min-h-10 w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors duration-[var(--motion-fast)]',
                            checked
                              ? 'border-[var(--switch-track-on)]'
                              : 'border-[var(--border-default)] enabled:hover:bg-[var(--surface-hover)]',
                            'disabled:cursor-not-allowed',
                          )}
                        >
                          <span
                            aria-hidden
                            className={cn(
                              'relative h-[18px] w-[18px] shrink-0 rounded-full border-[1.5px]',
                              checked
                                ? 'border-[var(--switch-track-on)] after:absolute after:inset-[3px] after:rounded-full after:bg-[var(--switch-track-on)]'
                                : 'border-[var(--text-tertiary)]',
                              disabled && 'opacity-50',
                            )}
                          />
                          <span
                            aria-hidden
                            data-task-move-device-icon="true"
                            className={cn(
                              'inline-flex h-4 w-4 shrink-0 items-center justify-center text-[var(--text-secondary)]',
                              disabled && 'opacity-50',
                            )}
                          >
                            <DeviceIcon
                              deviceId={device.deviceId}
                              platform={device.platform}
                              isMobile={false}
                              modelLabel={device.deviceInfo?.modelLabel}
                              osVersion={device.deviceInfo?.osVersion}
                              name={device.isSelf ? device.selfName || device.name : device.name}
                              app={device.app}
                              size={14}
                            />
                          </span>
                          {/* On a narrow window the reason wraps under the name instead of cutting it. */}
                          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                            <span
                              className={cn(
                                'min-w-0 max-w-full truncate text-sm text-[var(--confirm-title)]',
                                disabled && 'opacity-60',
                              )}
                              title={device.name}
                            >
                              {device.name}
                              {device.isSelf && (
                                <span className="ml-1.5 text-xs text-[var(--confirm-desc)]">
                                  {t('settings.devices.thisDevice')}
                                </span>
                              )}
                            </span>
                            {unavailable && (
                              <span className="ml-auto text-xs text-[var(--confirm-desc)]">
                                {unavailable === 'checking'
                                  ? t('taskMove.loading')
                                  : t(`taskMove.dialog.unavailable.${unavailable}`)}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {selected && (
                  <div className="mt-3">
                    <FormField
                      label={t('taskMigration.project')}
                      hint={t(
                        sameRepository && !project
                          ? 'taskMigration.sameRepositoryHint'
                          : 'taskMigration.newFolder',
                      )}
                    >
                      {(control) => (
                        <Select
                          {...control}
                          label={t('taskMigration.project')}
                          value={project || '__default__'}
                          disabled={busy}
                          options={[
                            {
                              value: '__default__',
                              label: t(
                                sameRepository
                                  ? 'taskMigration.sameRepository'
                                  : moveDefaultLabelKey(session),
                              ),
                            },
                            ...selected.projects.map((p) => ({ value: p, label: p })),
                          ]}
                          onValueChange={(value) => setProject(value === '__default__' ? '' : value)}
                        />
                      )}
                    </FormField>
                  </div>
                )}
                <label className="mt-4 flex cursor-pointer items-start gap-2">
                  <Checkbox
                    className="mt-0.5"
                    checked={autoContinue}
                    disabled={busy}
                    onChange={(e) => setAutoContinue(e.currentTarget.checked)}
                  />
                  <span className="flex flex-col gap-0.5">
                    <span className="text-sm text-[var(--confirm-title)]">
                      {t('taskMove.dialog.autoContinue')}
                    </span>
                    <span className="text-xs text-[var(--confirm-desc)]">
                      {t(
                        autoContinue
                          ? 'taskMove.dialog.autoContinueOn'
                          : 'taskMove.dialog.autoContinueOff',
                      )}
                    </span>
                  </span>
                </label>
                {info?.running && (
                  <div
                    role="radiogroup"
                    aria-label={t('taskMove.dialog.running')}
                    className="mt-4 flex flex-col gap-2"
                  >
                    <p className="text-13 font-medium text-[var(--confirm-title)]">
                      {t('taskMove.dialog.running')}
                    </p>
                    {(['wait', 'stop'] as const).map((value) => (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={whenRunning === value}
                        disabled={busy}
                        onClick={() => setWhenRunning(value)}
                        className="flex items-start gap-2 text-left"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            'relative mt-px h-[18px] w-[18px] shrink-0 rounded-full border-[1.5px]',
                            whenRunning === value
                              ? 'border-[var(--switch-track-on)] after:absolute after:inset-[3px] after:rounded-full after:bg-[var(--switch-track-on)]'
                              : 'border-[var(--text-tertiary)]',
                          )}
                        />
                        <span className="text-sm text-[var(--confirm-title)]">
                          {t(`taskMove.dialog.whenRunning.${value}`)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {(
                  [
                    ['bindingsMove', movingBindings],
                    ['bindings', stayingBindings],
                  ] as const
                ).map(
                  ([heading, bindings]) =>
                    !!bindings.length && (
                      <div key={heading} className="mt-4 text-sm">
                        <p className="text-[var(--confirm-title)]">
                          {t(`taskMove.dialog.${heading}`)}
                        </p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[var(--confirm-desc)]">
                          {bindings.map((binding, index) => (
                            <li key={`${binding.kind}:${binding.name ?? ''}:${index}`}>
                              {taskMoveBindingLabel(t, binding)}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ),
                )}
                <p className="mt-4 text-xs text-[var(--confirm-desc)]">
                  {t('taskMove.dialog.leavesBehind')}
                  {estimateText ? ` ${estimateText}` : ''}
                </p>
              </>
            )}
            {error && (
              <p role="alert" className="mt-3 text-sm text-[var(--error-fg)]">
                {errorText(error)}
              </p>
            )}
          </div>
          <div className="mt-6 flex flex-wrap justify-end gap-2.5">
            <Button {...actionButton} variant="secondary" disabled={busy} onClick={onDismiss}>
              {t('taskMigration.cancel')}
            </Button>
            {!blocked && (
              <Button
                {...actionButton}
                disabled={!selected || !info || busy}
                onClick={() => void start()}
              >
                {t('taskMove.dialog.start', { name })}
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
