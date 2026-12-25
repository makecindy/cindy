import { remoteAgentLinkError } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import type { HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { HostShareExecutorLink, ShareLinkTarget } from '../agent/wave4/providerShareExecutorLinkContract.js';
import {
  createProviderShareTaskExecutorCore, type ShareTaskRegionLink,
} from '../agent/wave4/providerShareTaskExecutorCore.js';

export const HOST_PROVIDER_SHARE_TASK_EXECUTOR_NOTES = {
  dormant: '分享任务执行器（来宾向属主申请执行电脑并完成交接），暂无生产导入者，不注册通道，不放开任何拒绝点。',
  port: '对齐 D4 交接核心的 reachable / handoff / release；handoff 末尾的 task 参数带 agentKind 与 model，由 D4 在准入时锁定。',
  authorization: '另提供只读的 authorization(sessionId, memberKey)，返回带 assertCurrent 的执行电脑凭据；出站据此连接执行电脑。',
  links: '建链、申请、撤回与能力查询都经发送口契约的带凭据目标。同区优先；跨区只留端口，未接时 reachable 返回 false。',
  renewal: '到 renewAt 带原执行电脑续租；失败在到期前退避重试，到期按 expired 结束。停止、撤权、换号、hold、dispose 时取消计时器。',
  release: '撤回名额时重新取当前授权；分享已不在、换号或 hold 时不写出，靠属主租约到期收回。撤回有超时。',
} as const;

export interface HostShareTaskExecutorDeps {
  writable(): boolean;
  shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
  link(): HostShareExecutorLink | null;
  sameRegion(shareId: string): boolean;
  crossRegion?(): ShareTaskRegionLink | null;
  restarting?(ownerPeer: string): boolean;
  wanted?(sessionId: string, memberKey: string): boolean;
  readonly changes?: readonly ((listener: () => void) => () => void)[];
  setTimer?(delayMs: number, fire: () => void): () => void;
  now?(): number;
  monotonic?(): number;
  readonly log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

function unavailable(): never {
  throw Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider access is unavailable on this computer'), {
    code: 'PROVIDER_SHARE_TASK_EXECUTOR_UNAVAILABLE',
  });
}

function assertTarget(target: ShareLinkTarget) {
  if (target.role === 'owner') target.access.assertCurrent();
  else target.grant.assertCurrent();
}

export function createHostShareTaskExecutor(deps: HostShareTaskExecutorDeps) {
  const live = () => (deps.writable() ? deps.link() : null) ?? unavailable();
  const invoke = async (target: ShareLinkTarget, args: unknown[], signal: AbortSignal): Promise<unknown> => {
    const link = live();
    const assert = () => {
      if (!deps.writable() || deps.link() !== link) unavailable();
      assertTarget(target);
    };
    assert();
    const reply = await link.send(target, args, {
      beforeDispatch: assert,
      preSend() {
        signal.throwIfAborted();
        assert();
      },
      cancelBeforeWrite: signal,
      onRequestWritten() {},
    });
    if (!reply.ok) throw remoteAgentLinkError(reply.error ?? {}, target.wirePeer);
    return reply.result;
  };
  return createProviderShareTaskExecutorCore({
    capture(shareId) {
      if (!deps.writable()) unavailable();
      const access = deps.shareDirectory()?.captureShareGuestAccess(shareId) ?? unavailable();
      const link = deps.link() ?? unavailable();
      return {
        shareId: access.shareId,
        memberId: access.memberId,
        hostDeviceId: access.hostDeviceId,
        accessEpoch: access.accessEpoch,
        assertCurrent() {
          access.assertCurrent();
          if (!deps.writable() || deps.link() !== link) unavailable();
        },
      };
    },
    connectionStamp: peer => deps.link()?.connectionStamp(peer) ?? null,
    sameRegion: shareId => deps.sameRegion(shareId),
    connect: (target, signal) => {
      const link = live();
      assertTarget(target);
      return link.connect(target, signal);
    },
    allocate: (target, request, signal) => invoke(target, [request], signal),
    release: async (target, request, signal) => { await invoke(target, [request], signal); },
    caps: (target, signal) => invoke(target, [{ op: 'caps' }], signal),
    crossRegion: () => (deps.writable() ? deps.crossRegion?.() : null) ?? null,
    onInvalidated(listener) {
      const offs = (deps.changes ?? []).map(subscribe => subscribe(listener));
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
