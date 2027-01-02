import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import { createOrcaMemberCreationQueue, type OrcaMemberCreationQueueInput, type OrcaQueuedMember, type OrcaMemberCreationQueueSnapshot } from './orcaMemberCreationQueue';
import { readOrcaCreationRoster } from './orcaMemberCreationState';
import type { OrcaMemberCreationResult } from './orcaMemberCreation';
import type { CreateWorkerForm } from './workerFormDraft';
import type { WorkerTeamAppend, WorkerTeamCanvas, WorkerTeamDraft } from './workerTeamDraft';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { removeAppendedDraftMembers, workerTeamAppendDraftScope } from './workerTeamDraftMemory';
import type { TFunction } from 'i18next';
import { existingWorkerTeamIdentities, planWorkerTeamNames } from './workerLabel';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';
import { formatWorkerModelName, selectedWorkerModelId } from './workerModelName';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { createTeamSubmissionRecorder } from './workerSubmissionMemory';
import { prependOrcaWorkerOrder, readWorkerOrderSnapshot, workerOrderKey } from './lib/workerOrderStore';

const log = createLogger('orcaTeamEnableRun');

export interface TeamEnableMember extends OrcaQueuedMember {
  readonly displayName: string;
  readonly botName?: string;
  readonly modelLabel?: string;
  readonly pluginEngineName?: string;
}

export function getTeamEnableDisplay(run: TeamEnableRun, snapshot: OrcaMemberCreationQueueSnapshot, t: TFunction, workers: readonly WorkerInfo[]) {
  const workersById = new Map(workers.map(worker => [worker.workerId, worker]));
  const createdWorkers = new Set<string>();
  const reconciledWorkers = new Map(snapshot.reconciliation?.map(({ memberId, worker }) => [memberId, worker.workerId]));
  const planned = run.members.map(({ id, form, botName }, index) => {
    const { label, progress } = snapshot.members[index];
    if (progress.status === 'created') createdWorkers.add(progress.workerId);
    else if (progress.status === 'uncertain') {
      const workerId = reconciledWorkers.get(id)
        ?? (label ? snapshot.roster?.find(worker => worker.label === label)?.workerId : undefined);
      if (workerId) createdWorkers.add(workerId);
    }
    return {
      workerId: id,
      role: form.role,
      label,
      bot: botName ? { name: botName } : undefined,
    };
  });
  const initial = existingWorkerTeamIdentities(run.appendTeam?.existingMembers);
  const initialById = new Map(initial.map(worker => [worker.workerId, worker]));
  const existing = snapshot.roster?.flatMap(({ workerId, role, label, bot, status }) => {
    if (createdWorkers.has(workerId) || !isActiveWorkerStatus(status)) return [];
    const identity = role === undefined ? initialById.get(workerId) : { workerId, role, label, bot };
    return identity ? [identity] : [];
  }) ?? initial;
  const occupiedLabels = snapshot.roster?.flatMap(({ label }) => label ? [label] : [])
    ?? run.appendTeam?.occupiedLabels ?? [];
  const { names, existingNames } = planWorkerTeamNames(planned, existing, occupiedLabels, t);
  return {
    members: run.members.map(({ form, modelLabel }, index) => {
      const { progress } = snapshot.members[index];
      const worker = form.modelGroup && progress.status === 'created' ? workersById.get(progress.workerId) : undefined;
      const selectedModelId = selectedWorkerModelId(form.model, form.modelGroup);
      const modelId = worker?.model || selectedModelId;
      return {
        name: names[index],
        model: formatWorkerModelName({
          modelId,
          modelName: modelId === selectedModelId && selectedModelId ? modelLabel : undefined,
          pluginModelName: form.agent === 'acp' && modelId === selectedModelId && selectedModelId ? form.model : undefined,
          routeName: worker?.modelGroupRouteName ?? modelLabel,
        }),
        effort: form.modelGroup ? worker?.effort : selectedModelId ? form.effort : undefined,
      };
    }),
    existingNames,
  };
}

