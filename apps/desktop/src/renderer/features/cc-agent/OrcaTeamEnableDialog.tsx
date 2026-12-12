import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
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
import { createLogger } from '@/lib/logger';
import { sessionsStore } from '@/lib/sessionsStore';
import { CreateWorkerPopover, type CreateWorkerPopoverProps } from './CreateWorkerPopover';
import { OrcaTeamEnableProgress } from './OrcaTeamEnableProgress';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from './orcaMemberCreation';
import type { OrcaMemberCreationQueueInput } from './orcaMemberCreationQueue';
import { isTeamEnableRunBlocking, isTeamEnableRunForSession, orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { composerDocPlainText } from './provisionalDraftTask';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamDraft } from './workerTeamDraft';
import { clearWorkerTeamDraftMemory, workerTeamDraftScope } from './workerTeamDraftMemory';
import type { WorkerTeamFavoritesContext } from './workerTeamFavoriteDraft';

const log = createLogger('OrcaTeamEnableDialog');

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
  eligible, leadName, enableFirst, onFirstCreated, companionDraftKey, favoritesContext, viewId, viewVisible = true, ...popover
}: Omit<CreateWorkerPopoverProps, 'teamEnable' | 'favoritesContext'> & {
  eligible: boolean;
  viewId: string;
  viewVisible?: boolean;
  leadName: string;
  enableFirst: OrcaTeamFirstRequest;
  companionDraftKey?: string;
  favoritesContext?: Omit<WorkerTeamFavoritesContext, 'capabilities'>;
  onFirstCreated: (result: Extract<OrcaMemberCreationResult, { status: 'created' }>, form: CreateWorkerForm) => void;
}) {
  const { leadSessionId, open, onClose } = popover;
  const { run, blockingRun, viewing } = useOrcaTeamEnableRun(leadSessionId, viewId);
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

  return (
    <>
      <CreateWorkerPopover
        {...popover}
        favoritesContext={favoritesContext ? { ...favoritesContext, capabilities: favoriteHostCapabilities } : undefined}
        open={(open && !viewing) || Boolean(canPlan && editDraft)}
        onClose={closeDialog}
        teamEnable={canPlan ? {
          leadName,
          editDraft,
          onSubmit: (members, draft) => {
            if (!isOrcaTeamModeEnabled() || !eligible || !leadSessionId) return false;
            const draftScope = workerTeamDraftScope(getDataOwnerGeneration(), leadSessionId);
            const task = draft.members[0]?.values.initialTask;
            const clearAdoptedDraft = companionDraftKey && task === members[0]?.form.initialTask
              ? captureAdoptedDraft(companionDraftKey, task)
              : undefined;
            const started = orcaTeamEnableRuns.start({
              leadSessionId,
              members,
              enableFirst,
              append: requestCreateOrcaMember,
            }, draft, (result, form, foreground) => {
              clearWorkerTeamDraftMemory(draftScope);
              if (!foreground) {
                void sessionsStore.forceRefresh('active').catch(error => {
                  log.warn('Could not refresh sessions after team creation', error);
                });
                return;
              }
              if (result.dispatched === true) clearAdoptedDraft?.();
              onFirstCreated(result, form);
            }, { viewId, createsCompanionLead: Boolean(popover.companionLaunchContext) });
            if (started) closeDialog();
            return !!started;
          },
        } : undefined}
      />
      {viewVisible && run && viewing && (
        <OrcaTeamEnableProgress
          key={run.sourceSessionId}
          run={run}
          onBackground={() => orcaTeamEnableRuns.background(viewId)}
          onDismiss={() => orcaTeamEnableRuns.dismiss(run, viewId)}
          onDone={() => orcaTeamEnableRuns.complete(run, viewId)}
          onEdit={eligible && leadSessionId === run.sourceSessionId ? () => {
            if (!run.queue.canEditFailedEnable()) return;
            orcaTeamEnableRuns.dismiss(run, viewId);
            run.queue.stop();
            setEdit({ leadSessionId, owner: getDataOwnerGeneration(), draft: run.draft });
          } : undefined}
        />
      )}
    </>
  );
}
