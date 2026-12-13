import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { makerChatStore } from '@/lib/makerChatStore';
import { createOrcaMemberCreationQueue, type OrcaMemberCreationQueueInput, type OrcaQueuedMember } from './orcaMemberCreationQueue';
import type { OrcaMemberCreationResult } from './orcaMemberCreation';
import { readOrcaCreationRoster } from './orcaMemberCreationState';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamAppend, WorkerTeamCanvas, WorkerTeamDraft } from './workerTeamDraft';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { removeAppendedDraftMembers, workerTeamAppendDraftScope } from './workerTeamDraftMemory';

export interface TeamEnableMember extends OrcaQueuedMember {
  readonly displayName: string;
  readonly modelLabel?: string;
  readonly pluginEngineName?: string;
}

type TeamRunInput = OrcaMemberCreationQueueInput & {
  readonly members: readonly TeamEnableMember[];
};

type TeamEndEvent = {
  leadSessionId: string;
  deviceId: string | undefined;
  owner: ReturnType<typeof getDataOwnerGeneration>;
};

interface TeamEnableRun {
  readonly id: string;
  readonly sourceSessionId: string;
  readonly leadDeviceId?: string;
  readonly members: readonly TeamEnableMember[];
  readonly queue: ReturnType<typeof createOrcaMemberCreationQueue>;
  readonly draft: WorkerTeamDraft;
  readonly canvas?: WorkerTeamCanvas;
  readonly leadTitle?: string;
  readonly appendTeam?: WorkerTeamAppend;
}

type TeamChatCard = { leadSessionId: string; clientId: string; createdAt: string };
type CreatedMember = Extract<OrcaMemberCreationResult, { status: 'created' }>;
type AssignmentReceipt = 'queued' | 'accepted';
type AppendedAssignmentReceipts = ReadonlyMap<string, AssignmentReceipt>;
const emptyAssignmentReceipts: AppendedAssignmentReceipts = new Map();

let snapshot: {
  runs: readonly TeamEnableRun[];
  viewing: { run: TeamEnableRun; viewId: string } | null;
} = { runs: [], viewing: null };
const listeners = new Set<() => void>();
const runState = new Map<TeamEnableRun, {
  unsubscribe: () => void;
  backgrounded: boolean;
  teamEnded: boolean;
  released: boolean;
  card: TeamChatCard | null;
  newTask: boolean;
  pendingNewTaskView: boolean;
  leadInputSent: boolean;
  firstAssignmentReceipt: AssignmentReceipt | undefined;
  appendedAssignmentReceipts: AppendedAssignmentReceipts;
  onLeadInputSent?: () => void;
  onLeadInputRejected?: () => void;
  noteTeamEnd: (event: TeamEndEvent) => void;
  deviceId: string | undefined;
}>();

