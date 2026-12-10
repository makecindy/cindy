import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { createOrcaMemberCreationQueue, type OrcaMemberCreationQueueInput } from './orcaMemberCreationQueue';
import type { OrcaMemberCreationResult } from './orcaMemberCreation';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamDraft } from './workerTeamDraft';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';

type EnableTeamInput = Extract<OrcaMemberCreationQueueInput, { enableFirst: unknown }>;

type TeamEndEvent = {
  leadSessionId: string;
  deviceId: string | undefined;
  owner: ReturnType<typeof getDataOwnerGeneration>;
};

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
  released: boolean;
  noteTeamEnd: (event: TeamEndEvent) => void;
  deviceId: string | undefined;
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

export function isTeamEnableRunBlocking(run: TeamEnableRun) {
  const current = run.queue.getSnapshot();
  return current.status !== 'finished' || (!runState.get(run)?.released
    && current.members.some(({ progress }) => progress.status === 'uncertain'));
}

export function isTeamEnableRunForSession(run: TeamEnableRun, sessionId: string) {
  return run.sourceSessionId === sessionId || run.queue.getSnapshot().leadSessionId === sessionId;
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

function dismissRun(run: TeamEnableRun) {
  if (isTeamEnableRunBlocking(run) || runState.get(run)?.released) backgroundRun(run);
  else removeRun(run);
}

function captureTeamEnd(leadSessionId: string, deviceId?: string) {
  const event = { leadSessionId, deviceId, owner: getDataOwnerGeneration() };
  const runs = snapshot.runs;
  return () => {
    if (!isDataOwnerGenerationCurrent(event.owner)) return;
    for (const run of runs) runState.get(run)?.noteTeamEnd(event);
  };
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
  ) => void, { createsCompanionLead = false } = {}): TeamEnableRun | null {
    if (!isOrcaTeamModeEnabled() || input.members.length === 0) return null;
    const previousRuns = snapshot.runs.filter(run => isTeamEnableRunForSession(run, input.leadSessionId));
    if (previousRuns.some(isTeamEnableRunBlocking)) return null;
    for (const previous of previousRuns) {
      const first = previous.queue.getSnapshot().members[0]?.progress;
      if (first?.status === 'created' && first.leadSessionId !== input.leadSessionId) continue;
      previous.queue.stop('team-changed');
    }
    const owner = getDataOwnerGeneration();
    const deviceId = createsCompanionLead ? undefined : (input.leadDeviceId ?? getStickySessionDeviceId(input.leadSessionId));
    const queue = createOrcaMemberCreationQueue(input);
    const run = { sourceSessionId: input.leadSessionId, members: input.members, queue, draft };
    let observed = queue.getSnapshot();
    let notifiedFirstCreated = false;
    const earlyCompanionTeamEnds = new Set<string>();
    const state = {
      unsubscribe: queue.subscribe(onQueueChange),
      backgrounded: false,
      teamEnded: false,
      released: false,
      noteTeamEnd,
      deviceId,
    };
    function stopEndedTeam() {
      state.teamEnded = true;
      queue.stop('team-changed');
    }
    function noteTeamEnd(event: TeamEndEvent) {
      const { leadSessionId } = event;
      if (!isDataOwnerGenerationCurrent(owner) || event.deviceId !== deviceId
        || (createsCompanionLead && leadSessionId === input.leadSessionId)) return;
      const first = queue.getSnapshot().members[0]?.progress;
      if ((first?.status === 'created' || first?.status === 'uncertain') && first.leadSessionId === leadSessionId) {
        stopEndedTeam();
      } else if (first?.status === 'creating') {
        if (createsCompanionLead) {
          earlyCompanionTeamEnds.add(leadSessionId);
        } else if (leadSessionId === input.leadSessionId) {
          stopEndedTeam();
        }
      }
    }
    function onQueueChange() {
      if (!isDataOwnerGenerationCurrent(owner) || !snapshot.runs.includes(run)) return;
      const current = queue.getSnapshot();
      const changed = current.leadSessionId !== observed.leadSessionId || current.status !== observed.status;
      observed = current;
      const first = current.members[0]?.progress;
      if ((first?.status === 'created' || first?.status === 'uncertain') && first.leadSessionId
        && earlyCompanionTeamEnds.delete(first.leadSessionId)) stopEndedTeam();
      if (changed) publish({ ...snapshot });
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
  dismiss: dismissRun,
  async complete(run: TeamEnableRun) {
    const state = runState.get(run);
    if (!state) return;
    const { queue } = run;
    if (queue.getSnapshot().status === 'finished' && isTeamEnableRunBlocking(run)) {
      const ended = state.teamEnded || await queue.confirmTeamEnded(state.deviceId ?? null);
      if (runState.get(run) !== state) return;
      if (ended || state.teamEnded) {
        queue.stop('team-changed');
        state.released = true;
        state.backgrounded = true;
        publish({ ...snapshot, viewing: snapshot.viewing === run ? null : snapshot.viewing });
        return;
      }
    }
    dismissRun(run);
  },
  captureTeamEnd,
  confirmTeamEnd(leadSessionId: string, deviceId?: string) {
    captureTeamEnd(leadSessionId, deviceId)();
  },
};

export type { TeamEnableRun };
