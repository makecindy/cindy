/**
 * usePeerLinks —— 远程连接拓扑的本机快照(握手状态 / 路径 / 往返 / 最近业务收发)。
 * ---------------------------------------------------------------------------
 * 结构变化(握手 / 连通 / 断开 / 直连↔中转)由主进程 push 全量快照;往返和业务收发没有事件钩子
 * (每条消息都推会太吵),页面可见时每 2 秒拉一次:消息开始走后两秒内线上就动起来,
 * 停下后几秒内静止(窗口见 topologyModel.FLOW_WINDOW_MS)。只读本机内存,不发任何帧。
 * 页面不在时不拉、不订阅。每份快照记下取到的时刻(takenAt);takenAt > 0 表示第一份快照已到,
 * 拓扑据此判断打开页面后的首批数据是否到齐(到齐前不做位置过渡和动效)。
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const POLL_MS = 2_000;

export interface PeerLinksState extends DeviceLinkPeerLinksSnapshot {
  /** 取到这份快照的时刻(渲染进程时钟);空快照为 0 */
  takenAt: number;
}

const EMPTY: PeerLinksState = { links: [], relayRttMs: null, takenAt: 0 };

let peerLinksCacheByApi = new WeakMap<object, { owner: DataOwnerGeneration; snapshot: PeerLinksState }>();
subscribeDataOwnerGeneration(() => {
  peerLinksCacheByApi = new WeakMap<object, { owner: DataOwnerGeneration; snapshot: PeerLinksState }>();
});

function readCachedPeerLinks(api: object | undefined): PeerLinksState | null {
  if (!api) return null;
  const cached = peerLinksCacheByApi.get(api);
  return cached && isDataOwnerGenerationCurrent(cached.owner) ? cached.snapshot : null;
}

export function usePeerLinks(active: boolean): PeerLinksState {
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const [snapshot, setSnapshot] = useState<PeerLinksState>(() => {
    const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
    return readCachedPeerLinks(api) ?? EMPTY;
  });

  useEffect(() => {
    const api = window.electronAPI?.deviceLink;
    if (!api?.getPeerLinks) {
      setSnapshot(EMPTY);
      return undefined;
    }
    const cached = readCachedPeerLinks(api);
    if (!active) {
      // 关闭弹窗 / 离开页面时停止轮询与订阅；同账号保留缓存，换代后立即清回空快照。
      if (!cached) setSnapshot(EMPTY);
      return undefined;
    }
    setSnapshot(cached ?? EMPTY);
    let alive = true;
    let pushedRevision = 0;
    const commit = (next: DeviceLinkPeerLinksSnapshot) => {
      if (!alive || !isDataOwnerGenerationCurrent(owner)) return;
      const stamped: PeerLinksState = { ...next, takenAt: Date.now() };
      peerLinksCacheByApi.set(api, { owner, snapshot: stamped });
      setSnapshot(stamped);
    };
    const pull = () => {
      if (document.visibilityState !== 'visible') return;
      const revision = pushedRevision;
      api.getPeerLinks().then(
        (next) => { if (revision === pushedRevision) commit(next); },
        () => undefined, // 瞬时失败保留上一份;结构变化会再推一次
      );
    };
    const off = api.onPeerLinksChanged?.((next) => {
      pushedRevision += 1;
      commit(next);
    });
    pull();
    const timer = setInterval(pull, POLL_MS);
    return () => {
      alive = false;
      off?.();
      clearInterval(timer);
    };
  }, [active, owner]);

  return snapshot;
}
