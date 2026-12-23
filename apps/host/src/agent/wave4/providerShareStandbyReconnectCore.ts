import { classifyStandbySyncFailure, type StandbySyncFailureKind } from '../../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';

export const PROVIDER_SHARE_STANDBY_RECONNECT_NOTES = {
  proof: '重连后的刷新要证明「始于重连之后」：用链路代次和单调序号，不比墙钟。每次连上或断开链路代次加一并取一个新序号；一轮刷新开始时再取一个序号，只有 链路代次未变、开始序号大于最后一次重连的序号、且整轮成功，才算满足。',
  merge: '飞行中的刷新如果开始得比最近一次重连早，不合并也不算数：立即另开新的一轮，不等旧轮结束，旧轮回来也不给证明。重连时主动补发一次（待命成员刷新加本机用量上报，再催属主机的可用性同步），不只等运行时变化。',
  failure: '一轮没有完整成功就保持未就绪（继续拒绝依赖它的操作）。之后任何一轮合格的刷新（定时、运行时变化或再次重连）完整成功即可恢复。',
  retry: '一轮没有完整成功时，在当前链路代次内按有界退避再调一整轮 refresh（成员刷新、本机用量、可用性催促一起），不是只补 flush，成功才给证明。同一时刻最多一个定时器，到点时若仍在同一代次、在线、未关闭、未被 hold 停住且还没就绪才发起，发起走 refresh 的合并，所以不会并发。重连、断开、关闭、hold 立即清掉定时器。退避从 1 秒翻倍到 60 秒，用量给出退避剩余时间时取更长者；没有进展的连续失败 8 次之后转低频，每 300 秒再调一整轮，直到完整成功或代次变化；一代内至多 512 轮，到上限才真正停，等下一次重连或外部刷新。进入低频和到上限各只记一次警告；每轮没有完整成功仍各记一条 refresh incomplete 警告。上一轮用量没报完且发出了行（还有超批待发）时只隔 100 毫秒再来，不占失败次数；用量已报完就按正常退避，哪怕这一轮也发出了行。永久跳过的行不在这里重试，它们不挡就绪。',
  diagnostics: '警告和 failure 只放固定诊断码，分清成员刷新、用量上报、定时器、可用性催促哪一步出错，能分类时附上分类，不放异常原文。',
} as const;

export const STANDBY_RECONNECT_RETRY = { baseMs: 1000, maxMs: 60_000, hintMaxMs: 300_000, stepMs: 100, slowMs: 300_000, failures: 8, rounds: 512 } as const;

