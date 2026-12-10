import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createOrcaMemberCreationQueue, type OrcaMemberCreationQueueInput } from './orcaMemberCreationQueue';
import type { OrcaMemberCreationResult } from './orcaMemberCreation';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamDraft } from './workerTeamDraft';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';

type EnableTeamInput = Extract<OrcaMemberCreationQueueInput, { enableFirst: unknown }>;

interface TeamEnableRun {
  readonly sourceSessionId: string;
  readonly members: EnableTeamInput['members'];
  readonly queue: ReturnType<typeof createOrcaMemberCreationQueue>;
  readonly draft: WorkerTeamDraft;
}

let snapshot: { runs: readonly TeamEnableRun[]; viewing: TeamEnableRun | null } = { runs: [], viewing: null };
const listeners = new Set<() => void>();
const runState = new Map<TeamEnableRun, {
  unsubscribe: () => void;
  backgrounded: boolean;
  teamEnded: boolean;
}>();

function publish(next: typeof snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

subscribeDataOwnerGeneration(() => {
  for (const run of snapshot.runs) {
    runState.get(run)?.unsubscribe();
    run.queue.stop();
  }
  runState.clear();
  publish({ runs: [], viewing: null });
});

function canDismiss(run: TeamEnableRun) {
  const current = run.queue.getSnapshot();
  return current.status === 'finished' && current.members.every(({ progress }) => progress.status !== 'uncertain');
}

function removeRun(run: TeamEnableRun) {
  runState.get(run)?.unsubscribe();
  runState.delete(run);
  publish({ runs: snapshot.runs.filter(item => item !== run), viewing: snapshot.viewing === run ? null : snapshot.viewing });
}

function backgroundRun(run: TeamEnableRun) {
  const state = runState.get(run);
  if (state) state.backgrounded = true;
  if (snapshot.viewing === run) publish({ ...snapshot, viewing: null });
}

export const orcaTeamEnableRuns = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: () => snapshot,
  start(input: EnableTeamInput, draft: WorkerTeamDraft, onFirstCreated: (
    result: Extract<OrcaMemberCreationResult, { status: 'created' }>,
    form: CreateWorkerForm,
    foreground: boolean,
  ) => void): TeamEnableRun | null {
    if (!isOrcaTeamModeEnabled() || input.members.length === 0
      || snapshot.runs.some(run => run.sourceSessionId === input.leadSessionId
        || run.queue.getSnapshot().leadSessionId === input.leadSessionId)) return null;
    const owner = getDataOwnerGeneration();
    const queue = createOrcaMemberCreationQueue(input);
    const run = { sourceSessionId: input.leadSessionId, members: input.members, queue, draft };
    let observedLead: string | null = input.leadSessionId;
    let notifiedFirstCreated = false;
    const state = { unsubscribe: queue.subscribe(onQueueChange), backgrounded: false, teamEnded: false };
    function onQueueChange() {
      if (!isDataOwnerGenerationCurrent(owner) || !snapshot.runs.includes(run)) return;
      const current = queue.getSnapshot();
      if (state.teamEnded && canDismiss(run)) {
        removeRun(run);
        return;
      }
      if (current.leadSessionId !== observedLead) {
        observedLead = current.leadSessionId;
        publish({ ...snapshot });
      }
      const first = current.members[0]?.progress;
      if (notifiedFirstCreated || first?.status !== 'created' || current.leadSessionId !== first.leadSessionId) return;
      notifiedFirstCreated = true;
      queueMicrotask(() => {
        if (isDataOwnerGenerationCurrent(owner)) {
          onFirstCreated(first, input.members[0].form, !state.backgrounded && !state.teamEnded && snapshot.viewing === run);
        }
      });
    }
    runState.set(run, state);
    publish({ runs: [...snapshot.runs, run], viewing: run });
    void queue.start();
    return run;
  },
  view(run: TeamEnableRun) {
    if (isOrcaTeamModeEnabled() && snapshot.runs.includes(run)) publish({ ...snapshot, viewing: run });
  },
  background: backgroundRun,
  dismiss(run: TeamEnableRun) {
    if (canDismiss(run)) removeRun(run);
    else backgroundRun(run);
  },
  releaseEndedTeam(leadSessionId: string) {
    for (const run of snapshot.runs) {
      const current = run.queue.getSnapshot();
      const state = runState.get(run);
      if (!state || current.leadSessionId !== leadSessionId || current.members[0]?.progress.status !== 'created') continue;
      state.teamEnded = true;
      if (canDismiss(run)) removeRun(run);
    }
  },
};

export type { TeamEnableRun };
