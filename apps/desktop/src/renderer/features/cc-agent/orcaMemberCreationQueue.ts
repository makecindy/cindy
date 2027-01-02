import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { extractIpcError } from '@/utils/ipcError';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

import type { CreateWorkerForm } from './CreateWorkerPopover';
import type { OrcaMemberCreationResult } from './orcaMemberCreation';
import {
  isOrcaCreationTeamEnded,
  isOrcaCreationTeamEndedByLead,
  readOrcaActiveTeamCreationState,
  readOrcaCreationRoster,
  type OrcaActiveTeamCreationState,
  type OrcaActiveTeamRoster,
  type OrcaCreationRosterWorker,
} from './orcaMemberCreationState';
import type { OrcaWorkerLabelSuggestions } from '../../../shared/orcaWorkerLabelSuggestion';
import { createWorkerLabel, requestWorkerLabelSuggestions, workerRoleForLabel } from './workerLabel';

export type { OrcaActiveTeamCreationState } from './orcaMemberCreationState';

export interface OrcaQueuedMember {
  id: string;
  form: CreateWorkerForm;
}

type StopReason = 'owner-changed' | 'team-changed' | 'device-unavailable' | 'stopped';
type MemberBlockReason = StopReason | 'access-revoked' | 'state-unavailable';
type NotStartedReason = StopReason
  | 'state-unavailable'
  | 'capacity'
  | 'first-member-failed'
  | 'first-member-uncertain';

interface OrcaReconciliationMatch {
  readonly memberId: string;
  readonly worker: OrcaCreationRosterWorker;
}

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
  readonly reconciliation: readonly OrcaReconciliationMatch[] | null;
  readonly verifiedActiveTeam?: boolean;
  readonly roster?: OrcaActiveTeamCreationState['workers'];
}

type RequestMember = (request: {
  leadSessionId: string;
  form: CreateWorkerForm;
  deviceId?: string;
  remoteFirstTeam?: boolean;
  label: string;
  shouldProceed: () => boolean;
  confirmTeamAfterRemotePreflight?: () => Promise<boolean>;
}) => Promise<OrcaMemberCreationResult>;

export type OrcaMemberCreationQueueInput = {
  leadSessionId: string;
  leadDeviceId?: string;
  remoteFirstTeam?: boolean;
  members: readonly OrcaQueuedMember[];
  single?: true;
  readActiveTeamState?: (leadSessionId: string) => Promise<OrcaActiveTeamCreationState | null>;
  readRoster?: (leadSessionId: string) => Promise<OrcaActiveTeamRoster | null>;
  append: RequestMember;
} & ({ enableFirst: RequestMember; expectedTeamId?: never } | { enableFirst?: never; expectedTeamId: string });

