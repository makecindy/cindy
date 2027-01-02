import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { JSONContent } from '@tiptap/core';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useCachedLocalWorkerHostCapabilities } from '@/hooks/useAgentCapabilities';
import {
  clearDraftAndNotify,
  draftHasContent,
  flushDraft,
  getDraft,
  hasPendingDraftAttachments,
} from '@/lib/composerDraftStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { createLogger } from '@/lib/logger';
import { CreateWorkerPopover, type CreateWorkerPopoverProps } from './CreateWorkerPopover';
import { useOrcaTeamCanvasProgress } from './OrcaTeamEnableProgress';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from './orcaMemberCreation';
import type { OrcaMemberCreationQueueInput } from './orcaMemberCreationQueue';
import { createdTeamWorkerIds, isTeamEnableRunBlocking, isTeamEnableRunForSession, orcaTeamEnableRuns, type TeamEnableRun } from './orcaTeamEnableRun';
import { useLeadTeamEditor } from './orcaLeadTeamEditor';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { restoreRunningOrcaTeam, useOrcaTeamSettingsRestore } from './orcaTeamSettingsReturn';
import { composerDocPlainText } from './provisionalDraftTask';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamDraft } from './workerTeamDraft';
import { clearWorkerTeamDraftMemory, workerTeamDraftScope } from './workerTeamDraftMemory';
import type { WorkerTeamFavoritesContext } from './workerTeamFavoriteDraft';

const log = createLogger('OrcaTeamEnableDialog');

export function useOrcaTeamEnableRun(sessionId: string | undefined, viewId: string, deviceId?: string | null) {
  const { runs, viewing } = useSyncExternalStore(orcaTeamEnableRuns.subscribe, orcaTeamEnableRuns.getSnapshot, orcaTeamEnableRuns.getSnapshot);
  const matching = isOrcaTeamModeEnabled() && sessionId
    ? runs.filter(item => isTeamEnableRunForSession(item, sessionId, deviceId))
    : [];
  const blockingRun = matching.find(isTeamEnableRunBlocking);
  const viewedRun = viewing?.viewId === viewId && matching.includes(viewing.run) ? viewing.run : undefined;
  return {
    run: viewedRun ?? blockingRun ?? matching.at(-1),
    blockingRun,
    viewing: viewedRun !== undefined,
    suppressPassiveReveal: matching.some(orcaTeamEnableRuns.suppressesPassiveReveal),
  };
}

export type OrcaTeamFirstRequest = NonNullable<OrcaMemberCreationQueueInput['enableFirst']>;

function isPlainDraftText(node: JSONContent): boolean {
  if (node.marks?.length) return false;
  if (node.type === 'text' || node.type === 'hardBreak') return true;
  return (node.type === 'doc' || node.type === 'paragraph' || node.type === 'heading')
    && (node.content?.every(isPlainDraftText) ?? true);
}

function captureAdoptedDraft(draftKey: string, submittedTask: string | undefined) {
  if (!submittedTask?.trim()) return;
  flushDraft(draftKey);
  const draft = getDraft(draftKey);
  if (!draft?.text || !isPlainDraftText(draft.text) || draftHasContent({ ...draft, text: null })
    || hasPendingDraftAttachments(draftKey)
    || composerDocPlainText(draft.text) !== submittedTask.trim()) return;
  const submitted = JSON.stringify(draft);
  return () => {
    flushDraft(draftKey);
    if (!hasPendingDraftAttachments(draftKey) && JSON.stringify(getDraft(draftKey)) === submitted) {
      clearDraftAndNotify(draftKey, { reason: 'sent' });
    }
  };
}

