import { createHostMemorySampler, evaluateMemoryPressure, resolveIdleResidentReclaimPolicy } from '../remote-agent/host/idleReclaimPolicy.js';
import type { Maker, Session } from '@cindy/maker-core';
import type { DbClient } from '../localDb/client/DbClient.js';

export type IdleClaudeSession = Pick<Session, 'id' | 'agentKind' | 'remoteHostId' | 'agentDeviceId' | 'sdkSessionId'
  | 'getStatus' | 'getTurnGeneration' | 'isTurnRunning' | 'listBackgroundTasks'
  | 'countPendingWakeContinuations' | 'manageAsyncUserQuestions' | 'onEvent' | 'closeIfIdle' | 'close'>
  & Partial<Pick<Session, 'hasLiveBackgroundWork' | 'canResumeAfterClose'>>;
export const DEFAULT_CODEX_IDLE_RELEASE_MINUTES = 30;
export const DEFAULT_PLUGIN_ENGINE_IDLE_RELEASE_MINUTES = 30;
export const ASYNC_QUESTION_IDLE_RELEASE_MIN_MINUTES = 120;

export function resolveAsyncQuestionIdleReleaseMinutes(baseMinutes: number): number {
  return Math.max(baseMinutes * 4, ASYNC_QUESTION_IDLE_RELEASE_MIN_MINUTES);
}
export type IdleReleaseAgentKind = 'claude-code' | 'codex' | 'acp';
export interface ClaudeIdleReleaseDeps {
  agentKind?: IdleReleaseAgentKind;
  listSessions(): IdleClaudeSession[];
  getSession(id: string): IdleClaudeSession | undefined;
  readMinutes(): number;
  memoryPressure?(): boolean;
  isOrdinaryTask(id: string, sdkSessionId: string): Promise<boolean>;
  hasPendingInput(id: string): Promise<boolean>;
  isHostBusy(id: string): boolean;
  withLock<T>(id: string, fn: () => Promise<T>): Promise<T>;
  close(session: IdleClaudeSession, retryFailedClose: boolean): Promise<boolean>;
  now(): number;
  released(sessionId: string, idleMs: number): void;
  warn(message: string): void;
}

const ordinaryTaskSql = (dbAgentKind: 'cc' | 'codex' | 'acp') => {
  const status = "s.status IN ('active', 'archived')";
  const source = "((s.source = 'desktop' AND s.hidden_at IS NULL) OR s.source = 'plugin')";
  return `SELECT id FROM sessions s
WHERE s.id = ? AND ${status} AND ${source}
AND s.agent_device_id IS NULL
AND s.sdk_session_id = ? AND s.sdk_session_id != '<pending>'
AND s.agent_kind = '${dbAgentKind}' AND s.remote_host_id IS NULL AND s.orca_role IS NULL
AND NOT EXISTS (SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id)
AND NOT EXISTS (SELECT 1 FROM orca_workers w WHERE w.session_id = s.id)
AND NOT EXISTS (SELECT 1 FROM orca_teams t WHERE t.lead_session_id = s.id AND t.status = 'active')
AND NOT EXISTS (SELECT 1 FROM session_goals g WHERE g.session_id = s.id AND g.status != 'complete')`;
};
export const ORDINARY_CLAUDE_TASK_SQL = ordinaryTaskSql('cc');
export const ORDINARY_CODEX_TASK_SQL = ordinaryTaskSql('codex');
export const ORDINARY_PLUGIN_ENGINE_TASK_SQL = ordinaryTaskSql('acp');

const policy = resolveIdleResidentReclaimPolicy();
const memory = createHostMemorySampler(undefined, {
  now: Date.now, sampleIntervalMs: policy.memorySampleIntervalMs, maxAgeMs: policy.memorySampleMaxAgeMs,
});
let pressured = false;

function underMemoryPressure(): boolean {
  const sample = memory.sample(Date.now());
  if (!sample) return false;
  pressured = evaluateMemoryPressure(sample, pressured, policy).active;
  return pressured;
}

export function createOrdinaryIdleReleaseTaskCheck(
  getDbClient: () => Pick<DbClient, 'queryOne'>,
  ordinaryTaskSql: string,
): ClaudeIdleReleaseDeps['isOrdinaryTask'] {
  return async (id, sdkSessionId) => Boolean(
    await getDbClient().queryOne(ordinaryTaskSql, [id, sdkSessionId]),
  );
}

export function createIdleReleaseRuntimeClose(
  maker: Pick<Maker, 'closeSessionIfCurrent'>,
  withRehydrateCloseSuppressed: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>,
): ClaudeIdleReleaseDeps['close'] {
  return (session, retryFailedClose) => withRehydrateCloseSuppressed(session.id, async () =>
    await maker.closeSessionIfCurrent(session as Session, 'runtime-refresh',
      retryFailedClose && session.getStatus() === 'error' ? undefined : { onlyIfIdle: true }) === 'closed',
  );
}

