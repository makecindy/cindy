import type {
  OwnedShareGuestAccessCheck, ProviderShareGuestAccess,
} from '../../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';

const log = createLogger('provider-share:reconnect-gate');

export const PROVIDER_SHARE_RECONNECT_GATE_NOTES = {
  role: '来宾准入的重连闸门：中继一断就拒绝全部来宾准入、中止在跑的来宾执行，断线前捕获的授权一律失效；重连后要等一次在本次重连之后开始、并且完整成功的属主列表读取，才重新放行，不沿用断线前的名单。',
  freshness: '新鲜度不看墙上时间：属主列表每开始一次读取取一个递增序号，只有这次读取确实把完整名单应用到同一代快照上才记下序号（失败、提前返回、名单不完整都不记）；闸门只认序号大于重连时刻序号、且当时列表仍完整的读取。时钟回拨不影响判断。',
  recovery: '重连后主动刷新两次（第一次可能并进断线前就在跑的读取）；这两次失败或名单不完整时保持拒绝，之后生命周期自己的任何一次重试只要在重连之后开始并完整成功，就能开闸，不用等下一次断线重连。',
  semantics: '与 connected 的新旧两种语义都兼容：旧语义下断线会让生命周期退役，重连换新代次，新代次的读取序号同样大于重连时刻；新语义下代次不变，只靠这道闸挡住来宾。',
  abort: '每次中止来宾执行取一个递增序号。只有没有中止还在进行、且最近一次请求的中止（或更晚的一次）已经成功时才算中止完成：较早的中止后成功不能盖掉较晚中止的失败，较晚的中止成功能补偿较早的失败（它在更晚的时刻重新扫了一遍来宾执行）。重连时若中止未完成先重试一次；重连后要中止完成和新名单读取两件事都满足才放行。',
  retry: '重连后那次补中止仍失败时，在同一个 epoch 内按有界退避继续重试中止，直到成功或 epoch 变化：从 1 秒翻倍到 60 秒，连续失败 8 次后转为每 300 秒一次，一个 epoch 内最多 512 轮，到上限就停，等下一次断线重连。同一时刻最多一个定时器；断线、重连和 stop 立即清掉，到点时 epoch 变了、已断线或已 stop 就什么都不做，旧 epoch 的中止晚到的失败也不再排新一轮。重试只补中止，不碰名单：开闸仍要中止完成和重连后的完整新名单两件都满足，断线前捕获的授权照旧失效。在在线且未停止时中止一旦结清，通过 onAbortSettled 通知外层触发恢复刷新，避免外层准入停在失败态。警告只记三次：一段失败里的第一次、转低频、到上限。',
  hold: 'hold 期间照常重试。中止是收紧动作，现有 abortControllers 不看 hold：Host 设备链接把它直接转给 runHost（device-link.ts 的 abortControllers），只有 handle() 才 refuseWhileHeld；runHost.abortControllers 只结束匹配的来宾执行，不写资料。所以 hold 不让闸门放松，也不暂停中止重试；闸门本身也不因为 hold 开闸。',
  scope: '只覆盖来宾准入的四个入口：guestAccess、captureGuest、captureExecutionGuest、accessStamp。属主本地操作（owner、memberExists、captureMemberWrite、onMembersChanged）不经过来宾路径，跨重连照旧有效。',
} as const;

export const RECONNECT_GATE_ABORT_RETRY = { baseMs: 1000, maxMs: 60_000, slowMs: 300_000, failures: 8, rounds: 512 } as const;

type Grant = { access: ProviderShareGuestAccess; assertCurrent(): void };

export interface ReconnectGateLifecycle {
  guestAccess(peer: string): OwnedShareGuestAccessCheck;
  captureGuest(peer: string): Grant;
  captureExecutionGuest(peer: string): Grant;
  accessStamp(): string | null;
  refresh(reason: string): Promise<void>;
  complete(): readonly unknown[] | null;
  lastReadFinished(): number;
}

