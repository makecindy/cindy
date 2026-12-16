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
import { CreateWorkerPopover, type CreateWorkerPopoverProps } from './CreateWorkerPopover';
import { useOrcaTeamCanvasProgress } from './OrcaTeamEnableProgress';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from './orcaMemberCreation';
import type { OrcaMemberCreationQueueInput } from './orcaMemberCreationQueue';
import { isTeamEnableRunBlocking, isTeamEnableRunForSession, orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { composerDocPlainText } from './provisionalDraftTask';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamDraft } from './workerTeamDraft';
import { clearWorkerTeamDraftMemory, workerTeamDraftScope } from './workerTeamDraftMemory';
import type { WorkerTeamFavoritesContext } from './workerTeamFavoriteDraft';

export function useOrcaTeamEnableRun(sessionId: string | undefined, viewId: string) {
  const { runs, viewing } = useSyncExternalStore(orcaTeamEnableRuns.subscribe, orcaTeamEnableRuns.getSnapshot, orcaTeamEnableRuns.getSnapshot);
  const matching = isOrcaTeamModeEnabled() && sessionId
    ? runs.filter(item => isTeamEnableRunForSession(item, sessionId))
    : [];
  const blockingRun = matching.find(isTeamEnableRunBlocking);
  const viewedRun = viewing?.viewId === viewId && matching.includes(viewing.run) ? viewing.run : undefined;
  return { run: viewedRun ?? blockingRun ?? matching.at(-1), blockingRun, viewing: viewedRun !== undefined };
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
  eligible, leadName, taskTitle, enableFirst, onFirstCreated, onSwitchToSingle, companionDraftKey, favoritesContext, viewId, viewVisible = true, ...popover
}: Omit<CreateWorkerPopoverProps, 'teamEnable' | 'teamProgress' | 'favoritesContext' | 'onSingleSubmit'> & {
  eligible: boolean;
  viewId: string;
  viewVisible?: boolean;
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
  const { run, blockingRun, viewing } = useOrcaTeamEnableRun(leadSessionId, viewId);
  const singleCardAllowed = eligible && isOrcaTeamModeEnabled() && !popover.companionLaunchContext;
  const singleLeadId = viewVisible && open && singleCardAllowed && !viewing ? leadSessionId : undefined;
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
  const [edit, setEdit] = useState<{ leadSessionId: string; owner: DataOwnerGeneration; draft: WorkerTeamDraft } | null>(null);
  const canPlan = !!leadSessionId && eligible && isOrcaTeamModeEnabled() && !blockingRun;
  const editDraft = edit && edit.leadSessionId === leadSessionId && isDataOwnerGenerationCurrent(edit.owner) ? edit.draft : undefined;
  const favoriteHostCapabilities = useCachedLocalWorkerHostCapabilities(
    Boolean(favoritesContext?.leadIsOnCurrentComputer && canPlan && (open || editDraft)),
  );
  const closeDialog = () => {
    setEdit(null);
    onClose();
  };
  const background = () => orcaTeamEnableRuns.background(viewId);
  const teamProgress = useOrcaTeamCanvasProgress(viewVisible && viewing ? run : undefined, {
    leadTitle: taskTitle,
    appending: !!run?.appendTeam,
    onBackground: background,
    onSwitchToSingle: () => {
      if (!run) return;
      const current = run.queue.getSnapshot();
      if (current.status !== 'finished') return;
      const hasTeam = !!run.appendTeam || current.members[0]?.progress.status === 'created';
      if (!hasTeam && isTeamEnableRunBlocking(run)) return;
      background();
      onSwitchToSingle?.(hasTeam ? current.leadSessionId : null);
    },
    onClose: background,
    onEscape: background,
    onDone: async () => { if (run) await orcaTeamEnableRuns.complete(run, viewId); },
    onEdit: eligible && run && !run.single && !run.appendTeam && leadSessionId === run.sourceSessionId ? () => {
      if (!run.queue.canEditFailedEnable()) return;
      orcaTeamEnableRuns.dismiss(run, viewId);
      run.queue.stop();
      setEdit({ leadSessionId, owner: getDataOwnerGeneration(), draft: run.draft });
    } : undefined,
  });

  return (
    <CreateWorkerPopover
      {...popover}
      favoritesContext={favoritesContext ? { ...favoritesContext, capabilities: favoriteHostCapabilities } : undefined}
      open={(open && !viewing) || Boolean(canPlan && editDraft)}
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
        editDraft,
        onSubmit: (members, draft, canvas) => {
          if (!isOrcaTeamModeEnabled() || !eligible || !leadSessionId) return false;
          const draftScope = workerTeamDraftScope(getDataOwnerGeneration(), leadSessionId);
          const task = draft.members[0]?.values.initialTask;
          const clearAdoptedDraft = companionDraftKey && task === members[0]?.form.initialTask
            ? captureAdoptedDraft(companionDraftKey, task)
            : undefined;
          const started = orcaTeamEnableRuns.start({
            translate: t,
            leadSessionId,
            members,
            enableFirst,
            append: requestCreateOrcaMember,
          }, draft, (result, form, foreground) => {
            clearWorkerTeamDraftMemory(draftScope);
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
