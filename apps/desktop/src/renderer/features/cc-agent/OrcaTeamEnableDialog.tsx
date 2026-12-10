import { useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CreateWorkerPopover, type CreateWorkerPopoverProps } from './CreateWorkerPopover';
import { OrcaTeamEnableProgress } from './OrcaTeamEnableProgress';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from './orcaMemberCreation';
import type { OrcaMemberCreationQueueInput } from './orcaMemberCreationQueue';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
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

export function OrcaTeamEnableDialog({
  eligible, leadName, enableFirst, onFirstCreated, ...popover
}: Omit<CreateWorkerPopoverProps, 'teamEnable'> & {
  eligible: boolean;
  leadName: string;
  enableFirst: OrcaTeamFirstRequest;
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
            const started = orcaTeamEnableRuns.start({
              leadSessionId,
              members,
              enableFirst,
              append: requestCreateOrcaMember,
            }, draft, onFirstCreated);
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
            orcaTeamEnableRuns.dismiss(run);
            setEdit({ leadSessionId, owner: getDataOwnerGeneration(), draft: run.draft });
          } : undefined}
        />
      )}
    </>
  );
}