export function createOrcaMemberCreationQueue(input: OrcaMemberCreationQueueInput) {
  const owner = getDataOwnerGeneration();
  const members = input.members.map(({ id, form }) => ({ id, form: { ...form } }));
  let leadDeviceId = input.leadDeviceId ?? getStickySessionDeviceId(input.leadSessionId);
  const executionDevice = (index: number) => members[index].form.executionDeviceId ?? leadDeviceId;
  const memberDevices = (index: number) => [executionDevice(index), members[index].form.agentDeviceId];
  const listeners = new Set<() => void>();
  const observedWorkerIds = new Set<string>();
  const blockedDevices = new Set<string>();
  const blockedBeforeWriteByRevocation = new Set<number>();
  let snapshot: OrcaMemberCreationQueueSnapshot = {
    status: 'idle',
    leadSessionId: input.leadSessionId,
    members: members.map(({ id }) => ({ id, label: null, progress: { status: 'pending' } })),
    reconciliation: null,
  };
  let active: Promise<OrcaMemberCreationQueueSnapshot> | null = null;
  let reconciliation: {
    members: readonly OrcaQueuedMemberProgress[];
    promise: Promise<readonly OrcaReconciliationMatch[] | null>;
  } | null = null;
  let teamId: string | null = input.expectedTeamId ?? null;
  let localEnableAttempt: { previousFailure?: string; startedAt: number; endedAt: number } | undefined;
  let stopReason: StopReason | null = null;
  let labelSuggestions: OrcaWorkerLabelSuggestions | undefined;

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
    if (input.remoteFirstTeam && (!input.leadDeviceId || getStickySessionDeviceId(input.leadSessionId) !== leadDeviceId)) stop('team-changed');
    if (leadDeviceId && revokedDevicesStore.has(leadDeviceId)) stop('device-unavailable');
    return stopReason === null;
  }

  function hasRevokedMemberDevice(index: number) {
    return memberDevices(index).some(device => device && revokedDevicesStore.has(device));
  }

  function memberBlockReason(index: number): MemberBlockReason | null {
    if (!canSend()) return stopReason ?? 'stopped';
    if (hasRevokedMemberDevice(index)) return 'access-revoked';
    return memberDevices(index).some(device => device && blockedDevices.has(device)) ? 'device-unavailable' : null;
  }

  function markBlockedMember(index: number, reason: MemberBlockReason, noWrite: boolean) {
    if (reason === 'access-revoked' && noWrite) blockedBeforeWriteByRevocation.add(index);
    updateMember(index, {
      progress: { status: 'not-started', reason: reason === 'access-revoked' ? 'device-unavailable' : reason },
    });
  }

  async function readState(leadSessionId: string) {
    try {
      const state = input.readActiveTeamState
        ? await input.readActiveTeamState(leadSessionId)
        : await readOrcaActiveTeamCreationState(leadSessionId, leadDeviceId ?? null);
      if (!state || !Number.isSafeInteger(state.hardLimit) || state.hardLimit < 0) return null;
      for (const worker of state.workers) observedWorkerIds.add(worker.workerId);
      return state;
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
        : createWorkerLabel(workerRoleForLabel(members[i].form.role, labelSuggestions), occupied);
      if (occupied.some(used => used.toLowerCase() === label)) {
        skipPending('state-unavailable');
        return false;
      }
      occupied.push(label);
      planned[i] = { ...member, label };
    }
    publish({ members: planned, roster: [...state.workers] });
    return true;
  }

  async function send(index: number, leadSessionId: string, request: RequestMember) {
    const member = snapshot.members[index];
    if (member.progress.status !== 'pending' || member.label === null) return null;
    const blocked = memberBlockReason(index);
    if (blocked) {
      markBlockedMember(index, blocked, true);
      return null;
    }
    updateMember(index, { progress: { status: 'creating' } });
    const beforeRequest = memberBlockReason(index);
    if (beforeRequest) {
      markBlockedMember(index, beforeRequest, true);
      return null;
    }

    let writeBlock: MemberBlockReason | null = null;
    const expectedTeamId = teamId;
    const shouldProceed = () => {
      writeBlock = memberBlockReason(index);
      return writeBlock === null;
    };
    let result: OrcaMemberCreationResult;
    try {
      result = await request({
        leadSessionId, form: members[index].form, label: member.label, shouldProceed,
        ...(leadDeviceId ? { deviceId: leadDeviceId } : {}),
        ...(input.remoteFirstTeam ? { remoteFirstTeam: true } : {}),
        ...(expectedTeamId !== null ? {
          confirmTeamAfterRemotePreflight: async () => {
            const roster = await readRoster(leadSessionId, true);
            if (!shouldProceed()) return false;
            if (!roster) {
              writeBlock = 'state-unavailable';
              return false;
            }
            if (roster.teamId !== expectedTeamId) stop('team-changed');
            return shouldProceed();
          },
        } : {}),
      });
    } catch (cause) {
      result = { status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause } };
    }
    if (!isDataOwnerGenerationCurrent(owner)) {
      stop('owner-changed');
      if (result.status === 'not-created') {
        updateMember(index, { progress: { status: 'not-started', reason: 'owner-changed' } });
        return null;
      }
      result = { status: 'uncertain', leadSessionId: null, error: { code: 'OTHER', cause: new Error('Orca creation account changed') } };
    }
    if (result.status === 'not-created' && result.error.code === 'CANCELLED') {
      const noNewLead = result.leadSessionId === null || result.leadSessionId === leadSessionId;
      markBlockedMember(index, writeBlock ?? 'stopped', noNewLead);
      return null;
    }
    updateMember(index, { label: result.status === 'created' ? result.label : member.label, progress: result });
    return result;
  }

  function availableSlots(state: OrcaActiveTeamCreationState) {
    const activeCount = state.workers.filter(worker => isActiveWorkerStatus(worker.status)).length;
    const reserved = snapshot.members.filter(({ progress }) =>
      progress.status === 'creating' || progress.status === 'uncertain'
      || (progress.status === 'created' && !observedWorkerIds.has(progress.workerId))).length;
    return state.hardLimit - activeCount - reserved;
  }

  async function appendPending(leadSessionId: string, initial: OrcaActiveTeamCreationState) {
    const batches = new Map<string | undefined, Promise<void>>();
    let state: OrcaActiveTeamCreationState | null = initial;
    while (canSend() && snapshot.members.some(member => member.progress.status === 'pending')) {
      const hasFreeDevice = snapshot.members.some((member, i) =>
        member.progress.status === 'pending' && !batches.has(executionDevice(i)));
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
        const device = executionDevice(i);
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
          const { ipcCode, cause } = result.error;
          if (ipcCode !== 'DEVICE_LINK_CONTROL_DISABLED' && ipcCode !== 'DEVICE_LINK_REMOTE_DISABLED'
              && ipcCode !== 'DEVICE_LINK_ACCESS_REVOKED') return;
          const ipcError = extractIpcError(cause) ?? (cause instanceof Error ? extractIpcError(cause.cause) : null);
          const leadAccessChanged = ipcCode !== 'DEVICE_LINK_ACCESS_REVOKED'
            || ipcError?.message === 'access revoked by target device';
          if (leadDeviceId && (leadAccessChanged || revokedDevicesStore.has(leadDeviceId))) {
            stop('device-unavailable');
            return;
          }
          const { agentDeviceId, modelGroup } = members[i].form;
          const affectedDevice = ipcCode === 'DEVICE_LINK_ACCESS_REVOKED'
            ? (modelGroup ? undefined : agentDeviceId)
            : device;
          if (affectedDevice) {
            blockedDevices.add(affectedDevice);
            skipPending('device-unavailable', j =>
              executionDevice(j) === affectedDevice || members[j].form.agentDeviceId === affectedDevice);
          }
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
    if (labelSuggestions === undefined) {
      const request = requestWorkerLabelSuggestions(members.map(({ form }) => form.role));
      if (request) {
        labelSuggestions = await request;
        if (!canSend()) return;
      }
    }
    let state = await readState(leadSessionId);
    if (!canSend()) return;
    if (!state) {
      skipPending('state-unavailable');
      return;
    }
    const canRecoverEmptyTeam = input.single && state.workers.length === 0;
    const first = snapshot.members[0]?.progress;
    if (!enableFirst && input.remoteFirstTeam && teamId === null && first?.status === 'created'
        && state.teamId && state.workers.some(worker => worker.workerId === first.workerId)) {
      teamId = state.teamId;
    }
    if (enableFirst ? state.teamId !== null && !canRecoverEmptyTeam : teamId === null || teamId !== state.teamId) {
      stop('team-changed');
      return;
    }
    if (!allocatePendingLabels(state)) return;
    if (availableSlots(state) <= 0) {
      skipPending('capacity');
      return;
    }

    if (enableFirst) {
      const startedAt = Date.now();
      const first = await send(0, leadSessionId, enableFirst);
      localEnableAttempt = first?.status === 'uncertain' && first.error.ipcCode === 'INTERNAL'
        && first.leadSessionId === leadSessionId && !input.single && !input.remoteFirstTeam
        && !leadDeviceId && !memberDevices(0).some(Boolean)
        ? { previousFailure: state.failedLocalTeam?.id, startedAt, endedAt: Date.now() }
        : undefined;
      if (first && isDataOwnerGenerationCurrent(owner)) {
        if (!input.remoteFirstTeam && first.leadSessionId && first.leadSessionId !== leadSessionId) {
          leadDeviceId = getStickySessionDeviceId(first.leadSessionId);
        }
        publish({ leadSessionId: first.leadSessionId });
      }
      if (!canSend()) return;
      if (!first) {
        skipPending('first-member-failed');
        return;
      }
      if (first.status !== 'created') {
        skipPending(first.status === 'uncertain' ? 'first-member-uncertain' : 'first-member-failed');
        return;
      }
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

  async function readRoster(leadSessionId: string, confirmEmptyTeam = false) {
    try {
      return input.readRoster
        ? await input.readRoster(leadSessionId)
        : await readOrcaCreationRoster(leadSessionId, leadDeviceId ?? null, { confirmEmptyTeam });
    } catch {
      return null;
    }
  }

  function reconcileUncertain(): Promise<readonly OrcaReconciliationMatch[] | null> {
    const leadSessionId = snapshot.leadSessionId;
    if (leadSessionId === null || !isDataOwnerGenerationCurrent(owner)) return Promise.resolve(null);
    const uncertain = snapshot.members.filter(member => member.progress.status === 'uncertain');
    if (uncertain.length === 0) return Promise.resolve([]);
    const inFlight = reconciliation;
    if (inFlight) {
      return uncertain.every(member => inFlight.members.includes(member))
        ? inFlight.promise
        : inFlight.promise.then(reconcileUncertain);
    }

    const attempt = localEnableAttempt;
    const promise = readRoster(leadSessionId, !!input.remoteFirstTeam || !!attempt).then((state) => {
      reconciliation = null;
      if (!isDataOwnerGenerationCurrent(owner)) return null;
      if (attempt && state && (state.teamId || state.workers.length)) localEnableAttempt = undefined;
      const failed = state?.failedLocalTeam;
      if (attempt && attempt === localEnableAttempt && failed?.workerCleanupConfirmed && failed.id !== attempt.previousFailure
          && attempt.startedAt <= failed.createdAt && failed.createdAt <= failed.completedAt
          && failed.completedAt <= attempt.endedAt && canSend()) {
        localEnableAttempt = undefined;
        publish({
          reconciliation: null,
          members: snapshot.members.map((member, index) => {
            const { progress } = member;
            if (index === 0 && progress.status === 'uncertain') {
              return { ...member, progress: { ...progress, status: 'not-created' } };
            }
            return progress.status === 'not-started' && progress.reason === 'first-member-uncertain'
              ? { ...member, progress: { status: 'not-started', reason: 'first-member-failed' } }
              : member;
          }),
        });
        return [];
      }
      const matches = state && (state.workers.length === 0 || (state.teamId && (!teamId || state.teamId === teamId)))
        ? uncertain.flatMap((member) => {
            const worker = state.workers.find(candidate => candidate.label === member.label);
            return worker ? [{ memberId: member.id, worker }] : [];
          })
        : null;
      if (matches && state) for (const worker of state.workers) observedWorkerIds.add(worker.workerId);
      publish({ reconciliation: matches, ...(input.remoteFirstTeam ? { verifiedActiveTeam: !!state?.teamId } : {}) });
      return matches;
    });
    reconciliation = { members: uncertain, promise };
    return promise;
  }

  function run(prepare?: () => void) {
    if (active) return active;
    active = Promise.resolve().then(async () => {
      try {
        if (canSend()) {
          blockedDevices.clear();
          prepare?.();
          await runPending();
        }
        if (snapshot.members.some(member => member.progress.status === 'uncertain')) await reconcileUncertain();
      } finally {
        publish({ status: 'finished' });
        active = null;
      }
      return snapshot;
    });
    publish({ status: 'running' });
    return active;
  }

  function canRetryMember(progress: OrcaQueuedMemberProgress['progress'], index: number) {
    return progress.status === 'not-created' || (progress.status === 'not-started'
      && ((input.single && (progress.reason === 'state-unavailable' || progress.reason === 'capacity'))
        || (input.remoteFirstTeam && index > 0 && progress.reason === 'state-unavailable'
          && snapshot.members[0]?.progress.status === 'created')
        || (progress.reason === 'device-unavailable' && blockedBeforeWriteByRevocation.has(index) && !hasRevokedMemberDevice(index))));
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
    canEditFailedEnable() {
      if (!input.enableFirst || snapshot.status !== 'finished' || stopReason || !isDataOwnerGenerationCurrent(owner)) return false;
      const [first, ...rest] = snapshot.members;
      if (first?.progress.status === 'not-created') {
        return rest.every(({ progress }) => progress.status === 'not-started');
      }
      return snapshot.members.length > 0 && snapshot.members.every(({ progress }) =>
        progress.status === 'not-started' && (progress.reason === 'capacity' || progress.reason === 'state-unavailable'));
    },
    canRetry(id: string) {
      return snapshot.status === 'finished' && stopReason === null && isDataOwnerGenerationCurrent(owner)
        && (!leadDeviceId || !revokedDevicesStore.has(leadDeviceId))
        && snapshot.members.some((member, index) => member.id === id && canRetryMember(member.progress, index));
    },
    retry(selectedIds?: readonly string[]) {
      if (active || snapshot.status !== 'finished' || !canSend()) return active ?? Promise.resolve(snapshot);
      const isRetryable = ({ id, progress }: OrcaQueuedMemberProgress, index: number) =>
        (!selectedIds || selectedIds.includes(id))
        && canRetryMember(progress, index);
      if (!snapshot.members.some(isRetryable)) return Promise.resolve(snapshot);
      return run(() => {
        const retryFirst = input.enableFirst && isRetryable(snapshot.members[0], 0);
        publish({
          members: snapshot.members.map((member, index) => {
            const waitingForFirst = retryFirst
              && member.progress.status === 'not-started' && member.progress.reason === 'first-member-failed';
            if (!isRetryable(member, index) && !waitingForFirst) return member;
            blockedBeforeWriteByRevocation.delete(index);
            return { ...member, progress: { status: 'pending' } };
          }),
        });
      });
    },
    stop,
    isStopped: () => stopReason !== null,
    reconcileUncertain,
    async confirmUncertainRemoteTeam() {
      if (!input.remoteFirstTeam || snapshot.status !== 'finished' || !canSend()
        || snapshot.members[0]?.progress.status !== 'uncertain') return false;
      const state = await readRoster(input.leadSessionId, true);
      return canSend() && !!state?.teamId;
    },
    async confirmTeamEnded(expectedDeviceId: string | null) {
      if (!isDataOwnerGenerationCurrent(owner) || !teamId) return false;
      const created = input.expectedTeamId !== undefined
        ? snapshot.members.find(({ progress }) => progress.status === 'created'
            && snapshot.leadSessionId === progress.leadSessionId)?.progress
        : snapshot.members[0]?.progress;
      if (created?.status === 'created' && snapshot.leadSessionId === created.leadSessionId) {
        return isOrcaCreationTeamEnded(created.leadSessionId, created.workerSessionId, teamId, expectedDeviceId);
      }
      if (input.expectedTeamId !== undefined && snapshot.leadSessionId !== null) {
        return isOrcaCreationTeamEndedByLead(snapshot.leadSessionId, teamId, expectedDeviceId);
      }
      return false;
    },
  };
}
