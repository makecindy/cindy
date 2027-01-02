import { parseTurnInboxPolicy, type TurnInboxPolicy } from '@cindy/maker-shared/live-task-priority';
import { getActiveOrcaWorkersForLead, indexActiveOrcaWorkersByLead } from '@cindy/maker-shared/orca-team';
import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import { createOrcaWorkerRunningReader, type OrcaWorkerRunStateReader } from './orcaLeadRunning';
import { projectOrcaQuestionRows, type OrcaQuestionSignals } from './orcaQuestionRows';
import type { RemoteSession } from './types';

export interface OfflineInboxSignals {
  running?: true;
  waiting?: true;
  unread?: true;
  asking?: true;
  following?: true;
  turnInboxPolicy?: TurnInboxPolicy;
}

export type OfflineInboxSignalIndex = ReadonlyMap<string, OfflineInboxSignals>;

type InboxSignalFlag = Exclude<keyof OfflineInboxSignals, 'turnInboxPolicy'>;

const INBOX_SIGNAL_FLAGS: readonly InboxSignalFlag[] = ['running', 'waiting', 'unread', 'asking', 'following'];

export function inboxAttentionSignals(
  activity: Pick<RemoteSessionLiveActivity, 'phase' | 'attention'> | null | undefined,
  pendingInteractionCount: number,
): { waiting: boolean; unread: boolean } {
  const attentionPhase = activity?.attention === true ? activity.phase : undefined;
  return {
    waiting: pendingInteractionCount > 0 || attentionPhase === 'error' || attentionPhase === 'needs-interaction',
    unread: attentionPhase === 'completed',
  };
}

export function readTaskInboxSignals(live: {
  activity: RemoteSessionLiveActivity | null;
  pendingInteractionCount: number;
  running: boolean;
}): OfflineInboxSignals | undefined {
  return presentSignals({
    running: live.running || live.activity?.phase === 'running',
    ...inboxAttentionSignals(live.activity, live.pendingInteractionCount),
  }, live.activity?.turnInboxPolicy);
}

export interface OfflineInboxSignalHoldOptions {
  interactionWaitingOnly?: boolean;
}

export function readTaskInboxSignalHold(live: {
  activity: RemoteSessionLiveActivity | null;
  pendingInteractionCount: number;
  running: boolean;
}): { signals: OfflineInboxSignals | undefined; interactionWaitingOnly: boolean } {
  const signals = readTaskInboxSignals(live);
  const attentionPhase = live.activity?.attention === true ? live.activity.phase : undefined;
  const nonInteractionWaiting = attentionPhase === 'error' || attentionPhase === 'needs-interaction';
  return {
    signals,
    interactionWaitingOnly: Boolean(signals?.waiting) && live.pendingInteractionCount > 0 && !nonInteractionWaiting,
  };
}

export function readWorkerInboxSignals(
  worker: RemoteSession,
  lead: RemoteSession | undefined,
  live: OrcaQuestionSignals & OrcaWorkerRunStateReader,
): OfflineInboxSignals | undefined {
  const workerOnly: OrcaQuestionSignals = {
    getPendingInteractions: (id, deviceId) => id === worker.id ? live.getPendingInteractions(id, deviceId) : [],
    getSessionLiveActivity: (id, deviceId) => id === worker.id ? live.getSessionLiveActivity(id, deviceId) : null,
    hasKnownPendingInteractions: (id, deviceId) => live.hasKnownPendingInteractions?.(id, deviceId) === true,
  };
  return presentSignals({
    running: createOrcaWorkerRunningReader(live, () => false)({
      sessionId: worker.id, deviceId: worker.deviceLinkDeviceId ?? null,
    }),
    asking: !!lead && projectOrcaQuestionRows([lead, worker], workerOnly, undefined, true).pendingCounts.has(lead.id),
  });
}

export function readWorkerInboxSignalHold(
  worker: RemoteSession,
  lead: RemoteSession | undefined,
  live: OrcaQuestionSignals & OrcaWorkerRunStateReader,
  options?: { readonly mirroredQuestionFlag?: boolean },
): { signals: OfflineInboxSignals | undefined; interactionWaitingOnly: boolean } {
  const signals = readWorkerInboxSignals(worker, lead, live);
  if (!signals?.asking || !lead) return { signals, interactionWaitingOnly: false };
  const deviceId = worker.deviceLinkDeviceId ?? undefined;
  const hasPendingQuestion = live.getPendingInteractions(worker.id, deviceId)
    .some(item => item.request.kind === 'ask_user_question');
  const activity = live.getSessionLiveActivity(worker.id, deviceId);
  const nonInteractionActivity = activity?.phase === 'needs-interaction'
    && (!activity.interactionKind
      || activity.interactionKind === 'ask_user_question'
      || (!worker.orcaRemoteLead && worker.orcaRole === 'worker'
        && (activity.interactionKind === 'permission'
          || activity.interactionKind === 'plan_review'
          || activity.interactionKind === 'input_handoff')));
  return {
    signals,
    interactionWaitingOnly: (hasPendingQuestion || Boolean(options?.mirroredQuestionFlag)) && !nonInteractionActivity,
  };
}

export function parseOfflineInboxSignals(raw: unknown): OfflineInboxSignals | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  return presentSignals(
    Object.fromEntries(INBOX_SIGNAL_FLAGS.map(flag => [flag, value[flag] === true])),
    parseTurnInboxPolicy(value.turnInboxPolicy),
  );
}

