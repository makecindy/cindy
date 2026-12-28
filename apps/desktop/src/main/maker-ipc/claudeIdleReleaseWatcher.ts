import {
  createHostMemorySampler,
  createV8HeapPressureRecheck,
  evaluateMemoryPressure,
  evaluateV8HeapPressure,
  isV8HeapPressureUnconfirmed,
  pressureLogFields,
  readProcessV8HeapSnapshot,
  readValidProcessV8Pressure,
  resolveIdleResidentReclaimPolicy,
  V8_HEAP_PRESSURE_RECHECK_MS,
  type HostMemoryReader,
  type V8PressureSnapshot,
} from '../remote-agent/host/idleReclaimPolicy.js';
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
type ReportPressure = (sample: V8PressureSnapshot, systemSources?: readonly string[]) => void;
type PressureDetails = ReturnType<typeof pressureLogFields> & { trigger: 'memory-pressure' };
export interface ClaudeIdleReleaseDeps {
  agentKind?: IdleReleaseAgentKind;
  listSessions(): IdleClaudeSession[];
  getSession(id: string): IdleClaudeSession | undefined;
  readMinutes(): number;
  memoryPressure?(report?: ReportPressure, reportUnconfirmed?: () => void): boolean | Promise<() => boolean>;
  isOrdinaryTask(id: string, sdkSessionId: string): Promise<boolean>;
  isBotBound?(id: string, sdkSessionId: string): Promise<boolean>;
  hasPendingInput(id: string): Promise<boolean>;
  hasInFlightBotInput?(id: string): boolean;
  isHostBusy(id: string): boolean;
  withLock<T>(id: string, fn: () => Promise<T>): Promise<T>;
  close(session: IdleClaudeSession, retryFailedClose: boolean): Promise<boolean>;
  now(): number;
  released(sessionId: string, idleMs: number, pressure?: PressureDetails): void;
  warn(message: string): void;
}

const ordinaryTaskSql = (dbAgentKind: 'cc' | 'codex' | 'acp') => {
  const status = "s.status IN ('active', 'archived')";
  const source = "((s.source = 'desktop' AND s.hidden_at IS NULL) OR s.source IN ('plugin', 'bot', 'scheduler') OR EXISTS (SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id))";
  return `SELECT id FROM sessions s
WHERE s.id = ? AND ${status} AND ${source}
AND s.agent_device_id IS NULL
AND s.sdk_session_id = ? AND s.sdk_session_id != '<pending>'
AND s.agent_kind = '${dbAgentKind}' AND s.remote_host_id IS NULL AND s.orca_role IS NULL
AND NOT EXISTS (SELECT 1 FROM orca_workers w WHERE w.session_id = s.id)
AND NOT EXISTS (SELECT 1 FROM orca_teams t WHERE t.lead_session_id = s.id AND t.status = 'active')
AND NOT EXISTS (SELECT 1 FROM session_goals g WHERE g.session_id = s.id AND g.status != 'complete')`;
};
export const ORDINARY_CLAUDE_TASK_SQL = ordinaryTaskSql('cc');
export const ORDINARY_CODEX_TASK_SQL = ordinaryTaskSql('codex');
export const ORDINARY_PLUGIN_ENGINE_TASK_SQL = ordinaryTaskSql('acp');
export const BOT_BOUND_IDLE_RELEASE_SQL = `SELECT id FROM sessions s
WHERE s.id = ? AND s.sdk_session_id = ? AND s.sdk_session_id != '<pending>'
AND s.status IN ('active', 'archived')
AND (s.source IN ('bot', 'scheduler') OR EXISTS (SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id))`;

const policy = resolveIdleResidentReclaimPolicy();
const MEMORY_READ_TIMEOUT_MS = 2_000;

