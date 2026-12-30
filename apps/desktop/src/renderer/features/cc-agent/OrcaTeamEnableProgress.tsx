import { Check, Clock3, Minus, TriangleAlert } from 'lucide-react';
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { getWorkerCreationErrorMessage, remoteWorkerProjectFailure } from './collaborationErrors';
import type { OrcaQueuedMemberProgress } from './orcaMemberCreationQueue';
import { getTeamEnableDisplay, orcaTeamEnableRuns, type TeamEnableRun } from './orcaTeamEnableRun';
import { useWorkerProjection } from './hooks/workerProjectionStore';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { usesCompanionModel, type WorkerTeamCanvas, type WorkerTeamDraft } from './workerTeamDraft';

export interface WorkerTeamCreationProgress {
  draft: WorkerTeamDraft;
  canvas?: WorkerTeamCanvas;
  leadTitle: string;
  headingStatus?: string;
  running: boolean;
  activeCreationDeviceIds: ReadonlySet<string | null>;
  memberStatus: ReadonlyMap<string, ReactNode>;
  memberDisplay?: ReadonlyMap<string, ReturnType<typeof getTeamEnableDisplay>['members'][number]>;
  existingNames?: ReadonlyMap<string, string>;
  details: (onOpenLimitSettings?: (runningRunId?: string) => void) => ReactNode;
  actions: ReactNode;
  onClose: () => void;
  onEscape: () => void;
  onSwitchToSingle: () => void;
}

const subscribeEmpty = () => () => {};
const readEmpty = () => undefined;

const statusStyle = {
  pending: [Clock3, 'text-[var(--text-secondary)]'],
  created: [Check, 'text-[var(--status-success)]'],
  'not-created': [TriangleAlert, 'text-[var(--error-fg)]'],
  uncertain: [TriangleAlert, 'text-[var(--warning-fg)]'],
  'not-started': [Minus, 'text-[var(--text-secondary)]'],
} as const;

export function TeamCreationSpinner({ size = 12 }: { size?: number }) {
  return <Spinner size={size} className="worker-team-creation-spinner" aria-hidden />;
}

function MemberCreationStatus({ status, iconOnly = false }: {
  status: OrcaQueuedMemberProgress['progress']['status'];
  iconOnly?: boolean;
}) {
  const { t } = useTranslation();
  const label = t(`orca.teamProgress.status.${status}`);
  const statusRef = useRef<HTMLSpanElement>(null);
  const previousStatus = useRef(status);
  useLayoutEffect(() => {
    statusRef.current?.toggleAttribute('data-just-created', previousStatus.current === 'creating' && status === 'created');
    previousStatus.current = status;
  }, [status]);
  const [Icon, color] = status === 'creating'
    ? [TeamCreationSpinner, 'text-[var(--status-info)]'] as const
    : statusStyle[status];
  const indicator = <span ref={statusRef} title={iconOnly ? '' : undefined}
    className={cn('worker-team-member-status inline-flex items-center gap-1', color)}>
    <Icon size={12} className="shrink-0" aria-hidden />
    {iconOnly ? <span className="sr-only">{label}</span> : label}
  </span>;
  return iconOnly ? <Tip text={label}>{indicator}</Tip> : indicator;
}

function ProgressWarning({ children }: { children: ReactNode }) {
  return <p className="flex min-w-0 items-start gap-1.5 text-12 text-[var(--text-secondary)]">
    <TriangleAlert size={14} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" aria-hidden />
    <span>{children}</span>
  </p>;
}