export interface ReconnectGateTimers {
  set(work: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface ReconnectGateSources {
  online(): boolean;
  onOnlineChanged(listener: () => void): () => void;
  readSequence(): number;
  abortGuests(): Promise<void>;
  reconnected?(): void;
  onAbortSettled?(): void;
  timers?: ReconnectGateTimers;
  warn?(message: string, details?: Record<string, unknown>): void;
}

const NODE_TIMERS: ReconnectGateTimers = {
  set: (work, ms) => { const handle = setTimeout(work, ms); handle.unref?.(); return handle; },
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createProviderShareReconnectGate(lifecycle: ReconnectGateLifecycle, sources: ReconnectGateSources) {
  let online = sources.online();
  let epoch = 0;
  let mark = sources.readSequence();
  let fresh = false;
  let abortRequested = 0;
  let abortSucceeded = 0;
  let abortsRunning = 0;
  let stopped = false;
  const timers = sources.timers ?? NODE_TIMERS;
  let timer: unknown = null;
  let failures = 0;
  let rounds = 0;
  let failing = false;
  let slowWarned = false;
  let exhaustedWarned = false;

  const abortSettled = () => abortsRunning === 0 && abortSucceeded === abortRequested;

  function warn(message: string, details?: Record<string, unknown>): void {
    try {
      if (sources.warn) sources.warn(message, details);
      else log.warn(message, details);
    } catch {}
  }

  function stopRetry(): void {
    if (timer !== null) {
      const handle = timer;
      timer = null;
      try { timers.clear(handle); } catch {}
    }
    failures = 0;
    rounds = 0;
    slowWarned = false;
    exhaustedWarned = false;
  }

  async function abort(): Promise<boolean> {
    const sequence = ++abortRequested;
    abortsRunning++;
    try {
      await sources.abortGuests();
      abortSucceeded = Math.max(abortSucceeded, sequence);
      failing = false;
      return true;
    } catch {
      if (!failing) {
        failing = true;
        warn('share guest abort after relay loss failed');
      }
      return false;
    } finally {
      abortsRunning--;
      if (!stopped && online && sources.online() && abortSettled()) {
        try { sources.onAbortSettled?.(); } catch { log.warn('share abort settled listener failed'); }
      }
    }
  }

  function retryAbort(at: number): void {
    if (timer !== null || stopped || epoch !== at || !online || abortSucceeded === abortRequested) return;
    if (rounds >= RECONNECT_GATE_ABORT_RETRY.rounds) {
      if (!exhaustedWarned) {
        exhaustedWarned = true;
        warn('share guest abort retries exhausted', { failures, rounds });
      }
      return;
    }
    rounds++;
    failures++;
    const slow = failures > RECONNECT_GATE_ABORT_RETRY.failures;
    if (slow && !slowWarned) {
      slowWarned = true;
      warn('share guest abort retries slowed', { failures, rounds });
    }
    const delay = slow ? RECONNECT_GATE_ABORT_RETRY.slowMs
      : Math.min(RECONNECT_GATE_ABORT_RETRY.maxMs, RECONNECT_GATE_ABORT_RETRY.baseMs * 2 ** (failures - 1));
    try {
      timer = timers.set(() => {
        timer = null;
        if (stopped || epoch !== at || !online || abortSucceeded === abortRequested) return;
        void abort().then(ok => { if (!ok) retryAbort(at); });
      }, delay);
    } catch {
      timer = null;
      warn('share guest abort retry timer failed');
    }
  }

  function open(): boolean {
    if (stopped || !abortSettled() || !online || !sources.online()) return false;
    if (!fresh && lifecycle.lastReadFinished() > mark && lifecycle.complete() !== null) fresh = true;
    return fresh;
  }

  async function recover(at: number): Promise<void> {
    if (abortSucceeded !== abortRequested && !(await abort()) && epoch === at) retryAbort(at);
    for (let attempt = 0; attempt < 2 && epoch === at && !stopped; attempt++) {
      try { await lifecycle.refresh('reconnect'); } catch { log.warn('owned share refresh after reconnect failed'); }
    }
  }

  function changed(): void {
    if (stopped) return;
    const now = sources.online();
    if (now === online) return;
    online = now;
    epoch++;
    fresh = false;
    stopRetry();
    if (!now) {
      void abort();
      return;
    }
    mark = sources.readSequence();
    void recover(epoch);
    try { sources.reconnected?.(); } catch { log.warn('share reconnect listener failed'); }
  }

  const off = sources.onOnlineChanged(changed);

  function pinned(grant: Grant, at: number, message: string): Grant {
    return {
      access: grant.access,
      assertCurrent() {
        if (epoch !== at || !open()) throw new Error(message);
        grant.assertCurrent();
      },
    };
  }

  return {
    open,
    view<L extends ReconnectGateLifecycle>(target: L): L {
      return {
        ...target,
        guestAccess: (peer: string): OwnedShareGuestAccessCheck => (open() ? target.guestAccess(peer) : { denied: 'host-not-running' }),
        captureGuest(peer: string) {
          const at = epoch;
          if (!open()) throw new Error('Share guest unavailable');
          return pinned(target.captureGuest(peer), at, 'Share guest authorization expired');
        },
        captureExecutionGuest(peer: string) {
          const at = epoch;
          if (!open()) throw new Error('Share member unavailable');
          return pinned(target.captureExecutionGuest(peer), at, 'Share execution authorization expired');
        },
        accessStamp(): string | null {
          if (!open()) return null;
          const inner = target.accessStamp();
          return inner === null ? null : `${epoch}:${inner}`;
        },
      };
    },
    stop(): void {
      stopped = true;
      stopRetry();
      off();
    },
  };
}

export type ProviderShareReconnectGate = ReturnType<typeof createProviderShareReconnectGate>;