type TeamRunInput = OrcaMemberCreationQueueInput & {
  readonly members: readonly TeamEnableMember[];
  readonly translate: (key: string) => string;
};

type TeamEndEvent = {
  leadSessionId: string;
  deviceId: string | undefined;
  owner: ReturnType<typeof getDataOwnerGeneration>;
};

interface TeamEnableRun {
  readonly id: string;
  readonly sourceSessionId: string;
  readonly single?: true;
  readonly leadDeviceId?: string;
  readonly remoteFirstTeam?: boolean;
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
  continuedInBackground: boolean;
  teamEnded: boolean;
  released: boolean;
  releasedUncertainIds: Set<string>;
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
  const state = runState.get(run);
  const current = run.queue.getSnapshot();
  return current.status !== 'finished' || (!state?.released
    && current.members.some(({ id, progress }) =>
      progress.status === 'uncertain' && !state?.releasedUncertainIds.has(id)));
}

export function createdTeamWorkerIds(run: TeamEnableRun): string[] {
  return run.queue.getSnapshot().members.flatMap(({ progress }) => progress.status === 'created' ? [progress.workerId] : []);
}

export function isTeamEnableRunForSession(run: TeamEnableRun, sessionId: string, deviceId: string | null | undefined = getStickySessionDeviceId(sessionId)) {
  return (run.leadDeviceId ?? null) === (deviceId ?? null)
    && (run.sourceSessionId === sessionId || run.queue.getSnapshot().leadSessionId === sessionId);
}

function removeRun(run: TeamEnableRun) {
  runState.get(run)?.unsubscribe();
  runState.delete(run);
  publish({ runs: snapshot.runs.filter(item => item !== run), viewing: snapshot.viewing?.run === run ? null : snapshot.viewing });
}

function isViewing(run: TeamEnableRun, viewId: string) {
  return snapshot.viewing?.run === run && snapshot.viewing.viewId === viewId;
}

function backgroundView(viewId: string, continuedRun?: TeamEnableRun) {
  const viewing = snapshot.viewing;
  if (viewing?.viewId !== viewId || (continuedRun && viewing.run !== continuedRun)) return;
  const state = runState.get(viewing.run);
  if (state) {
    state.backgrounded = true;
    if (continuedRun?.remoteFirstTeam) {
      state.continuedInBackground = true;
    }
  }
  publish({ ...snapshot, viewing: null });
}

