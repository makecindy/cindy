/**
 * sessions:get 单飞：相同账号 + 同一 DbClient 代次 + 同一调用方范围 + 同一 sessionId
 * 的并发请求共用一次数据库读取。
 *
 * 只合并 in-flight Promise，查完即删，不加 TTL。
 * 写入路径开始前 / 完成后调用 `invalidateSessionGetFlight(sessionId)`：
 * 正在进行的写前查询继续向既有调用方返回，但之后到达的任何 `sessions:get`
 * 都不会并入写前 flight，满足「写后新鲜读取不并入写前在途请求」的不变量。
 */

export type SessionGetCallerScope = 'local' | 'remote';

const WRITE_SQL_KEYWORD_RE = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
const SESSION_GET_AFFECTED_TABLES_RE =
  /\b(?:sessions|messages|session_task_tags|task_tags|im_session_bindings)\b/i;

/**
 * 判断一条 SQL 写语句是否可能改变 `local-db:sessions:get` 的返回值。
 * 供 DbClient / drizzleProxy 在写边界统一作废在途 single-flight，避免散落直写遗漏屏障。
 */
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

/**
 * 写入屏障：移除该 sessionId 当前在途的 flight 登记。
 * 已有调用方照常等待原 Promise 完成；此后新发起的 `sessions:get` 必须重新查库。
 */
export function invalidateSessionGetFlight(sessionId?: string): void {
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

/** 测试用：清空残留 flight，避免用例互相污染。 */
export function resetSessionGetSingleFlightForTests(): void {
  invalidateSessionGetFlight();
}
