const silencedRunSessionIds = new Map<string, string>();
const silencedSessionRunIds = new Map<string, string>();
const silencedRunHadAttention = new Map<string, boolean>();
const schedulerOwnedRunSessionIds = new Map<string, string>();
const schedulerOwnedSessionRunIds = new Map<string, string>();
const schedulerOwnedClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
const runAttentionBaselines = new Map<
  string,
  { sessionId: string; hadSessionAttention: boolean }
>();
const clearTimers = new Map<string, ReturnType<typeof setTimeout>>();
const silentTurnArchivePendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const SILENT_TURN_ARCHIVE_PENDING_MAX_MS = 5_000;
let inflightSilencedSessionIds: ReadonlySet<string> = new Set();
const inflightSilencedListeners = new Set<() => void>();

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function syncInflightSilencedSnapshot(): void {
  const next = new Set<string>();
  for (const [sessionId, runId] of silencedSessionRunIds) {
    if (!clearTimers.has(runId)) next.add(sessionId);
  }
  for (const sessionId of silentTurnArchivePendingTimers.keys()) {
    next.add(sessionId);
  }
  if (setsEqual(inflightSilencedSessionIds, next)) return;
  inflightSilencedSessionIds = next;
  for (const listener of inflightSilencedListeners) listener();
}

export function markSilentTurnArchivePending(
  sessionId: string,
  timeoutMs = SILENT_TURN_ARCHIVE_PENDING_MAX_MS,
): void {
  if (!sessionId) return;
  const existing = silentTurnArchivePendingTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    silentTurnArchivePendingTimers.delete(sessionId);
    syncInflightSilencedSnapshot();
  }, Math.max(0, timeoutMs));
  silentTurnArchivePendingTimers.set(sessionId, timer);
  syncInflightSilencedSnapshot();
}

export function clearSilentTurnArchivePending(sessionId: string): void {
  const existing = silentTurnArchivePendingTimers.get(sessionId);
  if (!existing) return;
  clearTimeout(existing);
  silentTurnArchivePendingTimers.delete(sessionId);
  syncInflightSilencedSnapshot();
}

export function getInflightSilencedSessionIdsSnapshot(): ReadonlySet<string> {
  return inflightSilencedSessionIds;
}

export function subscribeInflightSilencedSessionIds(listener: () => void): () => void {
  inflightSilencedListeners.add(listener);
  return () => {
    inflightSilencedListeners.delete(listener);
  };
}

export function rememberScheduleRunSessionAttentionBaseline(
  runId: string,
  sessionId: string,
  hadSessionAttention: boolean,
): void {
  if (!runId || !sessionId) return;
  runAttentionBaselines.set(runId, { sessionId, hadSessionAttention });
}

export function getScheduleRunSessionAttentionBaseline(
  runId: string,
): { sessionId: string; hadSessionAttention: boolean } | undefined {
  return runAttentionBaselines.get(runId);
}

function setSilencedRunMarker(
  runId: string,
  sessionId: string,
  hadSessionAttention: boolean,
  notify: boolean,
): void {
  if (!runId || !sessionId) return;
  const previousRunId = silencedSessionRunIds.get(sessionId);
  if (previousRunId) {
    silencedRunSessionIds.delete(previousRunId);
    silencedRunHadAttention.delete(previousRunId);
    runAttentionBaselines.delete(previousRunId);
  }
  clearPendingTimer(previousRunId);
  clearPendingTimer(runId);
  silencedRunSessionIds.set(runId, sessionId);
  silencedSessionRunIds.set(sessionId, runId);
  silencedRunHadAttention.set(runId, hadSessionAttention);
  if (notify) syncInflightSilencedSnapshot();
}

export function markNextSessionDoneSilenced(
  runId: string,
  sessionId: string,
  hadSessionAttention = false,
): void {
  setSilencedRunMarker(runId, sessionId, hadSessionAttention, true);
}

export function isSessionDoneSilenced(sessionId: string): boolean {
  return silencedSessionRunIds.has(sessionId);
}