export function createIdleReleaseMemoryPressure(
  reader?: HostMemoryReader,
  now = () => Date.now(),
  options?: { v8HeapOnly?: boolean },
) {
  const v8HeapOnly = options?.v8HeapOnly === true;
  if (v8HeapOnly && !reader) {
    let pressured = false;
    return (report?: ReportPressure, reportUnconfirmed?: () => void) => {
      const sample = readProcessV8HeapSnapshot();
      pressured = sample ? evaluateV8HeapPressure(sample, pressured, policy) : false;
      if (pressured && sample) report?.(sample);
      else if (sample && isV8HeapPressureUnconfirmed(sample, policy)) reportUnconfirmed?.();
      return pressured;
    };
  }
  const memory = createHostMemorySampler(reader, {
    now, sampleIntervalMs: Math.min(policy.memorySampleIntervalMs, V8_HEAP_PRESSURE_RECHECK_MS / 2), maxAgeMs: policy.memorySampleMaxAgeMs,
  });
  let pressured = false;
  let processPressured = false;
  const usesProcessFallback = () => !reader && !v8HeapOnly && process.platform === 'darwin';
  const processPressureActive = (report?: ReportPressure, reportUnconfirmed?: () => void) => {
    const sample = readValidProcessV8Pressure();
    processPressured = sample ? evaluateV8HeapPressure(sample, processPressured, policy) : false;
    if (processPressured && sample) report?.(sample);
    else if (sample && isV8HeapPressureUnconfirmed(sample, policy)) reportUnconfirmed?.();
    return processPressured;
  };
  return async (report?: ReportPressure, reportUnconfirmed?: () => void) => {
    const sample = await memory.sampleFresh(now(), MEMORY_READ_TIMEOUT_MS);
    if (!sample) return usesProcessFallback() ? () => processPressureActive(report, reportUnconfirmed) : () => false;
    const observedAt = now();
    const evaluation = v8HeapOnly ? undefined : evaluateMemoryPressure(sample, pressured, policy);
    pressured = evaluation?.active ?? evaluateV8HeapPressure(sample, pressured, policy);
    if (pressured) report?.(sample, evaluation?.systemSources);
    else if (isV8HeapPressureUnconfirmed(sample, policy)) reportUnconfirmed?.();
    if (usesProcessFallback()) {
      processPressured = pressured && evaluateV8HeapPressure(sample, processPressured, policy);
    }
    return () => {
      const at = now();
      return pressured && at - observedAt <= policy.memorySampleMaxAgeMs && memory.isCurrent(sample, at);
    };
  };
}
const underMemoryPressure = createIdleReleaseMemoryPressure();
const underV8HeapPressure = createIdleReleaseMemoryPressure(undefined, undefined, { v8HeapOnly: true });

export function createOrdinaryIdleReleaseTaskCheck(
  getDbClient: () => Pick<DbClient, 'queryOne'>,
  ordinaryTaskSql: string,
): ClaudeIdleReleaseDeps['isOrdinaryTask'] {
  return async (id, sdkSessionId) => Boolean(
    await getDbClient().queryOne(ordinaryTaskSql, [id, sdkSessionId]),
  );
}