function dismissRun(run: TeamEnableRun, viewId: string) {
  if (!isViewing(run, viewId)) return;
  const state = runState.get(run);
  if (!state) return;
  if (isTeamEnableRunBlocking(run) || state.released || state.releasedUncertainIds.size > 0 || state.card) {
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

function isTrackingRemoteFirstEnable(run: TeamEnableRun): boolean {
  if (!run.remoteFirstTeam || runState.get(run)?.teamEnded) return false;
  const status = run.queue.getSnapshot().members[0]?.progress.status;
  return status === 'creating' || status === 'created' || status === 'uncertain';
}

export const orcaTeamEnableRuns = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: () => snapshot,
  tracksRemoteFirstEnable(leadSessionId: string, deviceId: string): boolean {
    return snapshot.runs.some(run =>
      isTeamEnableRunForSession(run, leadSessionId, deviceId) && isTrackingRemoteFirstEnable(run));
  },
  suppressesPassiveReveal(run: TeamEnableRun): boolean {
    const state = runState.get(run);
    return state?.continuedInBackground === true && (state.teamEnded || isTrackingRemoteFirstEnable(run));
  },
  acknowledgeRemoteTeamEndProjection(leadSessionId: string, deviceId: string) {
    let changed = false;
    for (const run of snapshot.runs) {
      const state = runState.get(run);
      if (!state?.continuedInBackground || !state.teamEnded || !isTeamEnableRunForSession(run, leadSessionId, deviceId)) continue;
      state.continuedInBackground = false;
      changed = true;
    }
    if (changed) publish({ ...snapshot });
  },
  findChatCardRun(sessionId: string, runId: string) {
    return snapshot.runs.find(run => run.id === runId && (!run.remoteFirstTeam || isTeamEnableRunForSession(run, sessionId))
      && runState.get(run)?.card?.leadSessionId === sessionId);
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
    const deviceId = createsCompanionLead ? undefined : (input.leadDeviceId ?? getStickySessionDeviceId(input.leadSessionId));
    const previousRuns = snapshot.runs.filter(run => isTeamEnableRunForSession(run, input.leadSessionId, deviceId ?? null));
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
    const rememberMember = input.single ? undefined : createTeamSubmissionRecorder(owner, input.translate, deviceId);
    const valuesByMember = new Map(draft.members.map(({ id, values }) => [id, values]));
    const rememberedMemberIds = new Set<string>();
    const queue = createOrcaMemberCreationQueue(input);
    const run = {
      id: crypto.randomUUID(), sourceSessionId: input.leadSessionId, single: input.single,
      leadDeviceId: deviceId, remoteFirstTeam: input.remoteFirstTeam, members: input.members, queue, draft, canvas, leadTitle, appendTeam,
    };
    let observed = queue.getSnapshot();
    let notifiedFirstCreated = false;
    const earlyCompanionTeamEnds = new Set<string>();
    const state = {
      unsubscribe: queue.subscribe(onQueueChange),
      backgrounded: false,
      continuedInBackground: false,
      teamEnded: false,
      released: false,
      releasedUncertainIds: new Set<string>(),
      card: null as TeamChatCard | null,
      newTask: !input.single && viewId === undefined,
      pendingNewTaskView: !input.single && viewId === undefined,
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
      const reconciled = current.reconciliation !== previous.reconciliation
        ? new Set(current.reconciliation?.map(({ memberId }) => memberId))
        : undefined;
      if (rememberMember) {
        for (const [index, { id, progress }] of current.members.entries()) {
          if (!rememberedMemberIds.has(id) && (progress.status === 'created' || reconciled?.has(id))) {
            rememberedMemberIds.add(id);
            rememberMember(input.members[index].form, valuesByMember.get(id));
          }
        }
      }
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
    const initialBatch = queue.start();
    if (!input.single) {
      void initialBatch.then(async ({ leadSessionId, members, reconciliation }) => {
        if (!leadSessionId || !isDataOwnerGenerationCurrent(owner)) return;
        const confirmedIds = new Map(reconciliation?.map(({ memberId, worker }) => [memberId, worker.workerId]));
        const idsByDevice = new Map<string | null, string[]>([[null, []]]);
        for (const { deviceId } of canvas?.devices ?? []) idsByDevice.set(deviceId, []);
        for (const [index, { id, progress }] of members.entries()) {
          const workerId = progress.status === 'created' ? progress.workerId : confirmedIds.get(id);
          const values = valuesByMember.get(id);
          const executionDeviceId = values ? values.executionDeviceId : input.members[index].form.executionDeviceId ?? null;
          const ids = idsByDevice.get(executionDeviceId) ?? [];
          if (workerId) ids.push(workerId);
          idsByDevice.set(executionDeviceId, ids);
        }
        const batchIds = [...idsByDevice.values()].flat();
        if (batchIds.length === 0) return;
        const leadDeviceId = input.remoteFirstTeam ? deviceId : getStickySessionDeviceId(leadSessionId);
        const scope = { dataOwnerId: owner.dataOwnerId, leadDeviceId, leadSessionId };
        const orderKey = workerOrderKey(scope);
        const previousOrder = readWorkerOrderSnapshot(orderKey);
        const roster = await readOrcaCreationRoster(leadSessionId, leadDeviceId ?? null);
        if (!isDataOwnerGenerationCurrent(owner) || readWorkerOrderSnapshot(orderKey) !== previousOrder) return;
        if (!roster || !prependOrcaWorkerOrder(scope, batchIds, roster.workers)) {
          log.warn('Could not save the created team Worker order');
        }
      }).catch(() => {
        log.warn('Could not save the created team Worker order');
      });
    }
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
  isCleanlyFinished(run: TeamEnableRun): boolean {
    const state = runState.get(run);
    const current = run.queue.getSnapshot();
    if (!state || state.teamEnded || current.status !== 'finished' || !current.leadSessionId || current.members.length === 0) return false;
    return current.members.every(({ progress }, index) => {
      if (progress.status !== 'created' || progress.leadSessionId !== current.leadSessionId) return false;
      if (!run.members[index]?.form.initialTask?.trim()) return true;
      const receipt = index === 0 ? state.firstAssignmentReceipt : state.appendedAssignmentReceipts.get(progress.workerSessionId);
      const outcome = progress.dispatchOutcome;
      return progress.dispatched === true || receipt !== undefined || (outcome?.kind === 'session-dispatch' && outcome.dispatched);
    });
  },
  view(run: TeamEnableRun, viewId: string) {
    if (isOrcaTeamModeEnabled() && snapshot.runs.includes(run)) publish({ ...snapshot, viewing: { run, viewId } });
  },
  background: backgroundView,
  continueInBackground(run: TeamEnableRun, viewId: string) {
    backgroundView(viewId, run);
  },
  dismiss: dismissRun,
  async leaveUncertainRemoteTeam(run: TeamEnableRun, viewId: string): Promise<boolean> {
    const state = runState.get(run);
    if (!state || !isViewing(run, viewId) || !await run.queue.confirmUncertainRemoteTeam()
      || runState.get(run) !== state || !isViewing(run, viewId)) return false;
    state.released = true;
    dismissRun(run, viewId);
    return true;
  },
  async complete(run: TeamEnableRun, viewId: string): Promise<boolean> {
    const state = runState.get(run);
    const initialViewing = snapshot.viewing;
    if (!state || !isViewing(run, viewId)) return false;
    const isCurrent = () => runState.get(run) === state && snapshot.viewing === initialViewing;
    const { queue } = run;
    const current = queue.getSnapshot();
    const canReleaseReconciled = (snap: OrcaMemberCreationQueueSnapshot) =>
      snap.status === 'finished' && snap.members.every(({ id, progress }) =>
        progress.status !== 'uncertain'
        || state.releasedUncertainIds.has(id)
        || snap.reconciliation?.some(match => match.memberId === id));
    if (current.status === 'finished' && isTeamEnableRunBlocking(run)) {
      if ((run.appendTeam || run.single) && canReleaseReconciled(current)) {
        for (const { id, progress } of current.members) {
          if (progress.status === 'uncertain') state.releasedUncertainIds.add(id);
        }
      } else {
        const ended = state.teamEnded || await queue.confirmTeamEnded(state.deviceId ?? null);
        if (!isCurrent()) return false;
        if (ended || state.teamEnded) {
          state.teamEnded = true;
          queue.stop('team-changed');
          state.released = true;
          state.backgrounded = true;
          if (!isCurrent()) return false;
          publish({ ...snapshot, viewing: null });
          return true;
        }
        const latest = queue.getSnapshot();
        if (latest.members[0]?.progress.status === 'created' && canReleaseReconciled(latest)) {
          for (const { id, progress } of latest.members) {
            if (progress.status === 'uncertain') state.releasedUncertainIds.add(id);
          }
        }
      }
    }
    if (!isCurrent()) return false;
    dismissRun(run, viewId);
    return true;
  },
  captureTeamEnd,
  confirmTeamEnd(leadSessionId: string, deviceId?: string) {
    captureTeamEnd(leadSessionId, deviceId)();
  },
};

export type { TeamEnableRun };