export function mergeOfflineInboxSignals(
  held: OfflineInboxSignals | undefined,
  seen: OfflineInboxSignals | undefined,
): OfflineInboxSignals | undefined {
  if (!held || !seen) return held ?? seen;
  const merged = { ...held, ...seen };
  return merged.turnInboxPolicy === held.turnInboxPolicy && INBOX_SIGNAL_FLAGS.every(flag => merged[flag] === held[flag])
    ? held
    : merged;
}

export function projectOrcaLeadInboxSignals(
  sessions: readonly RemoteSession[],
  signals: OfflineInboxSignalIndex,
): OfflineInboxSignalIndex {
  if (signals.size === 0) return signals;
  const projected = new Map(signals);
  let workersByLead: ReturnType<typeof indexActiveOrcaWorkersByLead> | null = null;
  for (const session of sessions) {
    if (session.status !== 'active' || session.orcaRole !== 'lead') continue;
    workersByLead ??= indexActiveOrcaWorkersByLead(sessions);
    const workers = getActiveOrcaWorkersForLead(workersByLead, session).map(worker => signals.get(worker.sessionId));
    const lead = mergeOfflineInboxSignals(signals.get(session.id), presentSignals({
      running: workers.some(worker => worker?.running),
      waiting: workers.some(worker => worker?.asking),
    }));
    if (lead) projected.set(session.id, lead);
  }
  return projected;
}

export function withoutCachedOrcaWorkers(sessions: readonly RemoteSession[]): RemoteSession[] {
  return sessions.filter(session => isTaskListSession(session) || (session.orcaRole === 'worker' && session.orcaRemoteLead == null));
}

export function projectUncachedOrcaWorkerInboxSignals(
  sessions: readonly RemoteSession[],
  signals: OfflineInboxSignalIndex,
): OfflineInboxSignalIndex {
  return projectOrcaLeadInboxSignals(withoutCachedOrcaWorkers(sessions), signals);
}

export function createOfflineInboxSignalHold() {
  const held = new Map<string, {
    deviceId: string;
    signals: OfflineInboxSignals;
    interactionWaitingOnly: boolean;
  }>();
  let index: OfflineInboxSignalIndex | null = null;
  const release = (sessionId: string): boolean => {
    if (!held.delete(sessionId)) return false;
    index = null;
    return true;
  };
  return {
    hold(
      sessionId: string,
      deviceId: string,
      seen: OfflineInboxSignals | undefined,
      options?: OfflineInboxSignalHoldOptions,
    ): boolean {
      const current = held.get(sessionId);
      const signals = mergeOfflineInboxSignals(current?.signals, seen);
      if (!signals) return false;
      const seenHasWaiting = Boolean(seen?.waiting || seen?.asking);
      const currentHasWaiting = Boolean(current?.signals.waiting || current?.signals.asking);
      const seenInteractionOnly = options?.interactionWaitingOnly === true;
      const interactionWaitingOnly = !seenHasWaiting
        ? (current?.interactionWaitingOnly ?? false)
        : currentHasWaiting
          ? (current?.interactionWaitingOnly ?? false) && seenInteractionOnly
          : seenInteractionOnly;
      const visibleChanged = !current || signals !== current.signals || deviceId !== current.deviceId;
      if (!visibleChanged && interactionWaitingOnly === current.interactionWaitingOnly) return false;
      held.set(sessionId, { deviceId, signals, interactionWaitingOnly });
      if (visibleChanged) index = null;
      return visibleChanged;
    },
    release,
    releaseInteractionWaiting(
      sessionId: string,
      remaining?: { readonly hasAny: boolean; readonly hasQuestion: boolean },
    ): boolean {
      const current = held.get(sessionId);
      if (!current || !current.interactionWaitingOnly) {
        return false;
      }
      const clearWaiting = Boolean(current.signals.waiting) && !(remaining?.hasAny ?? false);
      const clearAsking = Boolean(current.signals.asking) && !(remaining?.hasQuestion ?? false);
      if (!clearWaiting && !clearAsking) {
        return false;
      }
      const next: Partial<Record<InboxSignalFlag, boolean>> = {};
      for (const flag of INBOX_SIGNAL_FLAGS) {
        if (!current.signals[flag]) continue;
        if (flag === 'waiting' && clearWaiting) continue;
        if (flag === 'asking' && clearAsking) continue;
        next[flag] = true;
      }
      const stillWaiting = Boolean(next.waiting || next.asking);
      const signals = presentSignals(next, current.signals.turnInboxPolicy);
      if (signals) {
        held.set(sessionId, {
          deviceId: current.deviceId,
          signals,
          interactionWaitingOnly: stillWaiting ? current.interactionWaitingOnly : false,
        });
      } else {
        held.delete(sessionId);
      }
      index = null;
      return true;
    },
    releaseWhere(matches: (sessionId: string, deviceId: string) => boolean): boolean {
      let released = false;
      for (const [sessionId, { deviceId }] of held) {
        if (matches(sessionId, deviceId)) released = release(sessionId) || released;
      }
      return released;
    },
    index(): OfflineInboxSignalIndex {
      index ??= new Map(Array.from(held, ([sessionId, { signals }]) => [sessionId, signals] as const));
      return index;
    },
  };
}

function presentSignals(
  flags: Partial<Record<InboxSignalFlag, boolean>>,
  turnInboxPolicy?: TurnInboxPolicy | null,
): OfflineInboxSignals | undefined {
  const signals: OfflineInboxSignals = {};
  for (const flag of INBOX_SIGNAL_FLAGS) if (flags[flag]) signals[flag] = true;
  if (turnInboxPolicy) signals.turnInboxPolicy = turnInboxPolicy;
  return Object.keys(signals).length > 0 ? signals : undefined;
}