function publish(next: typeof snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

subscribeDataOwnerGeneration(() => {
  for (const run of snapshot.runs) {
    const state = runState.get(run);
    state?.unsubscribe();
    if (state?.card) makerChatStore.forgetWindowSystemCard(state.card.leadSessionId, state.card.clientId);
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
  publish({ runs: snapshot.runs.filter(item => item !== run), viewing: snapshot.viewing?.run === run ? null : snapshot.viewing });
}

function isViewing(run: TeamEnableRun, viewId: string) {
  return snapshot.viewing?.run === run && snapshot.viewing.viewId === viewId;
}

function backgroundView(viewId: string) {
  const viewing = snapshot.viewing;
  if (viewing?.viewId !== viewId) return;
  const state = runState.get(viewing.run);
  if (state) state.backgrounded = true;
  publish({ ...snapshot, viewing: null });
}

function dismissRun(run: TeamEnableRun, viewId: string) {
  if (!isViewing(run, viewId)) return;
  const state = runState.get(run);
  if (!state) return;
  if (isTeamEnableRunBlocking(run) || state.released || state.card) {
    backgroundView(viewId);
  } else {
    removeRun(run);
  }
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
  findChatCardRun(sessionId: string, runId: string) {
    return snapshot.runs.find(run => run.id === runId && runState.get(run)?.card?.leadSessionId === sessionId);
  },
  start(input: TeamRunInput, draft: WorkerTeamDraft, onFirstCreated: ((
    result: CreatedMember,
    form: CreateWorkerForm,
    foreground: boolean,
  ) => void) | undefined, { viewId, createsCompanionLead = false, canvas, leadTitle, appendTeam, onLeadInputSent, onLeadInputRejected, onAppendedCreated }: {
    viewId?: string;
    createsCompanionLead?: boolean;
    canvas?: WorkerTeamCanvas;
    leadTitle?: string;
    appendTeam?: WorkerTeamAppend;
    onLeadInputSent?: () => void;
    onLeadInputRejected?: () => void;
    onAppendedCreated?: (result: CreatedMember, form: CreateWorkerForm) => void;
  }): TeamEnableRun | null {
    if (!isOrcaTeamModeEnabled() || input.members.length === 0 || input.expectedTeamId !== appendTeam?.id) return null;
    const previousRuns = snapshot.runs.filter(run => isTeamEnableRunForSession(run, input.leadSessionId));
    if (previousRuns.some(isTeamEnableRunBlocking)) return null;
    for (const previous of previousRuns) {
      const first = previous.queue.getSnapshot().members[0]?.progress;
      if (first?.status === 'created' && first.leadSessionId !== input.leadSessionId) continue;
      previous.queue.stop('team-changed');
    }
    const owner = getDataOwnerGeneration();
    const appendDraftScope = appendTeam ? workerTeamAppendDraftScope(owner, appendTeam.id) : null;
    const submittedAppendMembers = appendDraftScope
      ? new Map(draft.members.map(member => [member.id, JSON.stringify(member.values)]))
      : null;
    const deviceId = createsCompanionLead ? undefined : (input.leadDeviceId ?? getStickySessionDeviceId(input.leadSessionId));
    const queue = createOrcaMemberCreationQueue(input);
    const run = { id: crypto.randomUUID(), sourceSessionId: input.leadSessionId, leadDeviceId: deviceId, members: input.members, queue, draft, canvas, leadTitle, appendTeam };
    let observed = queue.getSnapshot();
    let notifiedFirstCreated = false;
    const earlyCompanionTeamEnds = new Set<string>();
    const state = {
      unsubscribe: queue.subscribe(onQueueChange),
      backgrounded: false,
      teamEnded: false,
      released: false,
      card: null as TeamChatCard | null,
      newTask: viewId === undefined,
      pendingNewTaskView: viewId === undefined,
      leadInputSent: false,
      firstAssignmentReceipt: undefined as AssignmentReceipt | undefined,
      appendedAssignmentReceipts: emptyAssignmentReceipts,
      onLeadInputSent,
      onLeadInputRejected,
      noteTeamEnd,
      deviceId,
    };
    function insertChatCard(leadSessionId: string) {
      if (state.card || !isDataOwnerGenerationCurrent(owner) || !runState.has(run)) return;
      const card = { leadSessionId, clientId: run.id, createdAt: new Date().toISOString() };
      state.card = card;
      makerChatStore.insertSystemCard(leadSessionId, 'orca-team-enable', { runId: run.id }, card);
    }
    function stopEndedTeam() {
      state.teamEnded = true;
      queue.stop('team-changed');
    }
    function noteTeamEnd(event: TeamEndEvent) {
      const { leadSessionId } = event;
      if (!isDataOwnerGenerationCurrent(owner) || event.deviceId !== deviceId
        || (createsCompanionLead && leadSessionId === input.leadSessionId)) return;
      const first = queue.getSnapshot().members[0]?.progress;
      if (appendTeam && input.leadSessionId === leadSessionId) {
        stopEndedTeam();
      } else if ((first?.status === 'created' || first?.status === 'uncertain') && first.leadSessionId === leadSessionId) {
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
      const previous = observed;
      const changed = current.leadSessionId !== previous.leadSessionId || current.status !== previous.status;
      observed = current;
      if (appendDraftScope && submittedAppendMembers && current.status === 'finished' && (previous.status !== 'finished'
        || current.reconciliation !== previous.reconciliation)) {
        const reconciled = new Set(current.reconciliation?.map(({ memberId }) => memberId));
        const completed = new Map<string, string>();
        for (const { id, progress } of current.members) {
          const submitted = submittedAppendMembers.get(id);
          if (submitted !== undefined && (progress.status === 'created' || reconciled.has(id))) {
            completed.set(id, submitted);
          }
        }
        removeAppendedDraftMembers(appendDraftScope, completed, current.members.every(({ progress }) => progress.status === 'created'));
      }
      const first = current.members[0]?.progress;
      if ((first?.status === 'created' || first?.status === 'uncertain') && first.leadSessionId
        && earlyCompanionTeamEnds.delete(first.leadSessionId)) stopEndedTeam();
      if (createsCompanionLead && first?.status === 'created' && current.leadSessionId === first.leadSessionId
        && first.leadSessionId !== input.leadSessionId) insertChatCard(first.leadSessionId);
      if (changed) publish({ ...snapshot });
      if (onAppendedCreated) {
        for (let index = 1; index < current.members.length; index++) {
          const { progress } = current.members[index];
          if (progress.status === 'created' && previous.members[index].progress.status !== 'created'
            && current.leadSessionId === progress.leadSessionId) {
            onAppendedCreated(progress, input.members[index].form);
          }
        }
      }
      if (notifiedFirstCreated || first?.status !== 'created' || current.leadSessionId !== first.leadSessionId) return;
      notifiedFirstCreated = true;
      queueMicrotask(() => {
        if (isDataOwnerGenerationCurrent(owner)) {
          onFirstCreated?.(first, input.members[0].form, !!viewId && !state.backgrounded && !state.teamEnded && isViewing(run, viewId));
        }
      });
    }
    runState.set(run, state);
    publish({ runs: [...snapshot.runs, run], viewing: viewId ? { run, viewId } : snapshot.viewing });
    if (!createsCompanionLead) insertChatCard(input.leadSessionId);
    void queue.start();
    return run;
  },
  presentNewTaskRun(leadSessionId: string, viewId: string) {
    if (!isOrcaTeamModeEnabled()) return;
    const run = snapshot.runs.find(item => item.sourceSessionId === leadSessionId && runState.get(item)?.pendingNewTaskView);
    const state = run && runState.get(run);
    if (!run || !state) return;
    state.pendingNewTaskView = false;
    publish({ ...snapshot, viewing: { run, viewId } });
  },
  captureLeadInputAcceptance(leadSessionId: string): (() => void) | undefined {
    const owner = getDataOwnerGeneration();
    const run = snapshot.runs.find(item => item.sourceSessionId === leadSessionId && runState.get(item)?.newTask);
    const state = run && runState.get(run);
    if (!run || !state) return;
    return () => {
      if (state.leadInputSent || !isDataOwnerGenerationCurrent(owner)) return;
      state.leadInputSent = true;
      state.onLeadInputSent?.();
      if (runState.get(run) === state) publish({ ...snapshot });
    };
  },
  captureLeadInputRejection(leadSessionId: string): (() => void) | undefined {
    const owner = getDataOwnerGeneration();
    const run = snapshot.runs.find(item => item.sourceSessionId === leadSessionId && runState.get(item)?.newTask);
    const state = run && runState.get(run);
    if (!state?.onLeadInputRejected) return;
    return () => {
      if (!state.leadInputSent && isDataOwnerGenerationCurrent(owner)) state.onLeadInputRejected?.();
    };
  },
  hasSentLeadInput(run: TeamEnableRun) {
    return runState.get(run)?.leadInputSent === true;
  },
  confirmFirstAssignment(leadSessionId: string, workerSessionId: string, queued: boolean) {
    const run = snapshot.runs.find(item => {
      const first = item.queue.getSnapshot().members[0]?.progress;
      return item.sourceSessionId === leadSessionId && runState.get(item)?.newTask
        && first?.status === 'created' && first.workerSessionId === workerSessionId;
    });
    const state = run && runState.get(run);
    if (!state || state.firstAssignmentReceipt) return;
    state.firstAssignmentReceipt = queued ? 'queued' : 'accepted';
    publish({ ...snapshot });
  },
  hasConfirmedFirstAssignment(run: TeamEnableRun) {
    return runState.get(run)?.firstAssignmentReceipt !== undefined;
  },
  getFirstAssignmentReceipt(run: TeamEnableRun) {
    return runState.get(run)?.firstAssignmentReceipt;
  },
  confirmAppendedAssignment(leadSessionId: string, workerSessionId: string, queued: boolean) {
    const run = snapshot.runs.find(item => item.sourceSessionId === leadSessionId && runState.get(item)?.newTask
      && item.queue.getSnapshot().members.slice(1).some(({ progress }) =>
        progress.status === 'created' && progress.workerSessionId === workerSessionId));
    const state = run && runState.get(run);
    if (!state || state.appendedAssignmentReceipts.has(workerSessionId)) return;
    state.appendedAssignmentReceipts = new Map(state.appendedAssignmentReceipts).set(workerSessionId, queued ? 'queued' : 'accepted');
    publish({ ...snapshot });
  },
  getAppendedAssignmentReceipts(run: TeamEnableRun): AppendedAssignmentReceipts {
    return runState.get(run)?.appendedAssignmentReceipts ?? emptyAssignmentReceipts;
  },
  view(run: TeamEnableRun, viewId: string) {
    if (isOrcaTeamModeEnabled() && snapshot.runs.includes(run)) publish({ ...snapshot, viewing: { run, viewId } });
  },
  background: backgroundView,
  dismiss: dismissRun,
  async releaseRetiredAppend(run: TeamEnableRun, deviceId: string | null) {
    const state = runState.get(run);
    const originalTeamId = run.appendTeam?.id;
    const progress = run.queue.getSnapshot();
    if (!state || !originalTeamId || (state.deviceId ?? null) !== deviceId
      || progress.status !== 'finished' || !isTeamEnableRunBlocking(run)) return;

    const roster = await readOrcaCreationRoster(run.sourceSessionId, deviceId, { confirmEmptyTeam: true });
    if (!roster || roster.teamId === originalTeamId || runState.get(run) !== state
      || run.queue.getSnapshot() !== progress || !isTeamEnableRunBlocking(run)
      || (getStickySessionDeviceId(run.sourceSessionId) ?? null) !== deviceId) return;

    state.teamEnded = true;
    state.released = true;
    state.backgrounded = true;
    run.queue.stop('team-changed');
    publish({ ...snapshot, viewing: snapshot.viewing?.run === run ? null : snapshot.viewing });
  },
  async complete(run: TeamEnableRun, viewId: string) {
    const state = runState.get(run);
    if (!state || !isViewing(run, viewId)) return;
    const { queue } = run;
    const current = queue.getSnapshot();
    if (current.status === 'finished' && isTeamEnableRunBlocking(run)) {
      if (run.appendTeam && current.members.every(({ id, progress }) =>
        progress.status !== 'uncertain' || current.reconciliation?.some(match => match.memberId === id))) {
        state.released = true;
        dismissRun(run, viewId);
        return;
      }
      const ended = state.teamEnded || await queue.confirmTeamEnded(state.deviceId ?? null);
      if (runState.get(run) !== state) return;
      if (ended || state.teamEnded) {
        queue.stop('team-changed');
        state.released = true;
        state.backgrounded = true;
        publish({ ...snapshot, viewing: isViewing(run, viewId) ? null : snapshot.viewing });
        return;
      }
    }
    dismissRun(run, viewId);
  },
  captureTeamEnd,
  confirmTeamEnd(leadSessionId: string, deviceId?: string) {
    captureTeamEnd(leadSessionId, deviceId)();
  },
};

export type { TeamEnableRun };
