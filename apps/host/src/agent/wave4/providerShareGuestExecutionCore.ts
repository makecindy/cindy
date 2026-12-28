import type { ProviderShareReceived } from '@cindy/device-link';
import type { HostShareDirectoryAccess } from './providerShareAccessCore.js';
import type { HostShareExecutorLink } from './providerShareExecutorLinkContract.js';
import { isSameRegionShare } from './providerShareSessionHooksCore.js';

export const PROVIDER_SHARE_GUEST_EXECUTION_CORE_NOTES = {
  dormant: 'Host 来宾分享对话执行出站绑定核心：纯状态与绑定适配，休眠、零生产导入者、不注册通道、不起计时器。',
  identity: '同一条 deviceLink 或跨区实例在当前账号、代次、区域与 hold 代次不变时保持稳定对象引用，避免执行器与出站按引用核对时误判失配；任一边界变化或实例替换时立即换代失效，不复用旧链路。',
  routing: '同区与跨区严格按当前已收名单与账号所在区（isSameRegionShare）判定；跨区实例缺失、断开、失权或撤权时一律拒绝，永不回退同区。',
  invalidation: '动态桥接外层边界、中继变化与当前分享会话的运行时/已收名单变化，单监听者抛错不影响其他监听者；全部退订或 close() 后彻底解除所有订阅。',
} as const;

type Unsubscribe = () => void;
type ChangeSubscribe = (listener: () => void) => Unsubscribe;

export interface GuestExecutionDeviceLink {
  createShareExecutorLink(): HostShareExecutorLink;
}

export interface GuestExecutionCrossRegionLive {
  onStateChanged(listener: () => void): Unsubscribe;
}

export interface GuestExecutionSession {
  readonly access: {
    shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
    receivedShares(): { list(): readonly ProviderShareReceived[] } | null;
    onReceivedChanged(listener: () => void): Unsubscribe;
  };
  readonly lifecycle: {
    runtimeKey(): string | null;
    onRuntimeChanged(listener: () => void): Unsubscribe;
  };
}

export interface CrossRegionExecutorLinkAdapterInput<L extends GuestExecutionCrossRegionLive> {
  readonly live: L;
  current(): boolean;
  assertWritable(): void;
  ownerScopeKey(): string;
  holdGeneration(): number;
  isSameRegionShare(shareId: string): boolean;
  readonly extraChanges: readonly ChangeSubscribe[];
}

export interface CrossRegionExecutorLinkAdapter {
  readonly link: HostShareExecutorLink;
  crossRegion(): HostShareExecutorLink | null;
}

export interface ProviderShareGuestExecutionBindingsDeps<L extends GuestExecutionCrossRegionLive> {
  writable(): boolean;
  held(): boolean;
  holdGeneration(): number;
  ownerScope(): string | null;
  realm(): 'cn' | 'global' | null;
  session(): GuestExecutionSession | null;
  deviceLink(): GuestExecutionDeviceLink | null;
  crossRegion?(): { readonly live: L } | null;
  createCrossRegionLink?(input: CrossRegionExecutorLinkAdapterInput<L>): CrossRegionExecutorLinkAdapter;
  readonly changes: readonly ChangeSubscribe[];
}

interface ActiveScopeSnapshot {
  readonly session: GuestExecutionSession;
  readonly runtimeKey: string;
  readonly ownerScope: string;
  readonly realm: 'cn' | 'global';
  readonly holdGeneration: number;
}

function unavailable(): Error {
  return Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider access is unavailable on this computer'), {
    code: 'PROVIDER_SHARE_GUEST_EXECUTION_UNAVAILABLE',
  });
}

function sameScope(a: ActiveScopeSnapshot, b: ActiveScopeSnapshot): boolean {
  return a.session === b.session
    && a.runtimeKey === b.runtimeKey
    && a.ownerScope === b.ownerScope
    && a.realm === b.realm
    && a.holdGeneration === b.holdGeneration;
}