export function createBotBoundIdleReleaseCheck(
  getDbClient: () => Pick<DbClient, 'queryOne'>,
): (id: string, sdkSessionId: string) => Promise<boolean> {
  return async (id, sdkSessionId) => Boolean(
    await getDbClient().queryOne(BOT_BOUND_IDLE_RELEASE_SQL, [id, sdkSessionId]),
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
  const tracked = new Map<IdleClaudeSession, { since: number; generation: number; sdkSessionId: string; closeFailed: boolean; unsubscribe: () => void }>();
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
  const activity = (session: IdleClaudeSession, botBound = false) => {
    const state = tracked.get(session);
    const status = session.getStatus();
    if (!state || state.generation !== session.getTurnGeneration() || state.sdkSessionId !== session.sdkSessionId
      || (status !== 'active' && !(state.closeFailed && status === 'error'))
      || !session.sdkSessionId || session.sdkSessionId === '<pending>' || session.isTurnRunning() || session.listBackgroundTasks().length > 0
      || session.countPendingWakeContinuations() > 0 || session.canResumeAfterClose?.() === false
      || deps.hasInFlightBotInput?.(session.id) === true || deps.isHostBusy(session.id)) return 'busy';
    if (status !== 'active') return 'idle';
    const questions = session.manageAsyncUserQuestions({ action: 'list' }).questions ?? [];
    if (questions.some(q => q.status === 'answer_in_flight')) return 'busy';
    if (questions.length > 0 && botBound) return 'busy';
    return questions.length ? 'pending' : 'idle';
  };
  const releasableAtRecheck = (session: IdleClaudeSession) => {
    const state = tracked.get(session);
    if (!state || deps.now() + V8_HEAP_PRESSURE_RECHECK_MS - state.since < policy.memoryPressureMinIdleMs) return false;
    try {
      return activity(session) === 'idle';
    } catch {
      return false;
    }
  };
  const recheck = createV8HeapPressureRecheck(() => { void scanNow(); });
  const scanNow = async () => {
    if (scanning) return;
    scanning = true;
    const scanEpoch = epoch;
    let pressureUnconfirmed = false;
    try {
      const minutes = deps.readMinutes();
      if (!Number.isFinite(minutes) || minutes <= 0) {
        resetTracking();
        return;
      }
      const sessions = deps.listSessions().filter(s => s.agentKind === agentKind && !s.remoteHostId && !s.agentDeviceId);
      const live = new Set(sessions);
      for (const session of tracked.keys()) if (!live.has(session)) forget(session);
      for (const session of sessions) {
        if (tracked.has(session)) continue;
        const state = {
          since: deps.now(), generation: session.getTurnGeneration(), sdkSessionId: session.sdkSessionId,
          closeFailed: false, unsubscribe: () => {},
        };
        state.unsubscribe = session.onEvent(event => {
          if (event.type !== 'account_usage') state.since = deps.now();
        });
        tracked.set(session, state);
      }
      const automatic = agentKind !== 'claude-code';
      const defaultPressure = automatic ? underMemoryPressure : underV8HeapPressure;
      let pressureDetails: PressureDetails | undefined;
      const signal = sessions.length > 0 && (deps.memoryPressure ?? defaultPressure)((sample, sources) => {
        pressureDetails = { trigger: 'memory-pressure', ...pressureLogFields(sample, policy, sources) };
      }, () => { pressureUnconfirmed = true; });
      const pressureActive = typeof signal === 'boolean' ? () => signal : await signal;
      if (scanEpoch !== epoch) return;
      const pressure = pressureActive();
      const idleLimit = drainingToTarget ? policy.targetIdleResident : policy.maxIdleResident;
      const idle = new Set<IdleClaudeSession>();
      if (automatic && sessions.length > idleLimit) {
        for (const session of sessions) {
          const state = tracked.get(session);
          if (!state || deps.now() - state.since < policy.lruMinIdleMs) continue;
          try {
            if (activity(session) === 'idle') idle.add(session);
          } catch {
            continue;
          }
        }
      }
      const excess = idle.size > idleLimit ? idle.size - policy.targetIdleResident : 0;
      let budget = pressure ? policy.memoryPressureEvictBatch : Math.min(policy.lruMaxEvictPerSweep, excess);
      if (budget) sessions.sort((a, b) => (tracked.get(a)?.since ?? Infinity) - (tracked.get(b)?.since ?? Infinity));
      for (const session of sessions) {
        if (scanEpoch !== epoch) return;
        const state = tracked.get(session)!;
        const postpone = () => {
          idle.delete(session);
          state.since = deps.now();
        };
        const releaseReason = (base: number, botBound = false) => {
          if (scanEpoch !== epoch || deps.getSession(session.id) !== session || !Number.isFinite(base) || base <= 0) {
            idle.delete(session);
            return;
          }
          const status = activity(session, botBound);
          if (status === 'busy') {
            postpone();
            state.generation = session.getTurnGeneration();
            state.sdkSessionId = session.sdkSessionId;
            return;
          }
          const idleMs = deps.now() - state.since;
          if (status === 'pending' || idleMs < policy.lruMinIdleMs) idle.delete(session);
          const timeout = status === 'pending' ? resolveAsyncQuestionIdleReleaseMinutes(base) : base;
          if (idleMs >= timeout * 60_000) return 'timeout';
          if (status === 'pending' || !budget) return;
          if (pressure) return idleMs >= policy.memoryPressureMinIdleMs && pressureActive() ? 'early' : undefined;
          if (idle.has(session) && idle.size > policy.targetIdleResident) return 'early';
        };
        try {
          await deps.withLock(session.id, async () => {
            if (!releaseReason(minutes)) return;
            const sdkSessionId = session.sdkSessionId;
            const botBound = deps.isBotBound ? await deps.isBotBound(session.id, sdkSessionId) === true : false;
            if (session.sdkSessionId !== sdkSessionId) return postpone();
            if (!await deps.isOrdinaryTask(session.id, sdkSessionId) || await deps.hasPendingInput(session.id)
              || deps.hasInFlightBotInput?.(session.id) === true
              || await session.hasLiveBackgroundWork?.() || !await deps.isOrdinaryTask(session.id, sdkSessionId)
              || deps.hasInFlightBotInput?.(session.id) === true
              || session.sdkSessionId !== sdkSessionId) return postpone();
            const reason = releaseReason(deps.readMinutes(), botBound);
            if (!reason) return;
            try {
              if (await deps.close(session, state.closeFailed)) {
                if (reason === 'early') budget--;
                idle.delete(session);
                forget(session);
                const idleMs = Math.max(0, deps.now() - state.since);
                if (reason === 'early' && pressure && pressureDetails) deps.released(session.id, idleMs, pressureDetails);
                else deps.released(session.id, idleMs);
              }
            } catch (error) {
              state.closeFailed = true;
              throw error;
            }
          });
        } catch {
          postpone();
          deps.warn(`${label} idle release skipped: runtime or task state unavailable`);
        }
      }
      if (scanEpoch === epoch) drainingToTarget = excess > 0 && idle.size > policy.targetIdleResident;
    } catch {
      deps.warn(`${label} idle release scan failed`);
    } finally {
      scanning = false;
      if (scanEpoch === epoch) recheck.update(pressureUnconfirmed && [...tracked.keys()].some(releasableAtRecheck));
    }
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
      recheck.cancel();
      resetTracking();
    },
  };
}
