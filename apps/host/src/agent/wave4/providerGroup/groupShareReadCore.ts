import type { InvokeResultPayload, ProviderShareReceived } from '@cindy/device-link';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostShareDirectory, ShareGuestAccess, ShareReadGuard } from '../../provider-share-directory.js';
import type { HostGroupReshareReceived } from './reshareExecutorCore.js';
import type { ProviderGroupReceivedShareAccess, ProviderGroupSharePorts } from './hostRuntimeCore.js';

export const GROUP_SHARE_READ_NOTES = {
  role: '7a 分组切换的分享只读端口：每个属主作用域只建一份已收分享与分享目录，分组运行时、转分享执行者共用这一份，不起第二份轮询。不建属主侧生命周期，不打开用量文件，不做成员结清，也不起可用性发布；这些等 7b 与桌面分享退役同包启动。',
  borrowed: '合装传入可选 borrowed 只读端口时，由单一分享生命周期所有者负责已收分享的启停与轮询；本核心只借用当前代次的只读句柄并订阅变更，绝不调用 start/stop、绝不回退另起第二份来宾实例。旧视图关闭或作用域变化时立即对旧句柄失败关闭，且不影响生命周期所有者与后继视图。',
  scope: '作用域键由装配给出（属主、租约代次、端点、区域、hold 代次、设备链接对象；借用模式下另含生命周期代次键）；键一变就退掉旧绑定，独立模式下停掉旧实例、按新键重建，旧实例的变更通知不再转发。键为 null（未登录、边界中、没有设备链接或借用代次不可用）时不建实例，receivedShares 和 shareDirectory 都返回 null。',
  readOnly: '已收分享只放行列表 GET；不接 Agent-Net 路由写口（rememberHost、rememberGuest、retireGuest、persistSeed），也不接真实的移除重试，retryRemovals 为空操作。读不到目录时 shareDirectory 为 null，分组保存在需要新候选时失败关闭，已存的共享电脑成员原样保留。',
  shareChanged: '分组变更只靠 Host 命令本来就发出的那一条 provider-group:changed 推送送到桌面，由桌面同时转给窗口和仍在桌面的分享侧；这里的 shareChanged 不再另发，避免同一次变更推两次。',
} as const;

type Unsubscribe = () => void;

export type GroupShareReadDirectory = Pick<HostShareDirectory, 'readCatalog' | 'readModelSource' | 'captureShareGuestAccess'>;

export interface GroupShareReadGuestReadOnly {
  list(options?: { retainUnavailable: true }): readonly ProviderShareReceived[];
  accessEpoch(shareId: string): number;
  state(): 'unavailable' | 'confirmed';
  removed(shareId: string): boolean;
  confirmedIds?(): ReadonlySet<string> | null;
  onChanged(listener: (changed: boolean) => void): Unsubscribe;
  requests: { refresh(reason: string): Promise<unknown> };
}

export interface GroupShareReadGuest extends GroupShareReadGuestReadOnly {
  start(): void;
  stop(): void;
  confirmedIds(): ReadonlySet<string> | null;
}

export interface GroupShareReadInstance {
  guest: GroupShareReadGuest;
  directory: GroupShareReadDirectory | null;
}

export interface GroupShareReadBorrowedInstance {
  guest: GroupShareReadGuestReadOnly;
  directory: GroupShareReadDirectory | null;
  current?(): boolean;
}

export interface GroupShareReadBorrowedSource {
  read(): GroupShareReadBorrowedInstance | null;
  onChanged?(listener: () => void): Unsubscribe;
}

export interface GroupShareReadSources {
  scopeKey(): string | null;
  open?: () => GroupShareReadInstance;
  borrowed?: GroupShareReadBorrowedSource;
  warn(code: 'PROVIDER_GROUP_SHARE_READ_LISTENER_FAILED' | 'PROVIDER_GROUP_SHARE_READ_OPEN_FAILED'): void;
}