export function createProviderShareGuestExecutionBindings<L extends GuestExecutionCrossRegionLive>(
  deps: ProviderShareGuestExecutionBindingsDeps<L>,
) {
  let closed = false;
  let syncing = false;
  const allListeners = new Set<() => void>();
  const nonLiveListeners = new Set<() => void>();

  let outerOffs: Unsubscribe[] = [];
  let attachedSession: GuestExecutionSession | null = null;
  let sessionOffs: Unsubscribe[] = [];
  let attachedLive: L | null = null;
  let liveOff: Unsubscribe | null = null;

  let sameCache: {
    readonly deviceLink: GuestExecutionDeviceLink;
    readonly scope: ActiveScopeSnapshot;
    readonly link: HostShareExecutorLink;
  } | null = null;

  let crossCache: {
    readonly live: L;
    readonly scope: ActiveScopeSnapshot;
    readonly adapter: CrossRegionExecutorLinkAdapter;
  } | null = null;

  const emitSet = (set: ReadonlySet<() => void>) => {
    for (const listener of [...set]) {
      try { listener(); } catch {}
    }
  };

  const emitAll = (includeNonLive: boolean) => {
    if (includeNonLive) emitSet(nonLiveListeners);
    emitSet(allListeners);
  };

  const hasAnyListeners = () => allListeners.size > 0 || nonLiveListeners.size > 0;

  const detachSession = () => {
    attachedSession = null;
    for (const off of sessionOffs.splice(0)) {
      try { off(); } catch {}
    }
  };

  const detachLive = () => {
    attachedLive = null;
    const off = liveOff;
    liveOff = null;
    if (off) {
      try { off(); } catch {}
    }
  };

  const detachOuter = () => {
    for (const off of outerOffs.splice(0)) {
      try { off(); } catch {}
    }
  };

  const readSessionSafely = (): GuestExecutionSession | null => {
    if (closed) return null;
    try { return deps.session(); } catch { return null; }
  };

  const readLiveSafely = (): L | null => {
    if (closed) return null;
    try { return deps.crossRegion?.()?.live ?? null; } catch { return null; }
  };

  const pruneCaches = () => {
    try {
      const scope = activeScope();
      if (!scope) {
        sameCache = null;
        crossCache = null;
        return;
      }
      if (sameCache && (!sameScope(sameCache.scope, scope) || deps.deviceLink() !== sameCache.deviceLink)) {
        sameCache = null;
      }
      if (crossCache && (!sameScope(crossCache.scope, scope) || (deps.crossRegion?.()?.live ?? null) !== crossCache.live)) {
        crossCache = null;
      }
    } catch {
      sameCache = null;
      crossCache = null;
    }
  };

  const sync = (notifyOnSwap = false) => {
    if (closed || syncing) return;
    if (!hasAnyListeners()) {
      detachSession();
      detachLive();
      detachOuter();
      return;
    }
    syncing = true;
    let sessionInvalidated = false;
    let liveInvalidated = false;
    try {
      if (outerOffs.length === 0) {
        const nextOuter: Unsubscribe[] = [];
        try {
          for (const subscribe of deps.changes) {
            nextOuter.push(subscribe(() => {
              if (closed) return;
              pruneCaches();
              sync(false);
              emitAll(true);
            }));
          }
          outerOffs = nextOuter;
        } catch (error) {
          for (const off of nextOuter) {
            try { off(); } catch {}
          }
          throw error;
        }
      }

      if (!closed && hasAnyListeners()) {
        const nextSession = readSessionSafely();
        if (nextSession !== attachedSession) {
          if (attachedSession !== null) sessionInvalidated = true;
          detachSession();
          if (nextSession) {
            attachedSession = nextSession;
            const nextSessionOffs: Unsubscribe[] = [];
            try {
              nextSessionOffs.push(nextSession.lifecycle.onRuntimeChanged(() => {
                if (closed) return;
                pruneCaches();
                sync(false);
                emitAll(true);
              }));
              nextSessionOffs.push(nextSession.access.onReceivedChanged(() => {
                if (closed) return;
                pruneCaches();
                sync(false);
                emitAll(true);
              }));
              sessionOffs = nextSessionOffs;
            } catch {
              for (const off of nextSessionOffs) {
                try { off(); } catch {}
              }
              attachedSession = null;
            }
          }
        }
      }

      if (!closed && hasAnyListeners()) {
        const nextLive = readLiveSafely();
        if (nextLive !== attachedLive) {
          if (attachedLive !== null) liveInvalidated = true;
          detachLive();
          if (nextLive) {
            attachedLive = nextLive;
            try {
              liveOff = nextLive.onStateChanged(() => {
                if (closed) return;
                pruneCaches();
                sync(false);
                emitAll(false);
              });
            } catch {
              attachedLive = null;
              liveOff = null;
            }
          }
        }
      }
      if (sessionInvalidated || liveInvalidated) pruneCaches();
    } finally {
      syncing = false;
      if (closed || !hasAnyListeners()) {
        detachSession();
        detachLive();
        detachOuter();
      }
    }
    if (!closed && notifyOnSwap && (sessionInvalidated || liveInvalidated)) {
      emitAll(true);
    }
  };

  const subscribeTo = (set: Set<() => void>): ChangeSubscribe => listener => {
    if (closed) return () => {};
    set.add(listener);
    try {
      sync(false);
    } catch (error) {
      set.delete(listener);
      if (!hasAnyListeners()) {
        detachSession();
        detachLive();
        detachOuter();
      }
      throw error;
    }
    return () => {
      set.delete(listener);
      if (!hasAnyListeners()) {
        detachSession();
        detachLive();
        detachOuter();
      }
    };
  };

  const onInvalidated = subscribeTo(allListeners);
  const onNonLiveInvalidated = subscribeTo(nonLiveListeners);

  const activeScope = (): ActiveScopeSnapshot | null => {
    if (closed) return null;
    try {
      if (deps.writable() !== true || deps.held() === true) return null;
      const ownerScope = deps.ownerScope();
      const realm = deps.realm();
      if (!ownerScope || !realm) return null;
      const session = deps.session();
      const runtimeKey = session?.lifecycle.runtimeKey() ?? null;
      if (!session || !runtimeKey) return null;
      return {
        session,
        runtimeKey,
        ownerScope,
        realm,
        holdGeneration: deps.holdGeneration(),
      };
    } catch {
      return null;
    }
  };

  const matchesScope = (pinned: ActiveScopeSnapshot): boolean => {
    const current = activeScope();
    return current !== null && sameScope(current, pinned);
  };

  const sameRegion = (shareId: string): boolean => {
    sync(true);
    const scope = activeScope();
    if (!scope) return false;
    try {
      const rows = scope.session.access.receivedShares()?.list() ?? [];
      return isSameRegionShare(rows, shareId, scope.realm);
    } catch {
      return false;
    }
  };

  const shareDirectory = (): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null => {
    sync(true);
    const scope = activeScope();
    if (!scope) return null;
    const directory = scope.session.access.shareDirectory();
    if (!directory) return null;
    return {
      captureShareGuestAccess(shareId: string) {
        if (!matchesScope(scope)) throw unavailable();
        const access = directory.captureShareGuestAccess(shareId);
        return {
          ...access,
          assertCurrent() {
            if (!matchesScope(scope)) throw unavailable();
            access.assertCurrent();
          },
        };
      },
    };
  };

  const link = (): HostShareExecutorLink | null => {
    sync(true);
    const scope = activeScope();
    const deviceLink = scope ? deps.deviceLink() : null;
    if (!scope || !deviceLink) {
      sameCache = null;
      return null;
    }
    if (sameCache && sameCache.deviceLink === deviceLink && sameScope(sameCache.scope, scope)) {
      return sameCache.link;
    }
    const created = deviceLink.createShareExecutorLink();
    sameCache = { deviceLink, scope, link: created };
    return created;
  };

  const crossRegion = (): HostShareExecutorLink | null => {
    sync(true);
    const scope = activeScope();
    const live = scope ? deps.crossRegion?.()?.live ?? null : null;
    const createCross = deps.createCrossRegionLink;
    if (!scope || !live || !createCross) {
      crossCache = null;
      return null;
    }
    if (!crossCache || crossCache.live !== live || !sameScope(crossCache.scope, scope)) {
      const pinnedScope = scope;
      const pinnedLive = live;
      const isPinnedCurrent = () => matchesScope(pinnedScope) && deps.crossRegion?.()?.live === pinnedLive;
      const adapter = createCross({
        live: pinnedLive,
        current: isPinnedCurrent,
        assertWritable() {
          if (!isPinnedCurrent()) throw unavailable();
        },
        ownerScopeKey: () => JSON.stringify([pinnedScope.ownerScope, pinnedScope.runtimeKey]),
        holdGeneration: () => deps.holdGeneration(),
        isSameRegionShare: shareId => sameRegion(shareId),
        extraChanges: [onNonLiveInvalidated],
      });
      crossCache = { live: pinnedLive, scope: pinnedScope, adapter };
    }
    return crossCache.adapter.crossRegion();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    sameCache = null;
    crossCache = null;
    detachSession();
    detachLive();
    detachOuter();
    allListeners.clear();
    nonLiveListeners.clear();
  };

  return {
    writable: () => activeScope() !== null,
    shareDirectory,
    link,
    crossRegion,
    sameRegion,
    changes: [onInvalidated] as readonly ChangeSubscribe[],
    sync: () => sync(true),
    close,
  };
}
