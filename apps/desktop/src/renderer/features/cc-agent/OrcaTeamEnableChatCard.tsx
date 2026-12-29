import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Bot, Check, SquareTerminal, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { workerDeviceName } from './workerArchive';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { cn } from '@/lib/utils';
import { getWorkerCreationErrorMessage, remoteWorkerProjectFailure } from './collaborationErrors';
import { orcaTeamEngineName } from './OrcaTeamEngineMark';
import { WorkerModelSourceMark } from './WorkerModelSourceMark';
import type { OrcaQueuedMemberProgress } from './orcaMemberCreationQueue';
import { createdTeamWorkerIds, getTeamEnableDisplay, orcaTeamEnableRuns, type TeamEnableMember, type TeamEnableRun } from './orcaTeamEnableRun';
import { useLeadTeamEditor } from './orcaLeadTeamEditor';
import { useWorkerProjection } from './hooks/workerProjectionStore';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';

export const OrcaTeamCardActionsContext = createContext<{ viewId: string | null } | null>(null);

function MemberStatus({ member, progress, assignmentReceipt, remoteLead, leadComputerName }: {
  member: TeamEnableMember;
  progress: OrcaQueuedMemberProgress['progress'];
  assignmentReceipt?: 'queued' | 'accepted';
  remoteLead: boolean;
  leadComputerName?: string;
}) {
  const { t } = useTranslation();
  const { form } = member;
  switch (progress.status) {
    case 'created': {
      const outcome = progress.dispatchOutcome;
      const confirmed = outcome?.kind === 'session-dispatch' && outcome.dispatched;
      const queued = assignmentReceipt === 'queued' || (confirmed && 'wakeKind' in outcome && outcome.wakeKind === 'queued');
      const dispatched = progress.dispatched === true || confirmed || assignmentReceipt !== undefined;
      const showDispatchWarning = Boolean(form.initialTask?.trim()) && !dispatched;
      const rejected = outcome?.kind === 'host-send' && outcome.code !== 'DELIVERY_UNKNOWN'
        || outcome?.kind === 'session-dispatch' && !outcome.dispatched;
      const status = queued ? 'orca.teamChatCard.readyQueued'
        : dispatched ? 'orca.teamChatCard.readyWorking'
          : showDispatchWarning ? 'orca.teamProgress.status.created' : 'orca.teamChatCard.readyWaiting';
      return <span className="flex min-w-0 flex-col items-end gap-0.5 text-[var(--status-success)]">
        <span className="inline-flex items-center gap-1"><Check size={13} aria-hidden />{t(status)}</span>
        {showDispatchWarning && <span className="text-[var(--warning-fg)]">
          {t(rejected ? 'orca.teamProgress.initialInstructionNotSent' : 'orca.teamProgress.initialInstructionUnconfirmed')}
        </span>}
      </span>;
    }
    case 'not-created':
    case 'uncertain': {
      const cause = progress.error.cause;
      const projectFailure = remoteWorkerProjectFailure(cause, form);
      const reason = projectFailure === 'branch' ? t('orca.teamChatCard.branchUnavailable')
        : projectFailure === 'directory' && remoteLead
          ? t('orca.createWorker.errors.dirRejected', { device: leadComputerName || t('orca.createWorker.leadComputer') })
          : getWorkerCreationErrorMessage(cause, t, form, Boolean(form.executionDeviceId || remoteLead));
      const failed = progress.status === 'not-created';
      return <span className={cn('inline-flex items-start gap-1', failed ? 'text-[var(--error-fg)]' : 'text-[var(--warning-fg)]')}>
        <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
        {t(failed ? 'orca.teamChatCard.failed' : 'orca.teamChatCard.unconfirmed', { reason })}
      </span>;
    }
    case 'not-started':
      return <span className="text-[var(--text-secondary)]">
        {t('orca.teamChatCard.notStarted', { reason: t(`orca.teamProgress.reason.${progress.reason}`) })}
      </span>;
    default:
      return <span className="text-[var(--text-secondary)]">{t(`orca.teamProgress.status.${progress.status}`)}</span>;
  }
}

function retryableFailures(run: TeamEnableRun) {
  return run.queue.getSnapshot().members
    .filter(({ id, progress }) => (run.single || progress.status === 'not-created') && run.queue.canRetry(id))
    .map(({ id }) => id);
}

