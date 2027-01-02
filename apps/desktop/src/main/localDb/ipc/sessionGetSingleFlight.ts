import { invalidateSessionListFlight } from './sessionListSingleFlight.js';

export type SessionGetCallerScope = 'local' | 'remote';

const WRITE_SQL_KEYWORD_RE = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
const SESSION_GET_AFFECTED_TABLES_RE =
  /\b(?:sessions|messages|session_task_tags|task_tags|im_session_bindings|bot_session_links|bot_profiles|plugin_task_requests|orca_workers|orca_teams|schedules|schedule_runs|schedule_session_latest_runs)\b/i;

export function sqlMayAffectSessionGet(sql: string): boolean {
  return WRITE_SQL_KEYWORD_RE.test(sql) && SESSION_GET_AFFECTED_TABLES_RE.test(sql);
}

const inflight = new Map<string, Promise<unknown>>();
const keysBySessionId = new Map<string, Set<string>>();

export function buildSessionGetFlightKey(input: {
  userId: string;
  clientEpoch: number;
  callerScope: SessionGetCallerScope;
  sessionId: string;
}): string {
  return `${input.userId}\u0000c${input.clientEpoch}\u0000${input.callerScope}\u0000${input.sessionId}`;
}

export function runSessionGetSingleFlight<T>(
  sessionId: string,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;

  let flight: Promise<T>;
  try {
    flight = Promise.resolve(run()).finally(() => {
      if (inflight.get(key) === flight) {
        inflight.delete(key);
        const sessionKeys = keysBySessionId.get(sessionId);
        if (sessionKeys) {
          sessionKeys.delete(key);
          if (sessionKeys.size === 0) keysBySessionId.delete(sessionId);
        }
      }
    });
  } catch (err) {
    return Promise.reject(err);
  }
  inflight.set(key, flight);
  let sessionKeys = keysBySessionId.get(sessionId);
  if (!sessionKeys) {
    sessionKeys = new Set();
    keysBySessionId.set(sessionId, sessionKeys);
  }
  sessionKeys.add(key);
  return flight;
}

export function invalidateSessionGetFlight(sessionId?: string): void {
  invalidateSessionListFlight();
  if (sessionId === undefined) {
    inflight.clear();
    keysBySessionId.clear();
    return;
  }
  const sessionKeys = keysBySessionId.get(sessionId);
  if (!sessionKeys) return;
  for (const key of sessionKeys) {
    inflight.delete(key);
  }
  keysBySessionId.delete(sessionId);
}

export function resetSessionGetSingleFlightForTests(): void {
  invalidateSessionGetFlight();
}
