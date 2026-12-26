import type { SessionActivityPayload } from '@cindy/device-link';
import { isKnownOrcaWorkerSession } from '../maker-ipc/orcaManualInterrupt.js';
import type { AgentIslandSessionActivity } from '../../shared/agentIsland.js';

const DEFAULT_MIN_INTERVAL_MS = 1_500;
const MAX_REPLAY_TERMINAL_PAYLOADS = 200;
const MAX_RECENT_WORKER_ACTIVITY_SESSIONS = 4_096;

type Timer = ReturnType<typeof setTimeout>;

const recentWorkerActivitySessionIds = new Set<string>();
const workerPayloads = new WeakSet<object>();
export function isOrcaWorkerActivityPayload(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  if (workerPayloads.has(payload)) return true;
  const sessionId = (payload as { sessionId?: unknown }).sessionId;
  return typeof sessionId === 'string'
    && (isKnownOrcaWorkerSession(sessionId) || recentWorkerActivitySessionIds.has(sessionId));
}

function markWorkerPayload(payload: SessionActivityPayload): SessionActivityPayload {
  workerPayloads.add(payload);
  const id = payload.sessionId;
  recentWorkerActivitySessionIds.delete(id);
  recentWorkerActivitySessionIds.add(id);
  if (recentWorkerActivitySessionIds.size > MAX_RECENT_WORKER_ACTIVITY_SESSIONS) {
    recentWorkerActivitySessionIds.delete(recentWorkerActivitySessionIds.values().next().value!);
  }
  return payload;
}

interface SessionActivityRelayOptions {
  minIntervalMs?: number;
  isOrcaWorker?: (sessionId: string) => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}

interface SessionActivityRelayEntry {
  lastSentAt: number;
  lastSignature: string;
  worker: boolean;
  pending: SessionActivityPayload | null;
  timer: Timer | null;
}

export class SessionActivityRelay {
  private readonly minIntervalMs: number;
  private readonly isOrcaWorker: (sessionId: string) => boolean;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly entries = new Map<string, SessionActivityRelayEntry>();
  private readonly terminalReplayPayloads = new Map<string, SessionActivityPayload>();
  private readonly workerTerminalReplayPayloads = new Map<string, SessionActivityPayload>();

  constructor(
    private readonly emit: (payload: SessionActivityPayload) => void,
    options: SessionActivityRelayOptions = {},
  ) {
    this.isOrcaWorker = options.isOrcaWorker ?? (() => false);
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS);
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  publish(list: readonly AgentIslandSessionActivity[]): void {
    const activeSessionIds = new Set<string>();
    for (const activity of list) {
      if (!activity.sessionId) continue;
      activeSessionIds.add(activity.sessionId);
      this.publishOne(this.toPayload(activity));
    }

    for (const sessionId of [...this.entries.keys()]) {
      if (activeSessionIds.has(sessionId)) continue;
      this.clear(sessionId);
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      if (entry.timer) this.clearTimer(entry.timer);
    }
    this.entries.clear();
    this.terminalReplayPayloads.clear();
    this.workerTerminalReplayPayloads.clear();
  }

  reset(): void {
    for (const sessionId of [...this.entries.keys()]) {
      this.clear(sessionId);
    }
  }

  ensureSessionTerminalClear(sessionId: string, options: { sessionRemoved?: boolean } = {}): void {
    if (this.entries.has(sessionId)) {
      if (options.sessionRemoved) this.clear(sessionId);
      return;
    }
    const payload = this.terminalPayload(sessionId);
    if (!options.sessionRemoved && isOrcaWorkerActivityPayload(payload)) return;
    this.rememberTerminalReplayPayload(payload);
    this.emit(payload);
  }

  replay(
    list: readonly AgentIslandSessionActivity[],
    emit: (payload: SessionActivityPayload) => void = this.emit,
    sessionId?: string,
  ): void {
    if (sessionId !== undefined) {
      const activity = list.find((item) => item.sessionId === sessionId);
      const payload = activity ? this.toPayload(activity) : null;
      emit(payload && isPublishableActivity(payload) ? payload : this.terminalPayload(sessionId));
      return;
    }
    const seenSessionIds = new Set<string>();
    for (const activity of list) {
      if (!activity.sessionId) continue;
      seenSessionIds.add(activity.sessionId);
      const payload = this.toPayload(activity);
      emit(isPublishableActivity(payload) ? payload : this.terminalPayload(activity.sessionId));
    }
    for (const replayPayloads of [this.terminalReplayPayloads, this.workerTerminalReplayPayloads]) {
      for (const [sessionId, payload] of replayPayloads) {
        if (!seenSessionIds.has(sessionId)) {
          emit(replayPayloads === this.workerTerminalReplayPayloads ? markWorkerPayload(payload) : payload);
        }
      }
    }
  }

  private toPayload(activity: AgentIslandSessionActivity): SessionActivityPayload {
    if (!this.isOrcaWorker(activity.sessionId)) {
      recentWorkerActivitySessionIds.delete(activity.sessionId);
      return toSessionActivityPayload(activity);
    }
    if (activity.phase !== 'running' && activity.phase !== 'needs-interaction') {
      return markWorkerPayload(toTerminalActivityPayload(activity.sessionId));
    }
    return markWorkerPayload({
      sessionId: activity.sessionId,
      phase: activity.phase,
      ...(activity.phase === 'needs-interaction' && activity.interactionKind
        ? { interactionKind: activity.interactionKind } : {}),
      compactDetail: '',
      attention: false,
    });
  }