export function markNextSessionTerminalNotificationOwnedByScheduler(
  runId: string,
  sessionId: string,
): void {
  if (!runId || !sessionId) return;
  const previousRunId = schedulerOwnedSessionRunIds.get(sessionId);
  if (previousRunId) schedulerOwnedRunSessionIds.delete(previousRunId);
  clearSchedulerOwnedTimer(previousRunId);
  clearSchedulerOwnedTimer(runId);
  schedulerOwnedRunSessionIds.set(runId, sessionId);
  schedulerOwnedSessionRunIds.set(sessionId, runId);
}

export function isSessionTerminalNotificationOwnedByScheduler(
  sessionId: string,
): boolean {
  return schedulerOwnedSessionRunIds.has(sessionId);
}

export type RunLivenessStatus = 'running' | 'terminal';

export const MARKER_TERMINAL_LINGER_MS = 2000;

export function hasAnyRunMarker(): boolean {
  return silencedRunSessionIds.size > 0 || schedulerOwnedRunSessionIds.size > 0;
}

export interface ReconcileRunMarkersResult {
  needsRecheck: boolean;
}

export function reconcileRunMarkers(
  dbRunStatus: ReadonlyMap<string, RunLivenessStatus>,
  inflightRunIds: ReadonlySet<string>,
): ReconcileRunMarkersResult {
  let needsRecheck = false;
  const resolve = (runId: string): 'running' | 'terminal' | 'inconsistent' => {
    if (inflightRunIds.has(runId)) return 'running';
    if (dbRunStatus.get(runId) === 'running') return 'inconsistent';
    return 'terminal';
  };
  for (const runId of [...silencedRunSessionIds.keys()]) {
    if (clearTimers.has(runId)) continue;
    const state = resolve(runId);
    if (state === 'inconsistent') needsRecheck = true;
    if (state !== 'terminal') continue;
    scheduleClearSilencedRun(runId, MARKER_TERMINAL_LINGER_MS);
  }
  for (const runId of [...schedulerOwnedRunSessionIds.keys()]) {
    if (schedulerOwnedClearTimers.has(runId)) continue;
    const state = resolve(runId);
    if (state === 'inconsistent') needsRecheck = true;
    if (state !== 'terminal') continue;
    scheduleClearSchedulerOwnedRun(runId, MARKER_TERMINAL_LINGER_MS);
  }
  return { needsRecheck };
}

export interface InflightRunPolicySnapshot {
  runId: string;
  sessionId?: string;
  silenced: boolean;
}

export function restoreInflightRunMarkers(
  policies: ReadonlyArray<InflightRunPolicySnapshot>,
  hadAttention: (sessionId: string) => boolean,
): void {
  for (const policy of policies) {
    if (!policy.runId || !policy.sessionId) continue;
    markNextSessionTerminalNotificationOwnedByScheduler(policy.runId, policy.sessionId);
    if (policy.silenced) {
      markNextSessionDoneSilenced(policy.runId, policy.sessionId, hadAttention(policy.sessionId));
    } else if (silencedRunSessionIds.has(policy.runId)) {
      clearSilencedRun(policy.runId);
    }
  }
}

export interface RecentlyReadSilentRunSnapshot {
  runId: string;
  sessionId?: string;
  status: string;
  readAt?: number;
}

export function restoreRecentlyReadSilentMarkers(
  runs: ReadonlyArray<RecentlyReadSilentRunSnapshot>,
  now: number,
  hadAttention: (sessionId: string) => boolean,
  inflightRunIds: ReadonlySet<string> = new Set(),
): void {
  for (const run of runs) {
    if (inflightRunIds.has(run.runId)) continue;
    if (run.status !== 'success' || !run.sessionId || run.readAt == null) continue;
    if (now - run.readAt >= MARKER_TERMINAL_LINGER_MS) continue;
    if (!silencedRunSessionIds.has(run.runId)) {
      setSilencedRunMarker(run.runId, run.sessionId, hadAttention(run.sessionId), false);
    }
    if (!schedulerOwnedRunSessionIds.has(run.runId)) {
      markNextSessionTerminalNotificationOwnedByScheduler(run.runId, run.sessionId);
    }
    scheduleClearSilencedRun(run.runId, MARKER_TERMINAL_LINGER_MS);
    scheduleClearSchedulerOwnedRun(run.runId, MARKER_TERMINAL_LINGER_MS);
  }
}

