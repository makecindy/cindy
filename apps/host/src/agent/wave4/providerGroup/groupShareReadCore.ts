import type { ProviderShareReceived } from '@cindy/device-link';
import type { HostShareDirectory } from '../../provider-share-directory.js';
import type { HostGroupReshareReceived } from './reshareExecutorCore.js';
import type { ProviderGroupReceivedShareAccess, ProviderGroupSharePorts } from './hostRuntimeCore.js';

export const GROUP_SHARE_READ_NOTES = {
  role: '7a 分组切换的分享只读端口：每个属主作用域只建一份已收分享与分享目录，分组运行时、转分享执行者共用这一份，不起第二份轮询。不建属主侧生命周期，不打开用量文件，不做成员结清，也不起可用性发布；这些等 7b 与桌面分享退役同包启动。',
  scope: '作用域键由装配给出（属主、租约代次、端点、区域、hold 代次、设备链接对象）；键一变就停掉旧实例、按新键重建，旧实例的变更通知不再转发。键为 null（未登录、边界中、没有设备链接）时不建实例，receivedShares 和 shareDirectory 都返回 null。',
  readOnly: '已收分享只放行列表 GET；不接 Agent-Net 路由写口（rememberHost、rememberGuest、retireGuest、persistSeed），也不接真实的移除重试，retryRemovals 为空操作。读不到目录时 shareDirectory 为 null，分组保存在需要新候选时失败关闭，已存的共享电脑成员原样保留。',
  shareChanged: '分组变更只靠 Host 命令本来就发出的那一条 provider-group:changed 推送送到桌面，由桌面同时转给窗口和仍在桌面的分享侧；这里的 shareChanged 不再另发，避免同一次变更推两次。',
} as const;

type Unsubscribe = () => void;

export interface GroupShareReadGuest {
  start(): void;
  stop(): void;
  list(options?: { retainUnavailable: true }): readonly ProviderShareReceived[];
  accessEpoch(shareId: string): number;
  state(): 'unavailable' | 'confirmed';
  removed(shareId: string): boolean;
  confirmedIds(): ReadonlySet<string> | null;
  onChanged(listener: (changed: boolean) => void): Unsubscribe;
  requests: { refresh(reason: string): Promise<unknown> };
}

export interface GroupShareReadInstance {
  guest: GroupShareReadGuest;
  directory: HostShareDirectory | null;
}

export interface GroupShareReadSources {
  scopeKey(): string | null;
  open(): GroupShareReadInstance;
  warn(code: 'PROVIDER_GROUP_SHARE_READ_LISTENER_FAILED' | 'PROVIDER_GROUP_SHARE_READ_OPEN_FAILED'): void;
}

interface Live extends GroupShareReadInstance {
  readonly key: string;
  readonly off: Unsubscribe;
}

export function createGroupShareRead(sources: GroupShareReadSources) {
  let live: Live | null = null;
  let closed = false;
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of [...listeners]) {
      try { listener(); } catch { sources.warn('PROVIDER_GROUP_SHARE_READ_LISTENER_FAILED'); }
    }
  }

  function retire(): boolean {
    const previous = live;
    if (!previous) return false;
    live = null;
    previous.off();
    previous.guest.stop();
    return true;
  }

  function current(): Live | null {
    if (closed) return null;
    const key = sources.scopeKey();
    if (live && live.key === key) return live;
    const retired = retire();
    if (key === null) {
      if (retired) queueMicrotask(emit);
      return null;
    }
    let opened: GroupShareReadInstance;
    try { opened = sources.open(); } catch {
      sources.warn('PROVIDER_GROUP_SHARE_READ_OPEN_FAILED');
      if (retired) queueMicrotask(emit);
      return null;
    }
    const entry: Live = {
      key, ...opened,
      off: opened.guest.onChanged(() => { if (live === entry) emit(); }),
    };
    live = entry;
    opened.guest.start();
    queueMicrotask(() => { if (live === entry) emit(); });
    return entry;
  }

  function access(entry: Live): ProviderGroupReceivedShareAccess {
    const { guest } = entry;
    const check = () => live === entry;
    return {
      list: options => (check() ? guest.list(options) : []),
      accessEpoch: shareId => (check() ? guest.accessEpoch(shareId) : Number.NaN),
      state: () => (check() ? guest.state() : 'unavailable'),
      removed: shareId => check() && guest.removed(shareId),
      requests: () => ({ refresh: reason => (check() ? guest.requests.refresh(reason) : Promise.resolve()) }),
    };
  }

  function subscribe(listener: () => void): Unsubscribe {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  const ports: ProviderGroupSharePorts = {
    receivedShares() {
      const entry = current();
      return entry ? access(entry) : null;
    },
    shareDirectory: () => current()?.directory ?? null,
    onReceivedChanged: subscribe,
    shareChanged: () => {},
  };

  const reshareReceived: HostGroupReshareReceived = {
    list: () => current()?.guest.list() ?? [],
    confirmedIds: () => current()?.guest.confirmedIds() ?? null,
    onChanged: subscribe,
  };

  return {
    ports,
    reshareReceived,
    directory: () => current()?.directory ?? null,
    sync(): void { current(); },
    close(): void {
      closed = true;
      retire();
      listeners.clear();
    },
  };
}

export type GroupShareRead = ReturnType<typeof createGroupShareRead>;