export interface StandbyReconnectTimers {
  set(work: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface StandbyReconnectSources {
  members(): Promise<unknown>;
  usage(): Promise<unknown>;
  availability?(): void;
  halted?(): boolean;
  timers?: StandbyReconnectTimers;
  warn(message: string, details: Record<string, unknown>): void;
}

function incomplete(result: unknown): boolean {
  return result === false || (!!result && typeof result === 'object' && (result as { complete?: unknown }).complete === false);
}

const NODE_TIMERS: StandbyReconnectTimers = {
  set: (work, ms) => { const handle = setTimeout(work, ms); handle.unref?.(); return handle; },
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function progress(result: unknown): { sent: number; wait: number | null } {
  const value = (result && typeof result === 'object' ? result : {}) as { sent?: unknown; retryAfterMs?: unknown };
  const sent = typeof value.sent === 'number' && Number.isFinite(value.sent) && value.sent > 0 ? value.sent : 0;
  const wait = typeof value.retryAfterMs === 'number' && Number.isFinite(value.retryAfterMs) && value.retryAfterMs > 0 ? value.retryAfterMs : null;
  return { sent, wait };
}

export type StandbyReconnectFailureCode =
  | 'members_incomplete' | 'members_failed' | 'usage_incomplete' | 'usage_failed'
  | 'timer_set_failed' | 'timer_clear_failed' | 'availability_failed';

interface Diagnosis { code: StandbyReconnectFailureCode; kind: StandbySyncFailureKind | null }

function diagnose(code: StandbyReconnectFailureCode, error?: unknown): Diagnosis {
  let kind: StandbySyncFailureKind | null = null;
  try { kind = error === undefined ? null : classifyStandbySyncFailure(error); } catch {}
  return { code, kind };
}

function detailsOf(diagnosis: Diagnosis): Record<string, unknown> {
  return diagnosis.kind ? { code: diagnosis.code, kind: diagnosis.kind } : { code: diagnosis.code };
}

function quiet(sources: StandbyReconnectSources, message: string, details: Record<string, unknown>) {
  try { sources.warn(message, details); } catch {}
}

export interface StandbyReconnectState {
  online: boolean;
  connection: number;
  since: number;
  ready: boolean;
  proof: { connection: number; started: number; finished: number } | null;
  failure: StandbyReconnectFailureCode | null;
  failureKind: StandbySyncFailureKind | null;
  retry: { pending: boolean; failures: number; rounds: number; exhausted: boolean; held: boolean; slow: boolean };
}

interface Flight { connection: number; started: number; done: Promise<boolean> }

export function createStandbyReconnectCore(sources: StandbyReconnectSources) {
  let online = false;
  let closed = false;
  let connection = 0;
  let ticket = 0;
  let since = 0;
  let proof: StandbyReconnectState['proof'] = null;
  let failure: Diagnosis | null = null;
  let flight: Flight | null = null;
  const timers = sources.timers ?? NODE_TIMERS;
  let timer: unknown = null;
  let failures = 0;
  let rounds = 0;
  let exhausted = false;
  let held = false;
  let slowWarned = false;

  const ready = () => online && !closed && !!proof && proof.connection === connection && proof.started > since;
  const qualifies = (item: Flight) => item.connection === connection && item.started > since;

  function stopRetry() {
    if (timer !== null) {
      const handle = timer;
      timer = null;
      try { timers.clear(handle); } catch (error) { quiet(sources, 'standby reconnect timer clear failed', detailsOf(diagnose('timer_clear_failed', error))); }
    }
    failures = 0;
    rounds = 0;
    exhausted = false;
    held = false;
    slowWarned = false;
  }

  function halted(): boolean {
    try { return !!sources.halted?.(); } catch { return true; }
  }

  function schedule(link: number, usage: unknown) {
    if (timer !== null || exhausted || closed || !online || link !== connection) return;
    if (halted()) { held = true; return; }
    held = false;
    const { sent, wait } = progress(usage);
    const overflow = sent > 0 && incomplete(usage);
    rounds += 1;
    failures = overflow ? 0 : failures + 1;
    if (overflow) slowWarned = false;
    if (rounds > STANDBY_RECONNECT_RETRY.rounds) {
      exhausted = true;
      quiet(sources, 'standby reconnect retries exhausted', { failures, rounds });
      return;
    }
    const slow = failures > STANDBY_RECONNECT_RETRY.failures;
    if (slow && !slowWarned) {
      slowWarned = true;
      quiet(sources, 'standby reconnect retries slowed', { failures, rounds });
    }
    const growth = Math.min(STANDBY_RECONNECT_RETRY.maxMs, STANDBY_RECONNECT_RETRY.baseMs * 2 ** (failures - 1));
    const hint = Math.min(wait ?? 0, STANDBY_RECONNECT_RETRY.hintMaxMs);
    const delay = overflow ? STANDBY_RECONNECT_RETRY.stepMs : slow ? Math.max(STANDBY_RECONNECT_RETRY.slowMs, hint) : Math.max(growth, hint);
    try {
      timer = timers.set(() => {
        timer = null;
        if (closed || !online || link !== connection || ready()) return;
        if (halted()) { held = true; return; }
        void refresh();
      }, delay);
    } catch (error) {
      timer = null;
      quiet(sources, 'standby reconnect timer failed', detailsOf(diagnose('timer_set_failed', error)));
    }
  }

  function begin(): Flight {
    const started = ++ticket;
    const link = connection;
    const item: Flight = { connection: link, started, done: Promise.resolve(false) };
    item.done = (async () => {
      let reason: Diagnosis | null = null;
      let usage: unknown;
      let step: 'members' | 'usage' = 'members';
      try {
        if (incomplete(await sources.members())) reason = diagnose('members_incomplete');
        if (closed || link !== connection || !online || started <= since) return false;
        step = 'usage';
        usage = await sources.usage();
        if (incomplete(usage) && reason === null) reason = diagnose('usage_incomplete');
      } catch (error) {
        reason = diagnose(step === 'members' ? 'members_failed' : 'usage_failed', error);
      }
      const finished = ++ticket;
      if (closed || link !== connection || !online || started <= since) return false;
      if (reason !== null) {
        proof = null;
        failure = reason;
        quiet(sources, 'standby reconnect refresh incomplete', detailsOf(reason));
        schedule(link, usage);
        return false;
      }
      proof = { connection: link, started, finished };
      failure = null;
      stopRetry();
      try { sources.availability?.(); } catch (error) { quiet(sources, 'standby availability kick failed', detailsOf(diagnose('availability_failed', error))); }
      return true;
    })().finally(() => { if (flight === item) flight = null; });
    flight = item;
    return item;
  }

  function refresh(): Promise<boolean> {
    if (closed || !online) return Promise.resolve(false);
    const current = flight;
    return current && qualifies(current) ? current.done : begin().done;
  }

  return {
    connected(): Promise<boolean> {
      if (closed) return Promise.resolve(false);
      online = true;
      connection += 1;
      since = ++ticket;
      proof = null;
      failure = null;
      stopRetry();
      return refresh();
    },
    disconnected() {
      online = false;
      connection += 1;
      since = ++ticket;
      proof = null;
      stopRetry();
    },
    refresh,
    halt() {
      stopRetry();
      held = true;
    },
    close() {
      closed = true;
      online = false;
      connection += 1;
      since = ++ticket;
      proof = null;
      stopRetry();
    },
    ready,
    state(): StandbyReconnectState {
      return { online, connection, since, ready: ready(), proof: proof && { ...proof }, failure: failure?.code ?? null, failureKind: failure?.kind ?? null, retry: { pending: timer !== null, failures, rounds, exhausted, held, slow: failures > STANDBY_RECONNECT_RETRY.failures && !exhausted && timer !== null } };
    },
  };
}
