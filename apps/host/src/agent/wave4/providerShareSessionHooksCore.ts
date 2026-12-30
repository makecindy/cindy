import { PROVIDER_GROUP_REMOTE_CHANNEL, type ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareWatchedSnapshot } from '../../../../desktop/src/main/device-link/providerShareHost.js';
import type { ProviderGroupRemoteInvoke } from '../../../../desktop/src/main/provider-group/remoteClient.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderManagementReply, ProviderManagementRequest } from '../../../../desktop/src/shared/providerManagement.js';
import type { ProviderShareOwnerState } from '../../../../desktop/src/shared/providerShare.js';

export const PROVIDER_SHARE_SESSION_HOOKS_CORE_NOTES = {
  slot: '同一时刻只挂一个分享会话。挂接中途失败时按相反顺序撤掉已挂的部分，可以重新挂接；摘除时先让取用口读不到会话，再按相反顺序撤订阅，重复摘除无副作用，也不会摘掉后来挂上的会话。',
  crossRegion: '跨区实例在会话挂接之前就要建好，它在账号边界上的订阅由这里代收，归随后挂接的那个会话，摘除时一并撤掉；建了却没挂接的，在下一次打开或关闭时撤掉。跨区核心自己有一处订阅不撤，直接把账号边界交给它，每开一个会话就会多留一个监听。',
  watchedReader: '关注请求的读取不沿用建链那一刻登记的读取函数：它钉住了当时的连接，对方电脑断开重连后会一直失败。这里每次读取都重新取当前连接、对端授权和会话，真正发出前再核一次：对方重连后照常继续，撤权、hold、换属主或会话摘除后不发出。返回后的复核由关注核心负责，晚到的结果不采用。',
  sameRegion: '同区读取只认已收名单里唯一一条在用、且属主就在本账号所在区的分享。名单读不到、同一编号有两条、已暂停或属主在另一区，都不算同区；跨区停止或失权后，分享从跨区名单里消失，也不会因此变成同区。',
  groupOwner: '通知器按对象身份判断分组属主有没有换。调用方每次可以给新包装，只要属主身份对象不变，这里就始终交出同一个对象；换了属主就是另一个对象，旧属主的写入不会通知到新属主，也不会再送给旧属主。',
} as const;

type Unsubscribe = () => void;
type Check = () => void;
type Subscribe = (listener: () => void) => Unsubscribe;

export function createShareSessionSlot<C extends object, S>(onReleaseError: (error: unknown) => void) {
  let active: { command: C; state: S; release(): void } | null = null;
  let closed = false;
  function assertOpen(): void {
    if (closed) throwIpcError('PRECONDITION_FAILED', 'Provider share session hooks are closed');
  }
  return {
    assertOpen,
    current: (): { command: C; state: S } | null => active,
    attach(command: C, open: (hold: (release: Unsubscribe) => void) => S): Unsubscribe {
      assertOpen();
      if (active) throwIpcError('PRECONDITION_FAILED', 'A provider share session is already attached');
      const held: Unsubscribe[] = [];
      const release = () => {
        for (const off of held.splice(0).reverse()) {
          try { off(); } catch (error) { onReleaseError(error); }
        }
      };
      let state: S;
      try {
        state = open(off => { held.push(off); });
      } catch (error) {
        release();
        throw error;
      }
      const entry = active = { command, state, release };
      return () => {
        if (active === entry) active = null;
        release();
      };
    },
    close(): void {
      closed = true;
      const entry = active;
      active = null;
      entry?.release();
    },
  };
}

export function collectSubscriptions(subscribe: Subscribe, onReleaseError: (error: unknown) => void) {
  const held = new Set<Unsubscribe>();
  let released = false;
  return {
    subscribe(listener: () => void): Unsubscribe {
      if (released) return () => {};
      const off = subscribe(listener);
      const release = () => { if (held.delete(release)) off(); };
      held.add(release);
      return release;
    },
    release(): void {
      released = true;
      for (const off of [...held]) {
        try { off(); } catch (error) { onReleaseError(error); }
      }
    },
  };
}

export interface WatchedShareReaderPorts {
  link(): { invokeRemote: ProviderGroupRemoteInvoke; invokeBackground?: ProviderGroupRemoteInvoke } | null;
  capturePeer(hostDeviceId: string): Check | null;
  captureSession(): Check;
}

const OWNED_SHARES_REQUEST: ProviderManagementRequest = { action: 'manage-share', command: { action: 'owned', range: '7d' } };

export function createWatchedShareReader(ports: WatchedShareReaderPorts) {
  return async (hostDeviceId: string): Promise<readonly ProviderShareWatchedSnapshot[]> => {
    const session = ports.captureSession();
    const link = ports.link() ?? throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Device link is not ready');
    const peer = ports.capturePeer(hostDeviceId) ?? throwIpcError('PERMISSION_DENIED', 'The managing computer is not reachable');
    const invoke = link.invokeBackground ?? link.invokeRemote;
    const response = await invoke(hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [structuredClone(OWNED_SHARES_REQUEST)], {
      preSend() { session(); peer(); },
    });
    if (!response.ok) throwIpcError('DEVICE_LINK_UNAVAILABLE', 'The managing computer refused the provider share snapshot');
    const snapshot = (response.result as Partial<ProviderManagementReply> | null)?.result as Partial<ProviderShareOwnerState> | null | undefined;
    if (!snapshot?.ready || !Array.isArray(snapshot.shares)) {
      throwIpcError('PRECONDITION_FAILED', 'Provider share snapshot is not available on the managing computer');
    }
    return snapshot.shares;
  };
}

export function isSameRegionShare(rows: readonly ProviderShareReceived[], shareId: string, realm: 'cn' | 'global'): boolean {
  const matches = rows.filter(row => row.shareId === shareId);
  return matches.length === 1 && matches[0]!.status === 'active' && matches[0]!.owner.region === realm;
}

export interface ShareGroupOwner {
  readonly identity: object;
  notifyFastPolicyChanged(): Promise<unknown>;
}

export interface StableShareGroupOwner {
  readonly command: { notifyFastPolicyChanged(): Promise<unknown> };
}

export function createStableShareGroupOwner(read: () => ShareGroupOwner | null): () => StableShareGroupOwner | null {
  const handles = new WeakMap<object, StableShareGroupOwner>();
  return () => {
    const owner = read();
    if (!owner) return null;
    let handle = handles.get(owner.identity);
    if (!handle) {
      handle = { command: { notifyFastPolicyChanged: () => owner.notifyFastPolicyChanged() } };
      handles.set(owner.identity, handle);
    }
    return handle;
  };
}
