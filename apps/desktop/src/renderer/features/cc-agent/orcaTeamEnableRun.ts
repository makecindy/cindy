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

function publish(next: typeof snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

subscribeDataOwnerGeneration(() => {
  for (const run of snapshot.runs) run.queue.stop();
  publish({ runs: [], viewing: null });
});

export const orcaTeamEnableRuns = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: () => snapshot,
  start(input: EnableTeamInput, draft: WorkerTeamDraft, onFirstCreated: (
    result: Extract<OrcaMemberCreationResult, { status: 'created' }>,
    form: CreateWorkerForm,
  ) => void): TeamEnableRun | null {
    if (!isOrcaTeamModeEnabled() || input.members.length === 0
      || snapshot.runs.some(run => run.sourceSessionId === input.leadSessionId)) return null;
    const owner = getDataOwnerGeneration();
    const queue = createOrcaMemberCreationQueue(input);
    const run = { sourceSessionId: input.leadSessionId, members: input.members, queue, draft };
    let observedLead: string | null = input.leadSessionId;
    const unsubscribe = queue.subscribe(() => {
      if (!isDataOwnerGenerationCurrent(owner) || !snapshot.runs.includes(run)) return;
      const current = queue.getSnapshot();
      if (current.leadSessionId !== observedLead) {
        observedLead = current.leadSessionId;
        publish({ ...snapshot });
      }
      const first = current.members[0]?.progress;
      if (first?.status !== 'created' || current.leadSessionId !== first.leadSessionId) return;
      unsubscribe();
      queueMicrotask(() => {
        if (isDataOwnerGenerationCurrent(owner)) onFirstCreated(first, input.members[0].form);
      });
    });
    publish({ runs: [...snapshot.runs, run], viewing: run });
    void queue.start();
    return run;
  },
  view(run: TeamEnableRun) {
    if (isOrcaTeamModeEnabled() && snapshot.runs.includes(run)) publish({ ...snapshot, viewing: run });
  },
  background(run: TeamEnableRun) {
    if (snapshot.viewing === run) publish({ ...snapshot, viewing: null });
  },
  dismiss(run: TeamEnableRun) {
    if (run.queue.getSnapshot().status === 'finished') {
      publish({ runs: snapshot.runs.filter(item => item !== run), viewing: snapshot.viewing === run ? null : snapshot.viewing });
    }
  },
};

export type { TeamEnableRun };