export function useOrcaTeamCanvasProgress(run: TeamEnableRun | undefined, {
  leadTitle, appending = false, onBackground, onClose, onEscape, onDone, onEdit, onOpenVerifiedTeam, onSwitchToSingle,
}: {
  leadTitle?: string;
  appending?: boolean;
  onBackground: () => void;
  onClose: () => void;
  onEscape: () => void;
  onDone: () => boolean | Promise<boolean>;
  onEdit?: () => void;
  onOpenVerifiedTeam?: () => Promise<void>;
  onSwitchToSingle: () => void;
}): WorkerTeamCreationProgress | undefined {
  const { t } = useTranslation();
  const queue = run?.queue;
  const snapshot = useSyncExternalStore(queue?.subscribe ?? subscribeEmpty, queue?.getSnapshot ?? readEmpty);
  const { workers } = useWorkerProjection(snapshot?.leadSessionId ?? undefined);
  const subscribeRun = run ? orcaTeamEnableRuns.subscribe : subscribeEmpty;
  const leadInputSent = useSyncExternalStore(subscribeRun, () => !!run && orcaTeamEnableRuns.hasSentLeadInput(run));
  const firstAssignmentConfirmed = useSyncExternalStore(subscribeRun, () => !!run && orcaTeamEnableRuns.hasConfirmedFirstAssignment(run));
  const appendedAssignmentReceipts = useSyncExternalStore(subscribeRun, () => run && orcaTeamEnableRuns.getAppendedAssignmentReceipts(run));
  useSyncExternalStore(queue ? revokedDevicesStore.subscribe : subscribeEmpty, queue ? revokedDevicesStore.getSnapshot : readEmpty);
  const [reconciliation, setReconciliation] = useState<{ queue: typeof queue; checking: boolean } | null>(null);
  const [completingQueue, setCompletingQueue] = useState<typeof queue>();
  const mountedRef = useRef(false);
  const completionRef = useRef<{ run: TeamEnableRun; leadSessionId: string | null } | null>(null);
  const leadSessionId = snapshot?.leadSessionId;
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; completionRef.current = null; };
  }, []);
  useLayoutEffect(() => {
    const pending = completionRef.current;
    if (!pending || !run || (pending.run === run && pending.leadSessionId === leadSessionId)) return;
    completionRef.current = null;
    setCompletingQueue(current => current === pending.run.queue ? undefined : current);
  }, [run, leadSessionId]);
  if (!run || !queue || !snapshot) return;

  const { members, draft, canvas } = run;
  const leadComputer = canvas?.lead.computer;
  const leadComputerName = leadComputer && !leadComputer.nameIsFallback ? leadComputer.name : undefined;
  const running = snapshot.status !== 'finished';
  const uncertain = snapshot.members.some(({ progress }) => progress.status === 'uncertain');
  const createdCount = snapshot.members.filter(({ progress }) => progress.status === 'created').length;
  const aboveSoftLimit = snapshot.members.some(({ progress }) => progress.status === 'created' && progress.softLimitExceeded);
  const retryable = new Set(snapshot.members.filter(({ id }) => isOrcaTeamModeEnabled() && queue.canRetry(id)).map(({ id }) => id));
  const checked = reconciliation?.queue === queue;
  const checking = checked && reconciliation?.checking === true;
  const completing = completingQueue === queue;
  const activeCreationDeviceIds = new Set(snapshot.members.flatMap(({ progress }, index) =>
    progress.status === 'creating' ? [members[index].form.executionDeviceId ?? null] : []));
  const memberStatus = new Map(snapshot.members.map(({ id, progress }) => [id, <MemberCreationStatus status={progress.status} iconOnly />]));
  const { members: display, existingNames } = getTeamEnableDisplay(run, snapshot, t, workers);
  const memberDisplay = new Map(snapshot.members.map(({ id }, index) => [id, display[index]]));
  const counts = { created: createdCount, total: members.length };
  const title = leadTitle || run.leadTitle || canvas?.lead.name || t('ccAgent.common.unnamedSession');
  const summary = t('orca.teamProgress.summary', counts);
  const headingStatus = appending ? (running ? t('orca.teamProgress.headingCreating', counts) : summary) : undefined;
  const finish = async (afterDone?: () => void) => {
    if (completing || completionRef.current?.run === run) return;
    const request = { run, leadSessionId: snapshot.leadSessionId };
    const owner = getDataOwnerGeneration();
    completionRef.current = request;
    setCompletingQueue(queue);
    try {
      const completed = await onDone();
      if (completed === true && mountedRef.current && completionRef.current === request
        && isDataOwnerGenerationCurrent(owner)) afterDone?.();
    } catch {
      return;
    } finally {
      if (completionRef.current === request) {
        completionRef.current = null;
        setCompletingQueue(current => current === queue ? undefined : current);
      }
    }
  };
  const details = (onOpenLimitSettings?: (runningRunId?: string) => void) => <>
    <h2 className="text-14 font-semibold">{t('orca.teamProgress.title')}</h2>
    <p className="mt-1 text-12 tabular-nums text-[var(--text-secondary)]" aria-live="polite">{summary}</p>
    <div
      className="mt-3 h-1 overflow-hidden rounded-full bg-[var(--surface-chip)]"
      role="progressbar"
      aria-label={t('orca.teamProgress.title')}
      aria-valuemin={0}
      aria-valuemax={members.length}
      aria-valuenow={createdCount}
    >
      <div className="worker-team-progress-fill h-full bg-[var(--status-info)]" style={{ width: `${100 * createdCount / Math.max(1, members.length)}%` }} />
    </div>
    {aboveSoftLimit && <div className="mt-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <ProgressWarning>{t('orca.teamProgress.softLimitExceeded')}</ProgressWarning>
      {!run.leadDeviceId && onOpenLimitSettings && (
        <Button type="button" size="xs" variant="secondary" compact disabled={completing} onClick={() => {
          if (running) {
            onBackground();
            onOpenLimitSettings(run.id);
          } else {
            void finish(onOpenLimitSettings);
          }
        }}>{t('orca.rolePill.settingsCollaboration')}</Button>
      )}
    </div>}
    <ul className="mt-2 divide-y divide-[var(--border-default)]">
      {snapshot.members.map(({ id, progress }, index) => {
        const { form } = members[index];
        const { name, model: modelName } = display[index];
        const device = form.executionDeviceId
          ? form.executionDeviceName ?? canvas?.devices.find(item => item.deviceId === form.executionDeviceId)?.name
          : canvas?.lead.computer?.name ?? t('orca.createWorker.thisComputer');
        const model = usesCompanionModel(form) ? t('orca.teamView.companionModel') : modelName;
        const detail = [device, model].filter(Boolean).join(' · ');
        let failureMessage: string | undefined;
        if (progress.status === 'not-created' || progress.status === 'uncertain') {
          const cause = progress.error.cause;
          if (run.leadDeviceId && remoteWorkerProjectFailure(cause, form) === 'directory') {
            failureMessage = t('orca.createWorker.errors.dirRejected', { device: leadComputerName || t('orca.createWorker.leadComputer') });
          } else if (appending && extractIpcError(cause)?.code === 'INVALID_PARAMS') {
            failureMessage = t('orca.teamProgress.configurationUnavailable');
          } else {
            failureMessage = getWorkerCreationErrorMessage(cause, t, form, Boolean(form.executionDeviceId || run.leadDeviceId));
          }
        }
        const candidate = snapshot.reconciliation?.find(match => match.memberId === id);
        const outcome = progress.status === 'created' ? progress.dispatchOutcome : undefined;
        const accepted = (index === 0 && firstAssignmentConfirmed)
          || (progress.status === 'created' && appendedAssignmentReceipts?.has(progress.workerSessionId))
          || (outcome?.kind === 'session-dispatch' && outcome.dispatched);
        const rejected = outcome?.kind === 'host-send' && outcome.code !== 'DELIVERY_UNKNOWN'
          || outcome?.kind === 'session-dispatch' && !outcome.dispatched;
        return <li key={id} className="space-y-1 py-3 text-12">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="break-words text-13 font-medium">{name}</div>
              {detail && <div className="break-words text-[var(--text-secondary)]">{detail}</div>}
            </div>
            <span className="shrink-0"><MemberCreationStatus status={progress.status} /></span>
          </div>
          {progress.status === 'not-created' && <p className="text-[var(--error-fg)]">{failureMessage}</p>}
          {progress.status === 'uncertain' && <ProgressWarning>{failureMessage}</ProgressWarning>}
          {progress.status === 'created' && form.initialTask && progress.dispatched !== true && !accepted && (
            <ProgressWarning>
              {t(rejected ? 'orca.teamProgress.initialInstructionNotSent' : 'orca.teamProgress.initialInstructionUnconfirmed')}
            </ProgressWarning>
          )}
          {progress.status === 'not-started' && (
            <p className="text-[var(--text-secondary)]">{t(`orca.teamProgress.reason.${progress.reason}`)}</p>
          )}
          {candidate && <p className="text-[var(--text-secondary)]">{t('orca.teamProgress.rosterCandidate', { name: candidate.worker.label })}</p>}
          {retryable.has(id) && (
            <Button variant="secondary" size="sm" compact disabled={completing} onClick={() => void queue.retry([id])}>
              {t('orca.teamProgress.retry')}
            </Button>
          )}
        </li>;
      })}
    </ul>
    {running && <p className="mt-3 text-12 text-[var(--text-secondary)]">{t('orca.teamProgress.batching')}</p>}
    {checked && !checking && uncertain && !snapshot.reconciliation?.length && (
      <p role="status" className="text-12 text-[var(--text-secondary)]">
        {t(snapshot.reconciliation === null ? 'orca.teamProgress.rosterUnavailable' : 'orca.teamProgress.noCandidates')}
      </p>
    )}
  </>;
  const actions = <>
    {(running || leadInputSent) && (
      <p role="status" className="mr-auto flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
        <Clock3 size={13} className="shrink-0" aria-hidden />
        <span>
          {leadInputSent && <span>{t('orca.newTaskTeam.firstMessageSent')}</span>}
          {leadInputSent && running && ' '}
          {running && <span>{t('orca.teamProgress.backgroundHint')}</span>}
        </span>
      </p>
    )}
    {!running && uncertain && (
      <Button variant="secondary" size="sm" loading={checking} disabled={completing} onClick={() => {
        setReconciliation({ queue, checking: true });
        void queue.reconcileUncertain().finally(() => {
          setReconciliation(current => current?.queue === queue ? { queue, checking: false } : current);
        });
      }}>
        {t('orca.teamProgress.reconcile')}
      </Button>
    )}
    {!running && snapshot.members[0]?.progress.status === 'uncertain' && snapshot.verifiedActiveTeam && onOpenVerifiedTeam && (
      <Button variant="secondary" size="sm" loading={completing} disabled={checking} onClick={() => {
        if (completing) return;
        setCompletingQueue(queue);
        void onOpenVerifiedTeam().finally(() => {
          setCompletingQueue(current => current === queue ? undefined : current);
        });
      }}>
        {t('orca.teamChatCard.viewTeam')}
      </Button>
    )}
    {onEdit && queue.canEditFailedEnable() && (
      <Button variant="secondary" size="sm" disabled={completing} onClick={onEdit}>{t('orca.teamProgress.edit')}</Button>
    )}
    {retryable.size > 1 && (
      <Button variant="secondary" size="sm" disabled={completing} onClick={() => void queue.retry()}>
        {t('orca.teamProgress.retryFailed')}
      </Button>
    )}
    <span role="status" className={cn('text-12 text-[var(--text-secondary)]', !completing && 'sr-only')}>
      {completing ? t('orca.teamProgress.checkingTeam') : null}
    </span>
    <Button variant="cta" palette="confirmation" size="md" loading={completing} onClick={running ? onBackground : () => void finish()}>
      {t(running ? 'orca.teamProgress.background' : 'orca.teamProgress.done')}
    </Button>
  </>;
  return { draft, canvas, leadTitle: title, headingStatus, running, activeCreationDeviceIds, memberStatus, memberDisplay, existingNames, details, actions, onClose, onEscape, onSwitchToSingle };
}