export function OrcaTeamEnableDialog({
  eligible, leadName, taskTitle, enableFirst, onFirstCreated, onSwitchToSingle, onOpenVerifiedTeam, remoteTeamDeviceId, companionDraftKey, favoritesContext, viewId, viewVisible = true, ...popover
}: Omit<CreateWorkerPopoverProps, 'teamEnable' | 'teamProgress' | 'favoritesContext' | 'onSingleSubmit'> & {
  eligible: boolean;
  viewId: string;
  viewVisible?: boolean;
  remoteTeamDeviceId?: string;
  onOpenVerifiedTeam?: (leadSessionId: string, deviceId: string) => void;
  leadName: string;
  taskTitle?: string;
  onSwitchToSingle?: (activeLeadId: string | null) => void;
  enableFirst: OrcaTeamFirstRequest;
  companionDraftKey?: string;
  favoritesContext?: Omit<WorkerTeamFavoritesContext, 'capabilities'>;
  onFirstCreated: (result: Extract<OrcaMemberCreationResult, { status: 'created' }>, form: CreateWorkerForm) => void;
}) {
  const { t } = useTranslation();
  const { leadSessionId, open, onClose } = popover;
  const { run, blockingRun, viewing } = useOrcaTeamEnableRun(leadSessionId, viewId, popover.deviceId ?? null);
  const visibleTeamRoute = viewVisible && leadSessionId ? JSON.stringify([leadSessionId, popover.deviceId ?? null]) : null;
  const currentTeamRoute = useRef(visibleTeamRoute);
  useLayoutEffect(() => {
    currentTeamRoute.current = visibleTeamRoute;
    return () => { currentTeamRoute.current = null; };
  }, [visibleTeamRoute]);
  const canPlan = !!leadSessionId && eligible && isOrcaTeamModeEnabled() && !blockingRun;
  const [restored, setRestored] = useState<{ route: string | null; owner: DataOwnerGeneration } | null>(null);
  const restoredOpen = Boolean(restored && restored.route === visibleTeamRoute && canPlan
    && isDataOwnerGenerationCurrent(restored.owner));
  useEffect(() => {
    if (restored && restored.route !== visibleTeamRoute) setRestored(null);
  }, [restored, visibleTeamRoute]);
  const singleCardAllowed = eligible && !popover.deviceId && isOrcaTeamModeEnabled() && !popover.companionLaunchContext;
  const singleLeadId = viewVisible && (open || restoredOpen) && singleCardAllowed && !viewing ? leadSessionId : undefined;
  const singleScope = useMemo(() => singleLeadId ? { leadSessionId: singleLeadId } : undefined, [singleLeadId]);
  const currentSingleScope = useRef(singleScope);
  useLayoutEffect(() => {
    currentSingleScope.current = singleScope;
    return () => { currentSingleScope.current = undefined; };
  }, [singleScope]);
  useEffect(() => () => orcaTeamEnableRuns.background(viewId), [viewId]);
  useLayoutEffect(() => {
    if (!viewVisible || !viewing) orcaTeamEnableRuns.background(viewId);
  }, [viewId, viewVisible, viewing]);
  const settledRun = viewVisible && viewing && run && leadSessionId && run.queue.getSnapshot().leadSessionId === leadSessionId
    && orcaTeamEnableRuns.isCleanlyFinished(run) ? run : undefined;
  const editSettledTeam = useLeadTeamEditor(settledRun ? leadSessionId : undefined, settledRun ? settledRun.leadDeviceId ?? null : undefined);
  const settledEditRun = useRef<TeamEnableRun | null>(null);
  useEffect(() => {
    if (!settledRun) {
      settledEditRun.current = null;
      return;
    }
    if (!editSettledTeam || settledEditRun.current === settledRun) return;
    settledEditRun.current = settledRun;
    const stillViewing = () => {
      const current = orcaTeamEnableRuns.getSnapshot().viewing;
      return current?.run === settledRun && current.viewId === viewId;
    };
    void editSettledTeam('team', stillViewing, settledRun.appendTeam?.id, createdTeamWorkerIds(settledRun)).then(opened => {
      if (opened) orcaTeamEnableRuns.dismiss(settledRun, viewId);
    }).catch(() => undefined);
  }, [editSettledTeam, settledRun, viewId]);
  const [edit, setEdit] = useState<{ leadSessionId: string; deviceId: string | undefined; owner: DataOwnerGeneration; draft: WorkerTeamDraft } | null>(null);
  const editDraft = edit && edit.leadSessionId === leadSessionId && edit.deviceId === remoteTeamDeviceId && isDataOwnerGenerationCurrent(edit.owner) ? edit.draft : undefined;
  const favoriteHostCapabilities = useCachedLocalWorkerHostCapabilities(
    Boolean(favoritesContext?.leadIsOnCurrentComputer && favoritesContext?.sshRemote !== true && canPlan && (open || restoredOpen || editDraft)),
  );
  const leadStatus = leadSessionId ? sessionsStore.findById(leadSessionId)?.status : undefined;
  const inactiveLead = leadStatus !== undefined && leadStatus !== 'active';
  useOrcaTeamSettingsRestore(
    target => viewVisible && !popover.deviceId && 'leadSessionId' in target && target.leadSessionId === leadSessionId
      && ((target.kind === 'enable-team' && (canPlan || inactiveLead)) || (target.kind === 'progress' && !target.teamId)),
    target => {
      if (inactiveLead) return;
      if (target.kind === 'progress') restoreRunningOrcaTeam(target, viewId);
      else if (canPlan) setRestored({ route: visibleTeamRoute, owner: getDataOwnerGeneration() });
    },
  );
  const closeDialog = () => {
    setRestored(null);
    setEdit(null);
    onClose();
  };
  const background = () => orcaTeamEnableRuns.background(viewId);
  const continueInBackground = () => {
    if (run) orcaTeamEnableRuns.continueInBackground(run, viewId);
    else background();
  };
  const teamProgress = useOrcaTeamCanvasProgress(viewVisible && viewing ? run : undefined, {
    leadTitle: taskTitle,
    appending: !!run?.appendTeam,
    onBackground: continueInBackground,
    onSwitchToSingle: () => {
      if (!run) return;
      const current = run.queue.getSnapshot();
      if (current.status !== 'finished') return;
      const hasTeam = !!run.appendTeam || current.members[0]?.progress.status === 'created';
      if (!hasTeam && isTeamEnableRunBlocking(run)) return;
      background();
      onSwitchToSingle?.(hasTeam ? current.leadSessionId : null);
    },
    onClose: continueInBackground,
    onEscape: continueInBackground,
    onDone: async () => run ? orcaTeamEnableRuns.complete(run, viewId) : false,
    onOpenVerifiedTeam: run && onOpenVerifiedTeam && run.leadDeviceId ? async () => {
      const { leadDeviceId, sourceSessionId } = run;
      const owner = getDataOwnerGeneration();
      if (!leadDeviceId || !await orcaTeamEnableRuns.leaveUncertainRemoteTeam(run, viewId)) return;
      await refreshRemoteDeviceSessions(leadDeviceId)
        .catch(() => log.warn('Could not refresh the verified remote team'));
      if (visibleTeamRoute !== null && currentTeamRoute.current === visibleTeamRoute
        && isDataOwnerGenerationCurrent(owner)) onOpenVerifiedTeam(sourceSessionId, leadDeviceId);
    } : undefined,
    onEdit: eligible && run && !run.single && !run.appendTeam && leadSessionId === run.sourceSessionId ? () => {
      if (!run.queue.canEditFailedEnable()) return;
      orcaTeamEnableRuns.dismiss(run, viewId);
      run.queue.stop();
      setEdit({ leadSessionId, deviceId: remoteTeamDeviceId, owner: getDataOwnerGeneration(), draft: run.draft });
    } : undefined,
  });

  return (
    <CreateWorkerPopover
      {...popover}
      favoritesContext={remoteTeamDeviceId ? undefined : favoritesContext
        ? { ...favoritesContext, capabilities: favoritesContext.sshRemote === true ? null : favoriteHostCapabilities } : undefined}
      open={((open || restoredOpen) && !viewing) || Boolean(canPlan && editDraft)}
      forceInitialTeamMode={restoredOpen || popover.forceInitialTeamMode}
      onClose={closeDialog}
      onSingleSubmit={singleCardAllowed ? (member, draft) => {
        if (!singleScope || currentSingleScope.current !== singleScope) return false;
        const started = orcaTeamEnableRuns.start({
          translate: t,
          leadSessionId: singleScope.leadSessionId,
          single: true,
          members: [member],
          enableFirst,
          append: request => requestCreateOrcaMember(request, 'single'),
        }, draft, onFirstCreated, { leadTitle: taskTitle || leadName });
        if (started) closeDialog();
        return Boolean(started);
      } : undefined}
      teamProgress={teamProgress}
      appendTeam={viewing ? run?.appendTeam : undefined}
      teamEnable={canPlan ? {
        leadName: taskTitle || leadName,
        remoteFirstTeam: !!remoteTeamDeviceId,
        editDraft,
        onSubmit: (members, draft, canvas) => {
          if (!isOrcaTeamModeEnabled() || !eligible || !leadSessionId) return false;
          if (remoteTeamDeviceId && (popover.deviceId !== remoteTeamDeviceId
            || getStickySessionDeviceId(leadSessionId) !== remoteTeamDeviceId)) return false;
          const owner = getDataOwnerGeneration();
          const draftScope = workerTeamDraftScope(owner, leadSessionId, remoteTeamDeviceId);
          const task = draft.members[0]?.values.initialTask;
          const clearAdoptedDraft = companionDraftKey && task === members[0]?.form.initialTask
            ? captureAdoptedDraft(companionDraftKey, task)
            : undefined;
          const started = orcaTeamEnableRuns.start({
            translate: t,
            leadSessionId,
            ...(remoteTeamDeviceId ? { leadDeviceId: remoteTeamDeviceId, remoteFirstTeam: true } : {}),
            members,
            enableFirst,
            append: requestCreateOrcaMember,
          }, draft, (result, form, foreground) => {
            clearWorkerTeamDraftMemory(draftScope);
            if (remoteTeamDeviceId) {
              void refreshRemoteDeviceSessions(remoteTeamDeviceId)
                .catch(() => log.warn('Could not refresh the remote Lead after team creation'))
                .then(() => {
                  if (foreground && visibleTeamRoute !== null && currentTeamRoute.current === visibleTeamRoute
                    && isDataOwnerGenerationCurrent(owner)
                    && orcaTeamEnableRuns.getSnapshot().viewing?.viewId === viewId
                    && getStickySessionDeviceId(leadSessionId) === remoteTeamDeviceId) onFirstCreated(result, form);
                });
              return;
            }
            if (!foreground) {
              sessionsStore.refreshInBackground('active', 'orca-team-created-background');
              return;
            }
            if (result.dispatched === true) clearAdoptedDraft?.();
            onFirstCreated(result, form);
          }, { viewId, createsCompanionLead: Boolean(popover.companionLaunchContext), canvas });
          if (started) closeDialog();
          return !!started;
        },
      } : undefined}
    />
  );
}
