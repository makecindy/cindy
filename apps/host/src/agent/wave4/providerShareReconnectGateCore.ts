import type {
  OwnedShareGuestAccessCheck, ProviderShareGuestAccess,
} from '../../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';

const log = createLogger('provider-share:reconnect-gate');

export const PROVIDER_SHARE_RECONNECT_GATE_NOTES = {
  role: '来宾准入的重连闸门：中继一断就拒绝全部来宾准入、中止在跑的来宾执行，断线前捕获的授权一律失效；重连后要等一次在本次重连之后开始、并且完整成功的属主列表读取，才重新放行，不沿用断线前的名单。',
  freshness: '新鲜度不看墙上时间：属主列表每开始一次读取取一个递增序号，读取结束记下序号；闸门只认序号大于重连时刻序号、且结束后列表仍完整的读取。时钟回拨不影响判断。',
  recovery: '重连后主动刷新两次（第一次可能并进断线前就在跑的读取）；这两次失败或名单不完整时保持拒绝，之后生命周期自己的任何一次重试只要在重连之后开始并完整成功，就能开闸，不用等下一次断线重连。',
  semantics: '与 connected 的新旧两种语义都兼容：旧语义下断线会让生命周期退役，重连换新代次，新代次的读取序号同样大于重连时刻；新语义下代次不变，只靠这道闸挡住来宾。',
  scope: '只覆盖来宾准入的四个入口：guestAccess、captureGuest、captureExecutionGuest、accessStamp。属主本地操作（owner、memberExists、captureMemberWrite、onMembersChanged）不经过来宾路径，跨重连照旧有效。',
} as const;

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

export interface ReconnectGateSources {
  online(): boolean;
  onOnlineChanged(listener: () => void): () => void;
  readSequence(): number;
  abortGuests(): Promise<void>;
  reconnected?(): void;
}

export function createProviderShareReconnectGate(lifecycle: ReconnectGateLifecycle, sources: ReconnectGateSources) {
  let online = sources.online();
  let epoch = 0;
  let mark = sources.readSequence();
  let fresh = false;
  let abortPending = false;
  let stopped = false;

  async function abort(): Promise<void> {
    abortPending = true;
    try {
      await sources.abortGuests();
      abortPending = false;
    } catch {
      log.warn('share guest abort after relay loss failed');
    }
  }

  function open(): boolean {
    if (stopped || abortPending || !online || !sources.online()) return false;
    if (!fresh && lifecycle.lastReadFinished() > mark && lifecycle.complete() !== null) fresh = true;
    return fresh;
  }

  async function recover(at: number): Promise<void> {
    if (abortPending) await abort();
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
      off();
    },
  };
}

export type ProviderShareReconnectGate = ReturnType<typeof createProviderShareReconnectGate>;