function TeamCreationCard({ run }: { run: TeamEnableRun }) {
  const { t } = useTranslation();
  const actions = useContext(OrcaTeamCardActionsContext);
  const viewId = actions?.viewId ?? null;
  const { queue } = run;
  const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  const { workers } = useWorkerProjection(snapshot.leadSessionId ?? undefined);
  const firstAssignmentReceipt = useSyncExternalStore(orcaTeamEnableRuns.subscribe, () => orcaTeamEnableRuns.getFirstAssignmentReceipt(run));
  const assignmentReceipts = useSyncExternalStore(orcaTeamEnableRuns.subscribe, () => orcaTeamEnableRuns.getAppendedAssignmentReceipts(run));
  useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
  const running = snapshot.status !== 'finished';
  const ready = snapshot.members.filter(({ progress }) => progress.status === 'created').length;
  const total = snapshot.members.length;
  const display = getTeamEnableDisplay(run, snapshot, t, workers);
  const allReady = ready === total;
  const status = running ? 'creating' : allReady ? 'finished' : ready > 0 ? 'partial' : 'incomplete';
  const title = t(run.appendTeam || run.single ? `orca.teamChatCard.append.${status}` : `orca.teamChatCard.${status}`);
  const canRetry = actions !== null && retryableFailures(run).length > 0;
  const leadComputer = run.canvas?.lead.computer;
  const leadComputerName = leadComputer && !leadComputer.nameIsFallback ? leadComputer.name : undefined;
  const leadRunsHere = leadComputer?.isCurrent ?? !run.leadDeviceId;
  const defaultDevice = workerDeviceName(t, leadRunsHere ? undefined : { deviceName: leadComputerName }, 'orca.teamChatCard.taskComputer');
  const editTeam = useLeadTeamEditor(viewId !== null ? snapshot.leadSessionId : undefined, run.leadDeviceId ?? null);
  const opensTeamEditor = editTeam !== undefined && orcaTeamEnableRuns.isCleanlyFinished(run);
  const openingTeam = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const viewTeam = () => {
    if (viewId === null || openingTeam.current) return;
    if (!opensTeamEditor || !editTeam) {
      orcaTeamEnableRuns.view(run, viewId);
      return;
    }
    openingTeam.current = true;
    orcaTeamEnableRuns.background(viewId);
    void editTeam('team', undefined, run.appendTeam?.id, createdTeamWorkerIds(run)).then(opened => {
      if (!opened && mounted.current) orcaTeamEnableRuns.view(run, viewId);
    }).catch(() => undefined).finally(() => { openingTeam.current = false; });
  };

  return (
    <section className="w-full rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3" aria-label={title}>
      <header className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-2" aria-live="polite">
          <h3 className="flex min-w-0 items-center gap-2 text-14 font-semibold [overflow-wrap:anywhere]">
            {running ? <Spinner size={15} className="shrink-0" /> : allReady
              ? <Check size={15} className="shrink-0 text-[var(--status-success)]" aria-hidden />
              : <TriangleAlert size={15} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />}
            <span className="min-w-0">{title}</span>
          </h3>
          <span className="shrink-0 whitespace-nowrap text-12 tabular-nums text-[var(--text-secondary)]">
            {t('orca.teamChatCard.count', { ready, total })}
          </span>
        </div>
        {(viewId !== null || canRetry) && <div className="ml-auto flex max-w-full shrink-0 gap-2 overflow-x-auto">
          {viewId !== null && <Button size="sm" variant="secondary" compact className="focus-visible:ring-inset" onClick={viewTeam}>
            {t('orca.teamChatCard.viewTeam')}
          </Button>}
          {canRetry && <Button size="sm" variant="cta" palette="confirmation" compact className="focus-visible:ring-inset" onClick={() => {
            const ids = retryableFailures(run);
            if (ids.length) void queue.retry(ids);
          }}>
            {t('orca.teamChatCard.retryFailed')}
          </Button>}
        </div>}
      </header>
      <ul className="divide-y divide-[var(--border-default)]">
        {snapshot.members.map(({ id, progress }, index) => {
          const member = run.members[index];
          const { form, pluginEngineName } = member;
          const { name, model, effort } = display.members[index];
          const assignmentReceipt = index === 0 ? firstAssignmentReceipt
            : progress.status === 'created' ? assignmentReceipts.get(progress.workerSessionId) : undefined;
          const device = form.executionDeviceId
            ? workerDeviceName(t, { deviceName: form.executionDeviceName })
            : defaultDevice;
          const followsCompanion = !!form.botId && !form.model;
          const customConnection = !!form.modelGroup && !form.providerId;
          const Icon = form.botId ? Bot : SquareTerminal;
          return (
            <li key={id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
              <div className="flex min-w-0 grow basis-56 items-center gap-2">
                <span className="flex size-[22px] shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)]">
                  <Icon size={13} aria-hidden />
                </span>
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-13 font-medium [overflow-wrap:anywhere]">{name}</span>
                  <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1 text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    <span>{device}</span>
                    <span aria-hidden>·</span>
                    {followsCompanion ? <span>{t('orca.teamChatCard.companionModel')}</span> : (
                      <>
                        <WorkerModelSourceMark
                          label={orcaTeamEngineName(customConnection ? 'acp' : form.agent, t('newChat.pluginEngines.genericName'),
                            customConnection ? member.modelLabel : pluginEngineName)}
                          agent={customConnection ? 'acp' : form.agent} providerId={form.providerId} modelId={form.model}
                          agentDeviceId={form.agentDeviceId} taskDeviceId={form.executionDeviceId ?? run.leadDeviceId}
                          routed={!!form.modelGroup} remote={!!form.agentDeviceId || !!form.executionDeviceId} />
                        {model && <span>{model}{effort && ` · ${t(`effortLevels.${effort}`, { defaultValue: effort })}`}</span>}
                      </>
                    )}
                  </span>
                </div>
              </div>
              <div className="ml-auto max-w-full text-right text-12 [overflow-wrap:anywhere]">
                <MemberStatus member={member} progress={progress} assignmentReceipt={assignmentReceipt}
                  remoteLead={Boolean(run.leadDeviceId)} leadComputerName={leadComputerName} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function OrcaTeamEnableChatCard({ sessionId, runId }: { sessionId?: string; runId?: unknown }) {
  const run = useSyncExternalStore(orcaTeamEnableRuns.subscribe, () => (
    isOrcaTeamModeEnabled() && sessionId && typeof runId === 'string'
      ? orcaTeamEnableRuns.findChatCardRun(sessionId, runId)
      : undefined
  ));
  return run ? <TeamCreationCard run={run} /> : null;
}