export function createClaudeIdleReleaseWatcher(deps: ClaudeIdleReleaseDeps) {
  const agentKind = deps.agentKind ?? 'claude-code';
  const label = agentKind === 'codex' ? 'Codex' : agentKind === 'acp' ? 'Plugin engine' : 'Claude';
  const tracked = new Map<IdleClaudeSession, { since: number; generation: number; closeFailed: boolean; unsubscribe: () => void }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let epoch = 0;
  let scanning = false;
  let drainingToTarget = false;
  const forget = (session: IdleClaudeSession) => {
    tracked.get(session)?.unsubscribe();
    tracked.delete(session);
  };
  const resetTracking = () => {
    drainingToTarget = false;
    for (const session of tracked.keys()) forget(session);
  };
  const busy = (session: IdleClaudeSession, retryFailedClose = false) =>
    (session.getStatus() !== 'active' && !(retryFailedClose && session.getStatus() === 'error'))
    || !session.sdkSessionId || session.sdkSessionId === '<pending>' || session.isTurnRunning() || session.listBackgroundTasks().length > 0
    || session.countPendingWakeContinuations() > 0 || session.canResumeAfterClose?.() === false
    || deps.isHostBusy(session.id);
  const inspectAsyncQuestions = (session: IdleClaudeSession) => {
    if (session.getStatus() !== 'active') return { hasPending: false, hasAnswerInFlight: false };
    const questions = session.manageAsyncUserQuestions({ action: 'list' }).questions ?? [];
    return {
      hasPending: questions.length > 0,
      hasAnswerInFlight: questions.some((q) => q.status === 'answer_in_flight'),
    };
  };
  const scanNow = async () => {
    if (scanning) return;
    scanning = true;
    const scanEpoch = epoch;
    try {
      const minutes = deps.readMinutes();
      if (!Number.isFinite(minutes) || minutes <= 0) {
        resetTracking();
        return;
      }
      const sessions = deps.listSessions().filter(s => s.agentKind === agentKind && !s.remoteHostId && !s.agentDeviceId);
      const live = new Set(sessions);
      for (const session of tracked.keys()) if (!live.has(session)) forget(session);
      const automatic = agentKind !== 'claude-code';
      const pressure = automatic && sessions.length > 0 && (deps.memoryPressure ?? underMemoryPressure)();
      const idleLimit = drainingToTarget ? policy.targetIdleResident : policy.maxIdleResident;
      const idle = new Set<IdleClaudeSession>();
      if (automatic && sessions.length > idleLimit) {
        for (const session of sessions) {
          const state = tracked.get(session);
          if (state && deps.now() - state.since >= policy.lruMinIdleMs
            && state.generation === session.getTurnGeneration() && !busy(session, state.closeFailed)) {
            idle.add(session);
          }
        }
      }
      const excess = idle.size > idleLimit ? idle.size - policy.targetIdleResident : 0;
      let budget = pressure ? policy.memoryPressureEvictBatch : Math.min(policy.lruMaxEvictPerSweep, excess);
      if (budget) sessions.sort((a, b) => (tracked.get(a)?.since ?? Infinity) - (tracked.get(b)?.since ?? Infinity));
      const threshold = (base: number, pending: boolean) => {
        if (pending) return resolveAsyncQuestionIdleReleaseMinutes(base);
        if (!budget) return base;
        return Math.min(base, (pressure ? policy.memoryPressureMinIdleMs : policy.lruMinIdleMs) / 60_000);
      };
      for (const session of sessions) {
        if (scanEpoch !== epoch) return;
        let state = tracked.get(session);
        if (!state) {
          state = { since: deps.now(), generation: session.getTurnGeneration(), closeFailed: false, unsubscribe: () => {} };
          const observed = state;
          state.unsubscribe = session.onEvent(event => {
            if (event.type !== 'account_usage') observed.since = deps.now();
          });
          tracked.set(session, state);
        }
        try {
          await deps.withLock(session.id, async () => {
            if (scanEpoch !== epoch || deps.getSession(session.id) !== session) return;
            const asyncQ = inspectAsyncQuestions(session);
            if (busy(session, state.closeFailed) || asyncQ.hasAnswerInFlight || state.generation !== session.getTurnGeneration()) {
              state.since = deps.now();
              state.generation = session.getTurnGeneration();
              return;
            }
            const thresholdMinutes = threshold(minutes, asyncQ.hasPending);
            if (deps.now() - state.since < thresholdMinutes * 60_000) return;
            const sdkSessionId = session.sdkSessionId;
            if (!await deps.isOrdinaryTask(session.id, sdkSessionId) || await deps.hasPendingInput(session.id)) {
              state.since = deps.now();
              return;
            }
            if (await session.hasLiveBackgroundWork?.()) {
              state.since = deps.now();
              return;
            }
            if (!await deps.isOrdinaryTask(session.id, sdkSessionId)) {
              state.since = deps.now();
              return;
            }
            const currentMinutes = deps.readMinutes();
            const currentAsyncQ = inspectAsyncQuestions(session);
            const currentThresholdMinutes = threshold(currentMinutes, currentAsyncQ.hasPending);
            if (scanEpoch !== epoch || deps.getSession(session.id) !== session
              || busy(session, state.closeFailed) || currentAsyncQ.hasAnswerInFlight
              || session.getTurnGeneration() !== state.generation || session.sdkSessionId !== sdkSessionId
              || currentMinutes <= 0
              || !Number.isFinite(currentMinutes) || deps.now() - state.since < currentThresholdMinutes * 60_000) return;
            try {
              if (await deps.close(session, state.closeFailed)) {
                if (budget > 0) budget--;
                idle.delete(session);
                forget(session);
                deps.released(session.id, Math.max(0, deps.now() - state.since));
              }
            } catch (error) {
              state.closeFailed = true;
              throw error;
            }
          });
        } catch {
          state.since = deps.now();
          deps.warn(`${label} idle release skipped: runtime or task state unavailable`);
        }
      }
      if (scanEpoch === epoch) drainingToTarget = excess > 0 && idle.size > policy.targetIdleResident;
    } catch {
      deps.warn(`${label} idle release scan failed`);
    } finally { scanning = false; }
  };
  return {
    scanNow,
    start() {
      if (timer) clearInterval(timer);
      timer = setInterval(() => { void scanNow(); }, 60_000);
      timer.unref?.();
    },
    stop() {
      epoch += 1;
      if (timer) clearInterval(timer);
      timer = undefined;
      resetTracking();
    },
  };
}
