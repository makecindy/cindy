import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

import type { CreateWorkerForm } from './CreateWorkerPopover';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import type { OrcaMemberCreationResult } from './orcaMemberCreation';
import { createWorkerLabel } from './workerLabel';

export interface OrcaQueuedMember {
  id: string;
  form: CreateWorkerForm;
}

type QueueWorker = Pick<WorkerInfo, 'workerId' | 'sessionId' | 'label' | 'status'>;

export interface OrcaActiveTeamCreationState {
  teamId: string | null;
  hardLimit: number;
  workers: readonly QueueWorker[];
}

type StopReason = 'owner-changed' | 'team-changed' | 'stopped';
type NotStartedReason = StopReason
  | 'state-unavailable'
  | 'capacity'
  | 'first-member-failed'
  | 'first-member-uncertain'
  | 'device-unavailable';

export interface OrcaQueuedMemberProgress {
  readonly id: string;
  readonly label: string | null;
  readonly progress:
    | { status: 'pending' | 'creating' }
    | { status: 'not-started'; reason: NotStartedReason }
    | OrcaMemberCreationResult;
}

export interface OrcaMemberCreationQueueSnapshot {
  readonly status: 'idle' | 'running' | 'finished';
  readonly leadSessionId: string | null;
  readonly members: readonly OrcaQueuedMemberProgress[];
}

type RequestMember = (request: {
  leadSessionId: string;
  form: CreateWorkerForm;
  label: string;
}) => Promise<OrcaMemberCreationResult>;

export interface OrcaMemberCreationQueueInput {
  leadSessionId: string;
  leadDeviceId?: string;
  members: readonly OrcaQueuedMember[];
  readActiveTeamState: (leadSessionId: string) => Promise<OrcaActiveTeamCreationState | null>;
  enableFirst?: RequestMember;
  append: RequestMember;
}

