import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { TASK_MIGRATION_MAX_FILES, type TaskMigrationView } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Select } from '@/components/ui/select';
import {
  SettingsCard,
  SettingsDrawerScope,
  SettingsField,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  isDeviceLinkDirectoryStopped,
  isDeviceLinkPermissionDeniedError,
} from '@/features/device-link/deviceLinkDirectoryGuard';
import {
  canHoldTasks,
  formatTaskMoveBytes,
  readTaskMoveAutoContinue,
  requestTaskMove,
  taskMoveBindingLabel,
  taskMoveErrorCode,
  writeTaskMoveAutoContinue,
} from './taskMoveClient';
import { pluginEngineKeyFromProviderId, pluginEngineProviderId } from '../../../../shared/pluginEngines';
import { moveTaskNow } from './taskMoveDispatch';
import { readWakeableComputers, wakeComputer, wakeFailureText } from './taskMoveWake';

const actionButton = {
  size: 'lg',
  palette: 'confirmation',
  className:
    'h-auto min-h-9 min-w-[96px] max-w-full whitespace-normal [overflow-wrap:anywhere] py-1.5',
} as const;

const MOVE_INFO_REFRESH_MS = 2000;

type Unavailable =
  | 'offline'
  | 'asleep'
  | 'remoteControl'
  | 'upgrade'
  | 'model'
  | 'sourceUpgrade'
  | 'unreachable'
  | 'checking'
  | 'MIGRATION_PEER_REJECTED'
  | 'MIGRATION_NO_SPACE'
  | 'MIGRATION_RELAY_BLOCKED'
  | 'MIGRATION_HOST_NOT_READY';

function unavailableReason(error: unknown): Unavailable {
  const code = taskMoveErrorCode(error);
  switch (code) {
    case 'MIGRATION_UNSUPPORTED':
      return 'upgrade';
    case 'MIGRATION_TARGET_UNREACHABLE':
      return 'offline';
    case 'MIGRATION_PEER_REJECTED':
    case 'MIGRATION_NO_SPACE':
    case 'MIGRATION_RELAY_BLOCKED':
    case 'MIGRATION_HOST_NOT_READY':
      return code;
    default:
      return 'unreachable';
  }
}
interface Candidate {
  device: DeviceLinkDeviceView;
  unavailable: Unavailable | null;
  projects: string[];
  gitMove: boolean;
  hasEngine: boolean;
  anyModel: boolean;
  partialMove: boolean;
}

const noCaps = { projects: [], gitMove: false, hasEngine: false, anyModel: false, partialMove: false };

function offersEngine(session: Session, caps: TaskMigrationView): boolean {
  if (session.agentKind && !caps.agents?.includes(session.agentKind)) return false;
  const engine = pluginEngineKeyFromProviderId(session.providerId);
  return !engine || !!caps.acpProviders?.includes(pluginEngineProviderId(engine));
}

function modelBlock(
  candidate: Candidate,
  source: TaskMigrationView['moveInfo'] | null,
  sourceIsHost: boolean,
  remoteAgent: boolean,
): Unavailable | null {
  if (candidate.hasEngine && !remoteAgent) return null;
  if (!candidate.anyModel) return candidate.device.app === 'cindy-host' ? 'model' : 'upgrade';
  if (!source) return 'checking';
  if (source.anyModel) return null;
  return sourceIsHost ? 'model' : 'sourceUpgrade';
}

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

export const moveDefaultLabelKey = (session: Pick<Session, 'workspaceKind'>) =>
  session.workspaceKind === 'dialogue' ? 'taskMigration.dialogue' : 'taskMigration.newProject';

const listOrder = ({ unavailable }: Candidate) =>
  unavailable === 'remoteControl' ? 2 : unavailable === 'asleep' ? 1 : 0;

function candidateFor(device: DeviceLinkDeviceView): Candidate {
  return {
    device,
    unavailable: !device.online
      ? 'offline'
      : !device.remoteControlEnabled || !device.controlEnabled
        ? 'remoteControl'
        : 'checking',
    ...noCaps,
  };
}