  private terminalPayload(sessionId: string, wasWorker = false): SessionActivityPayload {
    const payload = toTerminalActivityPayload(sessionId);
    return wasWorker || this.isOrcaWorker(sessionId)
      || this.workerTerminalReplayPayloads.has(sessionId)
      ? markWorkerPayload(payload) : payload;
  }

  private publishOne(payload: SessionActivityPayload): void {
    const entry = this.entries.get(payload.sessionId);
    if (!isPublishableActivity(payload)) {
      if (entry) this.clear(payload.sessionId);
      return;
    }

    const signature = activitySignature(payload);
    if (entry?.lastSignature === signature) {
      this.clearPending(entry);
      return;
    }
    if (entry?.pending && activitySignature(entry.pending) === signature) {
      return;
    }

    const now = this.now();
    const isUnreadTerminal = payload.phase === 'completed' || payload.phase === 'error';
    if (!entry || isOrcaWorkerActivityPayload(payload) || isUnreadTerminal || now - entry.lastSentAt >= this.minIntervalMs) {
      this.emitNow(payload, signature, now, entry);
      return;
    }

    entry.pending = payload;
    if (entry.timer) return;
    entry.timer = this.setTimer(
      () => this.flush(payload.sessionId),
      Math.max(0, entry.lastSentAt + this.minIntervalMs - now),
    );
  }

  private flush(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.timer = null;
    const pending = entry.pending;
    entry.pending = null;
    if (!pending) return;
    this.emitNow(pending, activitySignature(pending), this.now(), entry);
  }

  private clear(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    if (entry.timer) this.clearTimer(entry.timer);
    this.entries.delete(sessionId);
    const payload = this.terminalPayload(sessionId, entry.worker);
    this.rememberTerminalReplayPayload(payload);
    this.emit(payload);
  }

  private emitNow(
    payload: SessionActivityPayload,
    signature: string,
    now: number,
    entry: SessionActivityRelayEntry | undefined,
  ): void {
    if (entry?.timer) {
      this.clearTimer(entry.timer);
      entry.timer = null;
    }
    this.terminalReplayPayloads.delete(payload.sessionId);
    this.workerTerminalReplayPayloads.delete(payload.sessionId);
    this.emit(payload);
    this.entries.set(payload.sessionId, {
      lastSentAt: now,
      lastSignature: signature,
      worker: isOrcaWorkerActivityPayload(payload),
      pending: null,
      timer: null,
    });
  }

  private clearPending(entry: SessionActivityRelayEntry): void {
    entry.pending = null;
    if (!entry.timer) return;
    this.clearTimer(entry.timer);
    entry.timer = null;
  }

  private rememberTerminalReplayPayload(payload: SessionActivityPayload): void {
    this.terminalReplayPayloads.delete(payload.sessionId);
    this.workerTerminalReplayPayloads.delete(payload.sessionId);
    const replayPayloads = isOrcaWorkerActivityPayload(payload)
      ? this.workerTerminalReplayPayloads : this.terminalReplayPayloads;
    replayPayloads.set(payload.sessionId, payload);
    while (replayPayloads.size > MAX_REPLAY_TERMINAL_PAYLOADS) {
      const oldestSessionId = replayPayloads.keys().next().value as string | undefined;
      if (!oldestSessionId) break;
      replayPayloads.delete(oldestSessionId);
    }
  }
}

function toSessionActivityPayload(activity: AgentIslandSessionActivity): SessionActivityPayload {
  const lastActivityAtMs =
    activity.phase === 'error' && activity.attention && activity.errorOccurredAtMs !== undefined
      ? activity.errorOccurredAtMs
      : activity.phase === 'running' &&
          typeof activity.lastActivityAtMs === 'number' &&
          Number.isFinite(activity.lastActivityAtMs) &&
          activity.lastActivityAtMs > 0
        ? activity.lastActivityAtMs
        : undefined;
  return {
    ...(activity.completionToken ? { completionToken: activity.completionToken } : {}),
    ...(activity.completionNotification ? { completionNotification: activity.completionNotification } : {}),
    ...(activity.turnInboxPolicy ? { turnInboxPolicy: activity.turnInboxPolicy } : {}),
    ...(activity.phase === 'running' && activity.autoRunStartedAtMs !== undefined
      ? { autoRunStartedAtMs: activity.autoRunStartedAtMs } : {}),
    sessionId: activity.sessionId,
    phase: activity.phase,
    workingPhase: activity.workingPhase,
    compactDetail: activity.compactDetail,
    ...(activity.summaryFormat ? { summaryFormat: activity.summaryFormat } : {}),
    interactionKind: activity.interactionKind,
    attention: activity.attention,
    ...(lastActivityAtMs !== undefined ? { lastActivityAtMs } : {}),
  };
}

function isPublishableActivity(payload: SessionActivityPayload): boolean {
  return payload.phase === 'running'
    || payload.phase === 'needs-interaction'
    || (payload.phase === 'completed' && payload.turnInboxPolicy !== undefined)
    || payload.attention === true;
}

function toTerminalActivityPayload(sessionId: string): SessionActivityPayload {
  return {
    sessionId,
    phase: 'completed',
    compactDetail: '',
    attention: false,
  };
}

function activitySignature(payload: SessionActivityPayload): string {
  return [
    isOrcaWorkerActivityPayload(payload) ? 'worker' : '',
    payload.completionToken ?? '',
    payload.phase,
    payload.completionNotification ?? '',
    payload.turnInboxPolicy ?? '',
    payload.autoRunStartedAtMs ?? '',
    payload.compactDetail,
    payload.summaryFormat ?? '',
    payload.workingPhase,
    payload.interactionKind ?? '',
    payload.attention === true ? '1' : '0',
    payload.lastActivityAtMs ?? '',
  ].join('\u0000');
}