export function createOrcaMemberCreationQueue(input: OrcaMemberCreationQueueInput) {
  const owner = getDataOwnerGeneration();
  const members = input.members.map(({ id, form }) => ({ id, form: { ...form } }));
  const devices = members.map(({ form }) => form.executionDeviceId ?? input.leadDeviceId);
  const listeners = new Set<() => void>();
  let snapshot: OrcaMemberCreationQueueSnapshot = {
    status: 'idle',
    leadSessionId: input.leadSessionId,
    members: members.map(({ id }) => ({ id, label: null, progress: { status: 'pending' } })),
  };
  let active: Promise<OrcaMemberCreationQueueSnapshot> | null = null;
  let teamId: string | null = null;
  let stopReason: StopReason | null = null;

  function publish(patch: Partial<OrcaMemberCreationQueueSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  }

  function updateMember(index: number, patch: Partial<OrcaQueuedMemberProgress>) {
    publish({ members: snapshot.members.map((member, i) => i === index ? { ...member, ...patch } : member) });
  }

  function skipPending(reason: NotStartedReason, matches = (_index: number) => true) {
    publish({
      members: snapshot.members.map((member, index) => member.progress.status === 'pending' && matches(index)
        ? { ...member, progress: { status: 'not-started', reason } }
        : member),
    });
  }

  function stop(reason: StopReason = 'stopped') {
    if (stopReason) return;
    stopReason = reason;
    skipPending(reason);
  }

  function canSend() {
    if (!isDataOwnerGenerationCurrent(owner)) stop('owner-changed');
    return stopReason === null;
  }

  async function readState(leadSessionId: string) {
    try {
      const state = await input.readActiveTeamState(leadSessionId);
      return state && Number.isSafeInteger(state.hardLimit) && state.hardLimit >= 0 ? state : null;
    } catch {
      return null;
    }
  }

  function allocatePendingLabels(state: OrcaActiveTeamCreationState) {
    const occupied = state.workers.flatMap(({ label }) => label ? [label] : []);
    for (const member of snapshot.members) {
      if (member.label && member.progress.status !== 'pending') occupied.push(member.label);
    }
    const planned = [...snapshot.members];
    for (const [i, member] of planned.entries()) {
      if (member.progress.status !== 'pending') continue;
      const label = member.label && !occupied.some(used => used.toLowerCase() === member.label)
        ? member.label
        : createWorkerLabel(members[i].form.role, occupied);
      if (occupied.some(used => used.toLowerCase() === label)) {
        skipPending('state-unavailable');
        return false;
      }
      occupied.push(label);
      planned[i] = { ...member, label };
    }
    publish({ members: planned });
    return true;
  }

  async function send(index: number, leadSessionId: string, request: RequestMember) {
    const member = snapshot.members[index];
    if (member.progress.status !== 'pending' || member.label === null || !canSend()) return null;
    updateMember(index, { progress: { status: 'creating' } });
    if (!canSend()) {
      updateMember(index, { progress: { status: 'not-started', reason: stopReason ?? 'stopped' } });
      return null;
    }

    let result: OrcaMemberCreationResult;
    try {
      result = await request({ leadSessionId, form: members[index].form, label: member.label });
    } catch (cause) {
      result = { status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause } };
    }
    if (!isDataOwnerGenerationCurrent(owner)) {
      stop('owner-changed');
      result = { status: 'uncertain', leadSessionId: null, error: { code: 'OTHER', cause: new Error('Orca creation account changed') } };
    }
    updateMember(index, { label: result.status === 'created' ? result.label : member.label, progress: result });
    return result;
  }

  function availableSlots(state: OrcaActiveTeamCreationState) {
    const activeCount = state.workers.filter(worker => isActiveWorkerStatus(worker.status)).length;
    const listed = new Set(state.workers.map(worker => worker.workerId));
    const reserved = snapshot.members.filter(({ progress }) =>
      progress.status === 'creating' || progress.status === 'uncertain'
      || (progress.status === 'created' && !listed.has(progress.workerId))).length;
    return state.hardLimit - activeCount - reserved;
  }

  async function appendPending(leadSessionId: string, initial: OrcaActiveTeamCreationState) {
    const batches = new Map<string | undefined, Promise<void>>();
    let state: OrcaActiveTeamCreationState | null = initial;
    while (canSend() && snapshot.members.some(member => member.progress.status === 'pending')) {
      const hasFreeDevice = snapshot.members.some((member, i) =>
        member.progress.status === 'pending' && !batches.has(devices[i]));
      if (!hasFreeDevice) {
        await Promise.race(batches.values());
        continue;
      }
      if (!state) {
        state = await readState(leadSessionId);
        if (!canSend()) break;
        if (!state) {
          skipPending('state-unavailable');
          break;
        }
        if (state.teamId !== teamId) {
          stop('team-changed');
          break;
        }
      }
      let slots = availableSlots(state);
      const selected = new Map<string | undefined, number[]>();
      for (const [i, member] of snapshot.members.entries()) {
        if (slots <= 0) break;
        const device = devices[i];
        if (member.progress.status !== 'pending' || batches.has(device)) continue;
        const group = selected.get(device) ?? [];
        if (group.length >= 2) continue;
        group.push(i);
        selected.set(device, group);
        slots -= 1;
      }
      for (const [device, indices] of selected) {
        const batch = Promise.all(indices.map(async (i) => {
          const result = await send(i, leadSessionId, input.append);
          if (result?.status !== 'not-created' && result?.status !== 'uncertain') return;
          if (result.error.code === 'WORKER_LIMIT_HARD_EXCEEDED') skipPending('capacity');
          if (result.error.code === 'NOT_FOUND') stop('team-changed');
          if (result.error.code === 'DEVICE_UNAVAILABLE') skipPending('device-unavailable', j => devices[j] === device);
        })).then(() => { batches.delete(device); });
        batches.set(device, batch);
      }
      if (batches.size === 0) {
        skipPending('capacity');
        break;
      }
      await Promise.race(batches.values());
      state = null;
    }
    await Promise.all(batches.values());
  }

  async function runPending() {
    if (!canSend() || !snapshot.members.some(member => member.progress.status === 'pending')) return;
    const enableFirst = snapshot.members[0]?.progress.status === 'pending' ? input.enableFirst : undefined;
    const leadSessionId = enableFirst ? input.leadSessionId : snapshot.leadSessionId;
    if (leadSessionId === null) {
      skipPending('state-unavailable');
      return;
    }
    let state = await readState(leadSessionId);
    if (!canSend()) return;
    if (!state) {
      skipPending('state-unavailable');
      return;
    }
    if (enableFirst ? state.teamId !== null : state.teamId === null || (teamId !== null && teamId !== state.teamId)) {
      stop('team-changed');
      return;
    }
    if (!allocatePendingLabels(state)) return;
    if (availableSlots(state) <= 0) {
      skipPending('capacity');
      return;
    }

    if (enableFirst) {
      const first = await send(0, leadSessionId, enableFirst);
      if (!first || !canSend()) return;
      if (first.status !== 'created') {
        publish({ leadSessionId: first.leadSessionId });
        skipPending(first.status === 'uncertain' ? 'first-member-uncertain' : 'first-member-failed');
        return;
      }
      publish({ leadSessionId: first.leadSessionId });
      if (!snapshot.members.some(member => member.progress.status === 'pending')) return;
      state = await readState(first.leadSessionId);
      if (!canSend()) return;
      if (!state) {
        skipPending('state-unavailable');
        return;
      }
      if (state.teamId === null || !state.workers.some(worker => worker.workerId === first.workerId)) {
        stop('team-changed');
        return;
      }
    }

    teamId = state.teamId;
    await appendPending(snapshot.leadSessionId ?? leadSessionId, state);
  }

  function run(prepare?: () => void) {
    if (active) return active;
    active = Promise.resolve().then(async () => {
      try {
        if (canSend()) {
          prepare?.();
          await runPending();
        }
      } finally {
        publish({ status: 'finished' });
        active = null;
      }
      return snapshot;
    });
    publish({ status: 'running' });
    return active;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start() {
      if (snapshot.status !== 'idle') return active ?? Promise.resolve(snapshot);
      return run();
    },
    retry(selectedIds?: readonly string[]) {
      if (active || snapshot.status !== 'finished' || !canSend()) return active ?? Promise.resolve(snapshot);
      const isRetryable = (member: OrcaQueuedMemberProgress) => member.progress.status === 'not-created'
        && (!selectedIds || selectedIds.includes(member.id));
      if (!snapshot.members.some(isRetryable)) return Promise.resolve(snapshot);
      return run(() => {
        const retryFirst = input.enableFirst && isRetryable(snapshot.members[0]);
        publish({
          members: snapshot.members.map(member => isRetryable(member)
            || (retryFirst && member.progress.status === 'not-started' && member.progress.reason === 'first-member-failed')
            ? { ...member, progress: { status: 'pending' } }
            : member),
        });
      });
    },
    stop,
    async reconcileUncertain() {
      const leadSessionId = snapshot.leadSessionId;
      if (leadSessionId === null || !isDataOwnerGenerationCurrent(owner)) return null;
      const uncertain = snapshot.members.filter(member => member.progress.status === 'uncertain');
      if (uncertain.length === 0) return [];
      const state = await readState(leadSessionId);
      if (!isDataOwnerGenerationCurrent(owner) || !state?.teamId || (teamId && state.teamId !== teamId)) return null;
      return uncertain.flatMap((member) => {
        const worker = state.workers.find(candidate => candidate.label === member.label);
        return worker ? [{ memberId: member.id, worker }] : [];
      });
    },
  };
}
