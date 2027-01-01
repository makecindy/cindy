import { remoteAgentLinkError } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import type { HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { HostShareExecutorLink, ShareLinkTarget } from '../agent/wave4/providerShareExecutorLinkContract.js';
import { createProviderShareTaskExecutorCore } from '../agent/wave4/providerShareTaskExecutorCore.js';

export const HOST_PROVIDER_SHARE_TASK_EXECUTOR_NOTES = {
  dormant: '分享任务执行器（来宾向属主申请执行电脑并完成交接），暂无生产导入者，不注册通道，不放开任何拒绝点。',
  port: '对齐 D4 交接核心的 reachable / handoff / release；handoff 末尾的 task 参数带 agentKind 与 model，由 D4 在准入时锁定。',
  authorization: '另提供只读的 authorization(sessionId, memberKey)，返回带 assertCurrent 的执行电脑凭据；出站据此连接执行电脑。',
  owner: '属主对申请明确答复 null，表示不另派电脑、就在它自己那台上跑：记下带 runsOnOwner 的授权，没有名额，也就没有到期、续租和撤回，靠分享访问与属主连接戳作废。报错、超时或答复看不懂都不算，照旧按失败处理；已经指定了电脑的申请答复 null 也按失败处理，不换地方跑。',
  links: '建链、连接戳、申请、撤回、能力查询与断链通知均按分享所在区选择同一套 HostShareExecutorLink；跨区端口缺失时拒绝，不回退同区。',
  renewal: '到 renewAt 带原执行电脑续租；失败在到期前退避重试，到期按 expired 结束。停止、撤权、换号、hold、dispose 时取消计时器。',
  history: '交接时会话已有原生会话 id、又没有能沿用的租约，就先向属主发 direct-locate，再指定查到的那台申请；属主明确答复 null 表示历史不在别的电脑上，直接用属主那台，不再申请；版本太旧或给了别的电脑都拒绝。凭据上的 historyChecked 表示交接时核实过历史：当时没有历史，或属主查到的就是这台（包括属主自己那台）；之后在这份授权下出现的原生会话 id 都在这台电脑上，所以清空、恢复失败后重开都不用重新申请。调用方没有声明 nativeSessionId 时没有这个标记。沿用租约重新申请时，写出前会话变了就不写，原租约留给调用方撤回。',
  release: '撤回名额时重新取当前授权；分享已不在、换号、切区或 hold 时不写出，靠属主租约到期收回。撤回有超时。',
} as const;

export interface HostShareTaskExecutorDeps {
  writable(): boolean;
  shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
  link(): HostShareExecutorLink | null;
  sameRegion(shareId: string): boolean;
  crossRegion?(): HostShareExecutorLink | null;
  restarting?(ownerPeer: string): boolean;
  wanted?(sessionId: string, memberKey: string): boolean;
  readonly changes?: readonly ((listener: () => void) => () => void)[];
  setTimer?(delayMs: number, fire: () => void): () => void;
  now?(): number;
  monotonic?(): number;
  readonly log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

type LinkRegion = 'same' | 'cross';

function unavailable(): never {
  throw Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider access is unavailable on this computer'), {
    code: 'PROVIDER_SHARE_TASK_EXECUTOR_UNAVAILABLE',
  });
}

function assertTarget(target: ShareLinkTarget) {
  if (target.role === 'owner') target.access.assertCurrent();
  else target.grant.assertCurrent();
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

export function createHostShareTaskExecutor(deps: HostShareTaskExecutorDeps) {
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
  const invoke = async (target: ShareLinkTarget, args: unknown[], signal: AbortSignal, beforeWrite?: () => void): Promise<unknown> => {
    const { same, link } = selectLink(target.shareId);
    const assert = () => {
      if (!deps.writable() || deps.sameRegion(target.shareId) !== same || linkForRegion(same) !== link) unavailable();
      assertTarget(target);
    };
    assert();
    const reply = await link.send(target, args, {
      beforeDispatch: assert,
      preSend() {
        signal.throwIfAborted();
        assert();
        beforeWrite?.();
      },
      cancelBeforeWrite: signal,
      onRequestWritten() {},
    });
    if (!reply.ok) throw remoteAgentLinkError(reply.error ?? {}, target.wirePeer);
    return reply.result;
  };
  return createProviderShareTaskExecutorCore({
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
    connectionStamp: peer => linkForRegion(true)?.connectionStamp(peer) ?? null,
    sameRegion: shareId => deps.sameRegion(shareId),
    connect: (target, signal) => {
      if (!deps.writable() || !deps.sameRegion(target.shareId)) unavailable();
      const link = linkForRegion(true) ?? unavailable();
      assertTarget(target);
      return link.connect(target, signal);
    },
    locate: (target, request, signal, beforeWrite) => invoke(target, [request], signal, beforeWrite),
    allocate: (target, request, signal, beforeWrite) => invoke(target, [request], signal, beforeWrite),
    release: async (target, request, signal) => { await invoke(target, [request], signal); },
    caps: (target, signal) => invoke(target, [{ op: 'caps' }], signal),
    crossRegion() {
      const link = linkForRegion(false);
      if (!link) return null;
      return {
        connectionStamp: peer => (deps.writable() && linkForRegion(false) === link ? link.connectionStamp(peer) : null),
        connect: (target, signal) => {
          if (!deps.writable() || deps.sameRegion(target.shareId) || linkForRegion(false) !== link) unavailable();
          assertTarget(target);
          return link.connect(target, signal);
        },
      };
    },
    onInvalidated(listener) {
      const offs = [
        ...(deps.changes ?? []).map(subscribe => subscribe(listener)),
        peerClosed.subscribe(listener),
      ];
      return () => {
        for (const off of offs) {
          try { off(); } catch { }
        }
      };
    },
    ...(deps.restarting ? { restarting: deps.restarting } : {}),
    ...(deps.wanted ? { wanted: deps.wanted } : {}),
    ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.monotonic ? { monotonic: deps.monotonic } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  });
}
