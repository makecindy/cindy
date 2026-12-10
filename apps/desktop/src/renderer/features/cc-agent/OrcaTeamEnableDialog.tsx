import { useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearDraftAndNotify,
  flushDraft,
  getDraft,
  hasPendingDraftAttachments,
} from '@/lib/composerDraftStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { CreateWorkerPopover, type CreateWorkerPopoverProps } from './CreateWorkerPopover';
import { OrcaTeamEnableProgress } from './OrcaTeamEnableProgress';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from './orcaMemberCreation';
import type { OrcaMemberCreationQueueInput } from './orcaMemberCreationQueue';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { composerDocPlainText } from './provisionalDraftTask';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamDraft } from './workerTeamDraft';

export function useOrcaTeamEnableRun(sessionId: string | undefined) {
  const { runs, viewing } = useSyncExternalStore(orcaTeamEnableRuns.subscribe, orcaTeamEnableRuns.getSnapshot, orcaTeamEnableRuns.getSnapshot);
  const run = isOrcaTeamModeEnabled() && sessionId
    ? runs.find(item => item.sourceSessionId === sessionId || item.queue.getSnapshot().leadSessionId === sessionId)
    : undefined;
  return { run, viewing: run !== undefined && viewing === run };
}

export type OrcaTeamFirstRequest = NonNullable<OrcaMemberCreationQueueInput['enableFirst']>;

function captureAdoptedDraft(draftKey: string, submittedTask: string | undefined) {
  if (!submittedTask?.trim()) return;
  flushDraft(draftKey);
  const draft = getDraft(draftKey);
  if (!draft || draft.attachments.length || hasPendingDraftAttachments(draftKey)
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
  eligible, leadName, enableFirst, onFirstCreated, companionDraftKey, ...popover
}: Omit<CreateWorkerPopoverProps, 'teamEnable'> & {
  eligible: boolean;
  leadName: string;
  enableFirst: OrcaTeamFirstRequest;
  companionDraftKey?: string;
  onFirstCreated: (result: Extract<OrcaMemberCreationResult, { status: 'created' }>, form: CreateWorkerForm) => void;
}) {
  const { leadSessionId, open, onClose } = popover;
  const { run, viewing } = useOrcaTeamEnableRun(leadSessionId);
  const [edit, setEdit] = useState<{ leadSessionId: string; owner: DataOwnerGeneration; draft: WorkerTeamDraft } | null>(null);
  const canPlan = !!leadSessionId && eligible && isOrcaTeamModeEnabled() && !run;
  const editDraft = edit && edit.leadSessionId === leadSessionId && isDataOwnerGenerationCurrent(edit.owner) ? edit.draft : undefined;
  const closeDialog = () => {
    setEdit(null);
    onClose();
  };

  return (
    <>
      <CreateWorkerPopover
        {...popover}
        open={(open && !viewing) || Boolean(canPlan && editDraft)}
        onClose={closeDialog}
        teamEnable={canPlan ? {
          leadName,
          editDraft,
          onSubmit: (members, draft) => {
            if (!isOrcaTeamModeEnabled() || !eligible || !leadSessionId) return false;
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
              if (!foreground) {
                void sessionsStore.forceRefresh('active');
                return;
              }
              if (result.dispatched === true) clearAdoptedDraft?.();
              onFirstCreated(result, form);
            });
            if (started) closeDialog();
            return !!started;
          },
        } : undefined}
      />
      {run && viewing && (
        <OrcaTeamEnableProgress
          key={run.sourceSessionId}
          run={run}
          onBackground={() => orcaTeamEnableRuns.background(run)}
          onDone={() => orcaTeamEnableRuns.dismiss(run)}
          onEdit={eligible && leadSessionId === run.sourceSessionId ? () => {
            if (!run.queue.canEditFailedEnable()) return;
            orcaTeamEnableRuns.dismiss(run);
            setEdit({ leadSessionId, owner: getDataOwnerGeneration(), draft: run.draft });
          } : undefined}
        />
      )}
    </>
  );
}