interface Live {
  readonly key: string;
  readonly guest: GroupShareReadGuestReadOnly;
  readonly rawDirectory: GroupShareReadDirectory | null;
  readonly directory: GroupShareReadDirectory | null;
  readonly owned: boolean;
  readonly current: () => boolean;
  readonly stop?: () => void;
  readonly off: Unsubscribe;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function wrapDirectory(directory: GroupShareReadDirectory, check: () => boolean): GroupShareReadDirectory {
  const assertCurrent = () => {
    if (!check()) expired();
  };
  const pinAccess = (captured: ShareGuestAccess): ShareGuestAccess => ({
    ...captured,
    assertCurrent() {
      assertCurrent();
      captured.assertCurrent();
    },
  });
  const pinGuard = (guard: ShareReadGuard): ShareReadGuard => ({
    ...guard,
    assertCurrent() {
      assertCurrent();
      guard.assertCurrent();
    },
    ...(guard.captured ? {
      captured(capturedAccess) {
        guard.captured!(pinAccess(capturedAccess));
      },
    } : {}),
  });
  const whileCurrent = async (read: () => Promise<InvokeResultPayload>): Promise<InvokeResultPayload> => {
    assertCurrent();
    const reply = await read();
    assertCurrent();
    return reply;
  };
  return {
    captureShareGuestAccess(shareId: string): ShareGuestAccess {
      assertCurrent();
      return pinAccess(directory.captureShareGuestAccess(shareId));
    },
    readCatalog: (shareId, args, guard) =>
      whileCurrent(() => directory.readCatalog(shareId, args, pinGuard(guard))),
    readModelSource: (shareId, channel, args, guard) =>
      whileCurrent(() => directory.readModelSource(shareId, channel, args, pinGuard(guard))),
  };
}

export function createGroupShareRead(sources: GroupShareReadSources) {
  let live: Live | null = null;
  let closed = false;
  const listeners = new Set<() => void>();

  function emit(): void {
    if (closed) return;
    for (const listener of [...listeners]) {
      try { listener(); } catch { sources.warn('PROVIDER_GROUP_SHARE_READ_LISTENER_FAILED'); }
    }
  }

  function active(entry: Live): boolean {
    return !closed && live === entry && entry.current() && sources.scopeKey() === entry.key;
  }

  function retire(): boolean {
    const previous = live;
    if (!previous) return false;
    live = null;
    previous.off();
    if (previous.owned) previous.stop?.();
    return true;
  }

  function bindEntry(
    key: string,
    guest: GroupShareReadGuestReadOnly,
    rawDirectory: GroupShareReadDirectory | null,
    owned: boolean,
    isCurrent: () => boolean,
    stop?: () => void,
  ): Live {
    let detach: Unsubscribe = () => {};
    const entry: Live = {
      key,
      guest,
      rawDirectory,
      directory: rawDirectory ? wrapDirectory(rawDirectory, () => active(entry)) : null,
      owned,
      current: isCurrent,
      stop,
      off: () => { detach(); },
    };
    detach = guest.onChanged(() => { if (active(entry)) emit(); });
    return entry;
  }

  function current(notify = true): Live | null {
    if (closed) return null;
    const key = sources.scopeKey();
    if (sources.borrowed) {
      if (key === null) {
        if (retire() && notify) queueMicrotask(emit);
        return null;
      }
      let borrowed: GroupShareReadBorrowedInstance | null;
      try { borrowed = sources.borrowed.read(); } catch {
        sources.warn('PROVIDER_GROUP_SHARE_READ_OPEN_FAILED');
        if (retire() && notify) queueMicrotask(emit);
        return null;
      }
      const isCurrent = borrowed?.current ?? (() => true);
      if (!borrowed || !isCurrent()) {
        if (retire() && notify) queueMicrotask(emit);
        return null;
      }
      if (live && !live.owned && live.key === key && live.guest === borrowed.guest
        && live.rawDirectory === borrowed.directory && live.current()) {
        return live;
      }
      const retired = retire();
      let bound: Live;
      try {
        bound = bindEntry(key, borrowed.guest, borrowed.directory, false, isCurrent);
      } catch {
        sources.warn('PROVIDER_GROUP_SHARE_READ_OPEN_FAILED');
        if (retired && notify) queueMicrotask(emit);
        return null;
      }
      live = bound;
      if (notify || retired) queueMicrotask(() => { if (live === bound && active(bound)) emit(); });
      return bound;
    }
    if (live && live.key === key) return live;
    const retired = retire();
    if (key === null || !sources.open) {
      if (retired && notify) queueMicrotask(emit);
      return null;
    }
    let opened: GroupShareReadInstance;
    try { opened = sources.open(); } catch {
      sources.warn('PROVIDER_GROUP_SHARE_READ_OPEN_FAILED');
      if (retired && notify) queueMicrotask(emit);
      return null;
    }
    let bound: Live | null = null;
    try {
      bound = bindEntry(key, opened.guest, opened.directory, true, () => true, () => opened.guest.stop());
      live = bound;
      opened.guest.start();
    } catch {
      if (live === bound) live = null;
      bound?.off();
      try { opened.guest.stop(); } catch { }
      sources.warn('PROVIDER_GROUP_SHARE_READ_OPEN_FAILED');
      if (retired && notify) queueMicrotask(emit);
      return null;
    }
    if (notify) queueMicrotask(() => { if (live === bound && active(bound)) emit(); });
    return bound;
  }

  const offBorrowed = sources.borrowed?.onChanged?.(() => {
    if (closed) return;
    if (live !== null || listeners.size > 0) current(true);
  });

  function access(entry: Live): ProviderGroupReceivedShareAccess {
    const { guest } = entry;
    const check = () => active(entry);
    return {
      list: options => (check() ? guest.list(options) : []),
      accessEpoch: shareId => (check() ? guest.accessEpoch(shareId) : Number.NaN),
      state: () => (check() ? guest.state() : 'unavailable'),
      removed: shareId => check() && guest.removed(shareId),
      requests: () => ({ refresh: reason => (check() ? guest.requests.refresh(reason) : Promise.resolve()) }),
    };
  }

  function subscribe(listener: () => void): Unsubscribe {
    if (closed) return () => {};
    listeners.add(listener);
    if (sources.borrowed && !live) current(false);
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
    confirmedIds: () => current()?.guest.confirmedIds?.() ?? null,
    onChanged: subscribe,
  };

  return {
    ports,
    reshareReceived,
    directory: () => current()?.directory ?? null,
    runtimeKey: () => current()?.key ?? null,
    sync(): void { current(); },
    close(): void {
      closed = true;
      offBorrowed?.();
      retire();
      listeners.clear();
    },
  };
}

export type GroupShareRead = ReturnType<typeof createGroupShareRead>;