async function inspectCandidate(session: Session, device: DeviceLinkDeviceView): Promise<Candidate> {
  const listed = candidateFor(device);
  if (listed.unavailable !== 'checking') return listed;
  try {
    const caps = await window.electronAPI.deviceLink.taskMigration(
      device.isSelf ? null : device.deviceId,
      { action: 'caps' },
    );
    return {
      device,
      unavailable:
        caps.taskMove !== true || (session.orcaRole === 'lead' && caps.teamMigration !== true)
          ? 'upgrade'
          : null,
      projects: caps.projects ?? [],
      gitMove: caps.gitMove === true,
      hasEngine: offersEngine(session, caps),
      anyModel: caps.anyModel === true,
      partialMove: caps.partialMove === true,
    };
  } catch (error) {
    return { ...listed, unavailable: unavailableReason(error) };
  }
}

export function TaskMoveDialog({
  session,
  initialDeviceId,
  onDismiss,
}: {
  session: Session;
  initialDeviceId?: string;
  onDismiss(): void;
}) {
  const { t } = useTranslation();
  const owner = useRef(getDataOwnerGeneration()).current;
  const live = useRef(true);
  const panel = useRef<HTMLDivElement>(null);
  const current = () => live.current && isDataOwnerGenerationCurrent(owner);
  const [found, setFound] = useState<Candidate[] | null>(null);
  const [modelHost, setModelHost] = useState('');
  const [sourceIsHost, setSourceIsHost] = useState(false);
  const [offlineOpen, setOfflineOpen] = useState<boolean | null>(null);
  const [target, setTarget] = useState(initialDeviceId ?? '');
  const [project, setProject] = useState('');
  const [info, setInfo] = useState<TaskMigrationView['moveInfo'] | null>(null);
  const [sourceError, setSourceError] = useState('');
  const [autoContinue, setAutoContinue] = useState(readTaskMoveAutoContinue);
  const [whenRunning, setWhenRunning] = useState<'wait' | 'stop'>('wait');
  const [estimate, setEstimate] = useState<TaskMigrationView['estimate']>();
  const [estimateError, setEstimateError] = useState('');
  const [wholeEstimate, setWholeEstimate] = useState<TaskMigrationView['estimate']>();
  const [wholeEstimateError, setWholeEstimateError] = useState('');
  const wholeRequested = useRef(false);
  const [wakeable, setWakeable] = useState<ReadonlySet<string>>(new Set());
  const waking = useRef<AbortController | null>(null);
  const [wakingName, setWakingName] = useState('');
  const [wakeError, setWakeError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    live.current = true;
    let disposed = false;
    const alive = () => !disposed && current();
    void (async () => {
      try {
        if (await isDeviceLinkDirectoryStopped()) {
          if (alive()) setFound([]);
          return;
        }
        if (!alive()) return;
        const [list, source] = await Promise.all([
          window.electronAPI.deviceLink.listDevices().catch((err: unknown) => {
            if (isDeviceLinkPermissionDeniedError(err)) {
              return { devices: [] as DeviceLinkDeviceView[] };
            }
            throw err;
          }),
          requestTaskMove(session, { action: 'caps' }),
        ]);
        if (!alive()) return;
        if (source.taskMove !== true) throw new Error('MIGRATION_SOURCE_UNSUPPORTED');
        const devices = list.devices.filter(
          (d) => d.deviceId !== source.deviceId && canHoldTasks(d),
        );
        const host = session.agentDeviceId ?? source.deviceId;
        setModelHost(list.devices.find((d) => d.deviceId === host)?.name ?? '');
        setSourceIsHost(
          list.devices.some((d) => d.deviceId === source.deviceId && d.app === 'cindy-host'),
        );
        const base = devices.map(candidateFor);
        setFound(base);
        void readWakeableComputers(devices).then((ids) => {
          if (alive()) setWakeable(ids);
        });
        base.forEach((candidate, index) => {
          if (candidate.unavailable !== 'checking') return;
          void inspectCandidate(session, candidate.device).then((next) => {
            if (alive()) setFound((prev) => prev && prev.map((c, i) => (i === index ? next : c)));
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
      waking.current?.abort();
    };
  }, [session.id, session.deviceLinkDeviceId]);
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
  const queuedAlong = !!info?.queued && !info.running;
  const blockOf = (candidate: Candidate): Unavailable | null => {
    const sent = candidate.gitMove || !estimate?.changesOnly ? estimate : wholeEstimate;
    return (
      modelBlock(candidate, info, sourceIsHost, !!session.agentDeviceId) ??
      (!candidate.partialMove && (queuedAlong || sent?.leaves) ? 'upgrade' : null)
    );
  };
  const candidates = useMemo(
    () =>
      found?.map((candidate): Candidate => {
        if (candidate.unavailable === 'offline' && wakeable.has(candidate.device.deviceId))
          return { ...candidate, unavailable: 'asleep' };
        return candidate.unavailable === null ? { ...candidate, unavailable: blockOf(candidate) } : candidate;
      }) ?? null,
    [found, wakeable, info, sourceIsHost, session.agentDeviceId, estimate, wholeEstimate],
  );
  useEffect(() => {
    if (!candidates) return;
    const chosen = candidates.find((c) => c.device.deviceId === target);
    if (chosen && [null, 'checking', 'asleep'].includes(chosen.unavailable)) return;
    if (chosen && target === initialDeviceId) return;
    setTarget(candidates.find((c) => c.unavailable === null)?.device.deviceId ?? '');
  }, [candidates, target]);
  useEffect(() => {
    setProject('');
    setError('');
    setWakeError('');
  }, [target]);
  const selected = candidates?.find((c) => c.device.deviceId === target && c.unavailable === null);
  const asleep = candidates?.find((c) => c.device.deviceId === target && c.unavailable === 'asleep');
  const chosenDevice = (selected ?? asleep)?.device;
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
  const wake = async (device: DeviceLinkDeviceView): Promise<boolean> => {
    const attempt = new AbortController();
    waking.current = attempt;
    setWakingName(device.name);
    try {
      const outcome = await wakeComputer(device.deviceId, attempt.signal);
      if (outcome === 'cancelled' || !current()) return false;
      if (outcome !== 'online') {
        setWakeError(wakeFailureText(t, outcome, device.name));
        return false;
      }
      const { devices } = await window.electronAPI.deviceLink.listDevices();
      const listed = devices.find((entry) => entry.deviceId === device.deviceId);
      const next = await inspectCandidate(session, { ...(listed ?? device), online: true });
      if (!current()) return false;
      setFound((prev) => prev && prev.map((c) => (c.device.deviceId === device.deviceId ? next : c)));
      return next.unavailable === null && blockOf(next) === null;
    } finally {
      waking.current = null;
      if (current()) setWakingName('');
    }
  };
  const start = async () => {
    if (!chosenDevice || busy || !current()) return;
    setBusy(true);
    setError('');
    setWakeError('');
    writeTaskMoveAutoContinue(autoContinue);
    try {
      if (!selected && !(await wake(chosenDevice))) return;
      await moveTaskNow(session.id, session.deviceLinkDeviceId, async () => {
        if (!current()) return;
        await requestTaskMove(session, {
          action: 'start',
          sessionId: session.id,
          targetDeviceId: chosenDevice.deviceId,
          targetProject: project || null,
          move: { autoContinue, ...(info?.running ? { whenRunning: info.queued ? 'wait' : whenRunning } : {}) },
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
  const tooManyFiles = shownEstimateError === 'MIGRATION_TOO_MANY_FILES';
  const leaves = shownEstimate?.leaves;
  const notes = [
    leaves === 'files' ? 'leavesFiles' : leaves ? 'leavesRebuildable' : null,
    info?.queued ? (info.running ? 'queued' : 'queuedAlong') : null,
  ].filter((note) => note !== null);
  const estimateText =
    shownEstimateError === 'MIGRATION_TIMEOUT'
      ? t('taskMigration.estimateTimeout')
      : shownEstimateError || leaves === 'files'
        ? ''
        : shownEstimate
          ? t(changesOnly ? 'taskMigration.changesSummary' : 'taskMigration.fileSummary', {
              count: shownEstimate.fileCount,
              size: formatTaskMoveBytes(shownEstimate.bytes),
            })
          : t('taskMigration.estimating');
  const problem = wakeError || error
    ? wakeError || errorText(error)
    : tooManyFiles && !blocked
      ? t('taskMigration.estimateTooManyFiles', { limit: TASK_MIGRATION_MAX_FILES })
      : '';
  const sameRepository = changesOnly && session.workspaceKind !== 'dialogue';
  const borrowsModel =
    !!selected && !!modelHost && !selected.hasEngine && selected.device.deviceId !== session.agentDeviceId;
  const reachable = [...(candidates ?? [])]
    .filter((c) => c.unavailable !== 'offline')
    .sort((a, b) => listOrder(a) - listOrder(b));
  const offline = candidates?.filter((c) => c.unavailable === 'offline') ?? [];
  const showOffline =
    !reachable.length ||
    (offlineOpen ?? offline.some((c) => c.device.deviceId === initialDeviceId));
  const movingBindings = info?.bindings.filter((binding) => binding.moves) ?? [];
  const stayingBindings = info?.bindings.filter((binding) => !binding.moves) ?? [];
  const deviceRow = ({ device, unavailable }: Candidate) => {
    const selectable = unavailable === null || unavailable === 'asleep';
    const checked = device.deviceId === target && selectable;
    const muted = !selectable && unavailable !== 'checking';
    const refusal = muted && unavailable.startsWith('MIGRATION_');
    return (
      <SettingsRow
        key={device.deviceId}
        role="radio"
        aria-checked={checked}
        disabled={!selectable || busy}
        onClick={() => setTarget(device.deviceId)}
        className={cn('min-h-10 py-2', muted && 'opacity-100', checked && 'bg-[var(--surface-hover)]')}
        lead={
          <span
            aria-hidden
            data-task-move-device-icon="true"
            className={cn(
              'inline-flex h-4 w-4 items-center justify-center',
              muted ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]',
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
              size={16}
            />
          </span>
        }
        title={muted ? <span className="text-[var(--text-secondary)]">{device.name}</span> : device.name}
        tag={device.isSelf ? t('settings.devices.thisDevice') : undefined}
        hint={refusal ? errorText(unavailable) : unavailable === 'asleep' ? t('taskMove.wakes') : undefined}
        trailing={
          unavailable === 'checking' ? (
            <Spinner size={14} role="status" aria-label={t('taskMove.loading')} className="text-[var(--text-tertiary)]" />
          ) : checked ? (
            <Check size={16} aria-hidden className="shrink-0 text-[var(--text-primary)]" />
          ) : muted && !refusal ? (
            <span className="max-w-[55%] text-right text-12 leading-[1.33] text-[var(--text-tertiary)]">
              {t(`taskMove.dialog.unavailable.${unavailable}`)}
            </span>
          ) : undefined
        }
      />
    );
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && (!busy || wakingName)) onDismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
          onClick={(e) => e.stopPropagation()}
        />
        <Dialog.Content
          ref={panel}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            panel.current?.focus();
          }}
          className="modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[calc(100vh-64px)] w-[calc(100%-32px)] max-w-[480px] -translate-x-1/2 -translate-y-1/2 flex-col p-4 outline-none [-webkit-app-region:no-drag]"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <Dialog.Title className="text-lg font-medium text-[var(--confirm-title)]">
            {t('taskMove.dialog.title')}
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-[var(--confirm-desc)]">
            {t('taskMove.dialog.description')}
          </Dialog.Description>
          <div className="-mx-4 mt-4 min-h-0 flex-1 overflow-y-auto pl-4 pr-1 [scrollbar-gutter:stable]">
            {blocked ? (
              <p role="alert" className="text-sm text-[var(--error-fg)]">
                {blocked === 'MIGRATION_SOURCE_UNSUPPORTED'
                  ? t('taskMove.dialog.sourceUpgrade')
                  : errorText(blocked)}
              </p>
            ) : (
              <SettingsDrawerScope>
                <div className="flex flex-col gap-5">
                  <SettingsSection
                    title={t('taskMove.dialog.device')}
                    caption={
                      borrowsModel
                        ? t('taskMove.dialog.borrowsModel', { name: selected.device.name, source: modelHost })
                        : undefined
                    }
                  >
                    {candidates?.length === 0 ? (
                      <p className="text-13 text-[var(--text-secondary)]">{t('taskMigration.noDevices')}</p>
                    ) : (
                      <SettingsCard role="radiogroup" aria-label={t('taskMove.dialog.device')}>
                        {candidates === null && (
                          <SettingsRow
                            role="status"
                            title={t('taskMove.loading')}
                            trailing={<Spinner size={14} className="text-[var(--text-tertiary)]" />}
                          />
                        )}
                        {reachable.map(deviceRow)}
                        {!!offline.length && !!reachable.length && (
                          <SettingsRow
                            aria-expanded={showOffline}
                            className="min-h-10 py-2"
                            onClick={() => setOfflineOpen(!showOffline)}
                            title={
                              <span className="font-normal text-[var(--text-secondary)]">
                                {t('taskMove.dialog.offlineCount', { count: offline.length })}
                              </span>
                            }
                            trailing={
                              <ChevronDown
                                size={14}
                                aria-hidden
                                className={cn(
                                  'shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)]',
                                  showOffline && 'rotate-180',
                                )}
                              />
                            }
                          />
                        )}
                        {!!offline.length && (
                          <Collapse open={showOffline} className="border-t border-[var(--border-default)]">
                            {offline.map(deviceRow)}
                          </Collapse>
                        )}
                      </SettingsCard>
                    )}
                  </SettingsSection>
                  {!!notes.length && (
                    <div className="space-y-1 text-13 leading-[1.5] text-[var(--text-secondary)]">
                      {notes.map((note) => (
                        <p key={note}>{t(`taskMove.dialog.${note}`)}</p>
                      ))}
                    </div>
                  )}
                  <SettingsCard>
                    <SettingsField
                      title={t('taskMigration.project')}
                      hint={t(
                        sameRepository && !project
                          ? 'taskMigration.sameRepositoryHint'
                          : 'taskMigration.newFolder',
                      )}
                    >
                      <Select
                        label={t('taskMigration.project')}
                        value={project || '__default__'}
                        disabled={!selected || busy}
                        options={[
                          {
                            value: '__default__',
                            label: t(
                              sameRepository
                                ? 'taskMigration.sameRepository'
                                : moveDefaultLabelKey(session),
                            ),
                          },
                          ...(selected?.projects ?? []).map((p) => ({ value: p, label: p })),
                        ]}
                        onValueChange={(value) => setProject(value === '__default__' ? '' : value)}
                      />
                    </SettingsField>
                    <SettingsRow
                      title={t('taskMove.dialog.autoContinue')}
                      hint={t(
                        autoContinue
                          ? 'taskMove.dialog.autoContinueOn'
                          : 'taskMove.dialog.autoContinueOff',
                      )}
                      trailing={
                        <Switch
                          aria-label={t('taskMove.dialog.autoContinue')}
                          checked={autoContinue}
                          disabled={busy}
                          onCheckedChange={setAutoContinue}
                        />
                      }
                    />
                  </SettingsCard>
                  {info?.running && !info.queued && (
                    <SettingsSection title={t('taskMove.dialog.running')}>
                      <SettingsCard role="radiogroup" aria-label={t('taskMove.dialog.running')}>
                        {(['wait', 'stop'] as const).map((value) => (
                          <SettingsRow
                            key={value}
                            role="radio"
                            aria-checked={whenRunning === value}
                            disabled={busy}
                            onClick={() => setWhenRunning(value)}
                            className={cn('min-h-10 py-2', whenRunning === value && 'bg-[var(--surface-hover)]')}
                            title={t(`taskMove.dialog.whenRunning.${value}`)}
                            trailing={
                              whenRunning === value ? (
                                <Check size={16} aria-hidden className="shrink-0 text-[var(--text-primary)]" />
                              ) : undefined
                            }
                          />
                        ))}
                      </SettingsCard>
                    </SettingsSection>
                  )}
                  {(
                    [
                      ['bindingsMove', movingBindings],
                      ['bindings', stayingBindings],
                    ] as const
                  ).map(
                    ([heading, bindings]) =>
                      !!bindings.length && (
                        <div key={heading} className="text-13 leading-[1.5]">
                          <p className="text-[var(--text-primary)]">{t(`taskMove.dialog.${heading}`)}</p>
                          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[var(--text-secondary)]">
                            {bindings.map((binding, index) => (
                              <li key={`${binding.kind}:${binding.name ?? ''}:${index}`}>
                                {taskMoveBindingLabel(t, binding)}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ),
                  )}
                  <div className="space-y-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
                    {!tooManyFiles && estimateText && <p>{estimateText}</p>}
                    <p>{t('taskMove.dialog.leavesBehind')}</p>
                  </div>
                </div>
              </SettingsDrawerScope>
            )}
          </div>
          {problem && (
            <p role="alert" className="mt-4 max-h-[25vh] shrink-0 overflow-y-auto text-13 leading-[1.5] text-[var(--error-fg)]">
              {problem}
            </p>
          )}
          <div className="mt-5 flex flex-wrap justify-end gap-2.5">
            <Button {...actionButton} variant="secondary" disabled={busy && !wakingName} onClick={onDismiss}>
              {t('taskMigration.cancel')}
            </Button>
            {!blocked && (
              <Button
                {...actionButton}
                disabled={!chosenDevice || !info || tooManyFiles || busy}
                onClick={() => void start()}
              >
                {wakingName
                  ? t('taskMove.dialog.waking', { name: wakingName })
                  : chosenDevice
                    ? t('taskMove.dialog.start', { name: chosenDevice.name })
                    : t('taskMove.dialog.choose')}
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