export function scheduleClearSchedulerOwnedRun(runId: string, delayMs: number): void {
  if (!schedulerOwnedRunSessionIds.has(runId)) return;
  if (schedulerOwnedClearTimers.has(runId)) return;
  const timer = setTimeout(() => {
    schedulerOwnedClearTimers.delete(runId);
    clearSchedulerOwnedRun(runId);
  }, delayMs);
  schedulerOwnedClearTimers.set(runId, timer);
}

export function clearSchedulerOwnedRun(runId: string): string | undefined {
  clearSchedulerOwnedTimer(runId);
  const sessionId = schedulerOwnedRunSessionIds.get(runId);
  if (!sessionId) return undefined;
  schedulerOwnedRunSessionIds.delete(runId);
  if (schedulerOwnedSessionRunIds.get(sessionId) === runId) {
    schedulerOwnedSessionRunIds.delete(sessionId);
  }
  return sessionId;
}

export function clearCompletedSchedulerOwnedRunForNewActivity(sessionId: string): void {
  const runId = schedulerOwnedSessionRunIds.get(sessionId);
  if (!runId || !schedulerOwnedClearTimers.has(runId)) return;
  clearSchedulerOwnedRun(runId);
}

export function scheduleClearSilencedRun(runId: string, delayMs: number): void {
  if (!silencedRunSessionIds.has(runId)) return;
  if (clearTimers.has(runId)) return;
  const timer = setTimeout(() => {
    clearTimers.delete(runId);
    clearSilencedRun(runId);
  }, delayMs);
  clearTimers.set(runId, timer);
  syncInflightSilencedSnapshot();
}

export function clearCompletedSilencedRunForNewActivity(sessionId: string): void {
  clearSilentTurnArchivePending(sessionId);
  const runId = silencedSessionRunIds.get(sessionId);
  if (!runId || !clearTimers.has(runId)) return;
  clearSilencedRun(runId);
}

export function clearSilencedRun(runId: string): string | undefined {
  clearPendingTimer(runId);
  const sessionId = silencedRunSessionIds.get(runId);
  if (!sessionId) {
    runAttentionBaselines.delete(runId);
    return undefined;
  }
  silencedRunSessionIds.delete(runId);
  silencedRunHadAttention.delete(runId);
  runAttentionBaselines.delete(runId);
  if (silencedSessionRunIds.get(sessionId) === runId) {
    silencedSessionRunIds.delete(sessionId);
  }
  syncInflightSilencedSnapshot();
  return sessionId;
}

export function getSilencedRunSessionId(runId: string): string | undefined {
  return silencedRunSessionIds.get(runId);
}

export function getSilencedRunSessionIdForAttentionFallback(runId: string): string | undefined {
  if (silencedRunHadAttention.get(runId) !== false) return undefined;
  return silencedRunSessionIds.get(runId);
}

export function resetSilencedSessionDoneStoreForTests(): void {
  for (const timer of clearTimers.values()) clearTimeout(timer);
  clearTimers.clear();
  silencedRunSessionIds.clear();
  silencedSessionRunIds.clear();
  silencedRunHadAttention.clear();
  runAttentionBaselines.clear();
  for (const timer of schedulerOwnedClearTimers.values()) clearTimeout(timer);
  schedulerOwnedClearTimers.clear();
  schedulerOwnedRunSessionIds.clear();
  schedulerOwnedSessionRunIds.clear();
  for (const timer of silentTurnArchivePendingTimers.values()) clearTimeout(timer);
  silentTurnArchivePendingTimers.clear();
  syncInflightSilencedSnapshot();
}

function clearPendingTimer(runId: string | undefined): void {
  if (!runId) return;
  const timer = clearTimers.get(runId);
  if (!timer) return;
  clearTimeout(timer);
  clearTimers.delete(runId);
}

function clearSchedulerOwnedTimer(runId: string | undefined): void {
  if (!runId) return;
  const timer = schedulerOwnedClearTimers.get(runId);
  if (!timer) return;
  clearTimeout(timer);
  schedulerOwnedClearTimers.delete(runId);
}
