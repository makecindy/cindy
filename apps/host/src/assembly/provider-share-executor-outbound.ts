import { randomUUID } from 'node:crypto';
import { parseProviderSharePeer } from '@cindy/device-link';
import type { HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { HostShareExecutorLink } from '../agent/wave4/providerShareExecutorLinkContract.js';
import {
  createProviderShareGuestOutboundCore, type ProviderShareGuestOutbound,
} from '../agent/wave4/providerShareGuestOutboundCore.js';
import { createHostShareTaskExecutor } from './provider-share-task-executor.js';

export const HOST_PROVIDER_SHARE_EXECUTOR_OUTBOUND_NOTES = {
  dormant: '分享对话改连实际执行电脑的装配，暂无生产导入者，不注册通道，不放开任何拒绝点。',
  target: '出站在开局前读取执行器的当前授权，只连授权里的执行电脑；没有有效授权就拒绝，不退回属主本机。属主分配的就是自己，或明确答复不另派电脑时，授权里的执行电脑就是属主那台。',
  checks: '执行电脑凭据的 assertCurrent 进入 beforeDispatch、每次 preSend 和回包复核；原地续租时凭据跟随租约继续有效，链路重建即作废。',
  renewal: '只有会话还在跑时才续租；授权结束（到期、换机、撤权）时出站按对应原因结束这一轮。',
  region: '同一授权的建链、连接戳、发送和断链通知统一按区选择：同区取同区发送口，跨区取跨区发送口；跨区端口缺失时拒绝，不回退同区。',
} as const;

export interface HostShareExecutorOutboundDeps {
  writable(): boolean;
  shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
  link(): HostShareExecutorLink | null;
  sameRegion(shareId: string): boolean;
  crossRegion?(): HostShareExecutorLink | null;
  restarting?(ownerPeer: string): boolean;
  readonly changes: readonly ((listener: () => void) => () => void)[];
  setTimer?(delayMs: number, fire: () => void): () => void;
  now?(): number;
  monotonic?(): number;
  newId?(): string;
  readonly log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

type LinkRegion = 'same' | 'cross';

function unavailable(): never {
  throw Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider access is unavailable on this computer'), {
    code: 'PROVIDER_SHARE_OUTBOUND_UNAVAILABLE',
  });
}

function createPeerClosedHub() {
  const listeners = new Set<() => void>();
  const latest = new Map<LinkRegion, HostShareExecutorLink>();
  const watched = new Map<LinkRegion, { link: HostShareExecutorLink; off: () => void }>();
  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { }
    }
  };
  const detach = (region: LinkRegion) => {
    const entry = watched.get(region);
    if (!entry) return;
    watched.delete(region);
    try { entry.off(); } catch { }
  };
  const bind = (region: LinkRegion, link: HostShareExecutorLink) => {
    if (watched.get(region)?.link === link) return;
    detach(region);
    const off = link.onPeerClosed(() => notify());
    watched.set(region, { link, off });
  };
  const watch = (region: LinkRegion, link: HostShareExecutorLink | null) => {
    if (!link) {
      latest.delete(region);
      detach(region);
      return;
    }
    latest.set(region, link);
    if (listeners.size > 0) bind(region, link);
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    for (const [region, link] of latest) bind(region, link);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        detach('same');
        detach('cross');
        latest.clear();
      }
    };
  };
  return { watch, subscribe };
}

export function createHostShareExecutorOutbound(deps: HostShareExecutorOutboundDeps) {
  let outbound: ProviderShareGuestOutbound | null = null;
  const peerClosed = createPeerClosedHub();
  const linkForRegion = (same: boolean): HostShareExecutorLink | null => {
    if (!deps.writable()) return null;
    const link = same ? deps.link() : deps.crossRegion?.() ?? null;
    if (link) peerClosed.watch(same ? 'same' : 'cross', link);
    return link;
  };
  const selectLink = (shareId: string): { same: boolean; link: HostShareExecutorLink } => {
    if (!deps.writable()) unavailable();
    const same = deps.sameRegion(shareId);
    const link = linkForRegion(same) ?? unavailable();
    return { same, link };
  };
  const executor = createHostShareTaskExecutor({
    writable: deps.writable,
    shareDirectory: deps.shareDirectory,
    link: deps.link,
    sameRegion: deps.sameRegion,
    ...(deps.crossRegion ? { crossRegion: deps.crossRegion } : {}),
    ...(deps.restarting ? { restarting: deps.restarting } : {}),
    wanted: (sessionId, memberKey) => outbound?.active(sessionId, memberKey) ?? false,
    changes: deps.changes,
    ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.monotonic ? { monotonic: deps.monotonic } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  });
  outbound = createProviderShareGuestOutboundCore({
    current: () => deps.writable(),
    capture(shareId) {
      const { same, link } = selectLink(shareId);
      const access = deps.shareDirectory()?.captureShareGuestAccess(shareId) ?? unavailable();
      return {
        shareId: access.shareId,
        memberId: access.memberId,
        hostDeviceId: access.hostDeviceId,
        accessEpoch: access.accessEpoch,
        assertCurrent() {
          access.assertCurrent();
          if (!deps.writable() || deps.sameRegion(shareId) !== same || linkForRegion(same) !== link) unavailable();
        },
      };
    },
    connectionStamp(wirePeer) {
      const shareId = parseProviderSharePeer(wirePeer)?.shareId;
      if (!shareId || !deps.writable()) return null;
      try {
        return linkForRegion(deps.sameRegion(shareId))?.connectionStamp(wirePeer) ?? null;
      } catch {
        return null;
      }
    },
    send: () => Promise.reject(unavailable()),
    executor: {
      authorization: (sessionId, memberKey) => executor.authorization(sessionId, memberKey),
      async send(target, args, options) {
        const { same, link } = selectLink(target.shareId);
        const assert = () => {
          if (!deps.writable() || deps.sameRegion(target.shareId) !== same || linkForRegion(same) !== link) unavailable();
          target.grant.assertCurrent();
        };
        assert();
        return link.send(target, args, {
          beforeDispatch() {
            assert();
            options.beforeDispatch();
          },
          preSend() {
            assert();
            options.preSend();
          },
          cancelBeforeWrite: options.cancelBeforeWrite,
          onRequestWritten: options.onRequestWritten,
        });
      },
    },
    onInvalidated(listener) {
      const offs = [
        ...deps.changes.map(subscribe => subscribe(listener)),
        peerClosed.subscribe(listener),
        executor.onEnded(() => listener()),
      ];
      return () => {
        for (const off of offs) {
          try { off(); } catch { }
        }
      };
    },
    newId: deps.newId ?? randomUUID,
    ...(deps.log ? { log: deps.log } : {}),
  });
  const conversation = outbound;
  return {
    executor,
    outbound: conversation,
    async dispose() {
      conversation.dispose();
      await executor.dispose();
    },
  };
}
