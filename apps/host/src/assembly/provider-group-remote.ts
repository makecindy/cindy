import { AsyncLocalStorage } from 'node:async_hooks';
import { isProviderSharePeer, isSharedTaskPeer } from '@cindy/device-link';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import type { ProviderGroupRemoteHandler } from '../../../desktop/src/main/device-link/dispatch.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { hostSessionIdFor } from '../../../desktop/src/main/remote-agent/host/sessionIdentity.js';
import type { ProviderGroupOwnerScope } from '../../../desktop/src/main/provider-group/runtimeCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupConfig, ProviderGroupRebalanceSuggestion, ProviderGroupSessionGroup }
  from '../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupLinkedCommands } from '../agent/wave4/providerGroup/commandCore.js';
import type { HostReadBoundSubscriptionBelowReserve } from '../agent/wave4/providerGroup/boundReserveCore.js';
import {
  createProviderGroupInbound, type ProviderGroupInbound, type ProviderGroupInboundSources,
} from '../agent/wave4/providerGroup/inboundCore.js';

export const HOST_PROVIDER_GROUP_REMOTE_NOTES = {
  once: 'Host 设备链接只登记一次 provider-group:remote 处理器（这里的 handler），每个请求取属主运行时当前的 bundle；没有 bundle 时明确拒绝。',
  bundle: '每个 bundle 一份 D8 的入站处理器：写入、改道和只读命令走该 bundle 的 commandCore 收窄方法，ownerScope、远端存活探针和写权都取同一 bundle。换代时旧入站立即中止并等在途请求结束。',
  stale: '请求开始时记下 bundle 与 hold 代次；未提交持久化写入的请求以及所有 pick 新挑选在返回前遇到 bundle 更换、hold 代次变化、正被 hold 或关闭时一律报 stale；仅真正提交落盘的条件写、改道选择和 applied===true 的成员报量不因事后 hold、bundle 更换或关闭被改写成失败。',
  gaps: 'prepareContinuity 与 continuity 默认留空：留空时 continuity-* 明确拒绝，pick 照常返回只是不带续接信息；接入时通过可选 continuity 注入。pick 的快速策略绑定走本 bundle commandCore 的 bindFastPolicy，但不标 committed，避免无副作用绑定或中止后跳过末尾时效检查。',
  reserve: 'bound-reserve 交给属主装配的那一份 D2 订阅池读取：会话 id 先按控制端换成本机会话 id（hostSessionIdFor，与桌面 remoteRegistration 和 runHost 同一换法），不带原生会话 id；undefined 原样返回，由桌面处理器回空结果，成员按缓存的保留额度判断。没有注入时不接，bound-reserve 一律回空。',
  usage: '成员报量未注入 acceptReportedUsage 时在入站入口即以 UNSUPPORTED_CAPABILITY 拒绝（含分片首帧），不缓存分片、不记序号；注入实现必须遵守契约，在同一写队列内按控制端核序号，旧的或重复的报量返回 false 且不写盘（与 B9 的 providerSharePartyUsageCore.acceptReport 一致）；注入后仅在真正落盘（applied === true）时经 markCommitted 保留已提交回执语义，重复或旧序号无副作用调用与未落盘分片仍过末尾时效检查，断连与切属主照旧拒回。',
} as const;

export interface HostProviderGroupRemoteBundle {
  readonly command: { readonly inbound?: ProviderGroupLinkedCommands };
  readonly runtime: { ownerScope(): ProviderGroupOwnerScope | null; captureRemoteAccess(deviceId: string): () => boolean };
  readonly policy: { check(): void };
}

export interface HostProviderGroupRemoteSources {
  bundle(): HostProviderGroupRemoteBundle | null;
  localDeviceId(): string | null;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  isRemoteAllowed(providerId: string): boolean;
  readGroup(providerId: string): ProviderGroupConfig | null;
  acceptReportedUsage?: ProviderGroupInboundSources['acceptReportedUsage'];
  canAcceptReportedUsage?(): boolean;
  readBoundSubscriptionBelowReserve?: HostReadBoundSubscriptionBelowReserve;
  readLocalReservePercent: (providerId: string) => number;
  readonly continuity?: Pick<ProviderGroupInboundSources, 'prepareContinuity' | 'continuity' | 'runningTurns'>;
}

interface RemoteSource extends ProviderGroupRemoteHandler {
  close(): Promise<void>;
}

const log = createLogger('provider-group:remote');
const notReady = (): never => throwIpcError('PRECONDITION_FAILED', '[UNAVAILABLE] provider groups are not ready yet');
const stale = (): never => throwIpcError('PRECONDITION_FAILED', 'Provider group request is no longer current');

export function isSameAccountGroupController(controller: string): boolean {
  return !isProviderSharePeer(controller) && !isSharedTaskPeer(controller);
}

export function createHostProviderGroupRemote() {
  let source: RemoteSource | null = null;
  const handler: ProviderGroupRemoteHandler = {
    handle: async (controller, raw) => (source ?? notReady()).handle(controller, raw),
    decorateProviderList: async result => (source ? source.decorateProviderList(result) : result),
    sharedGroupSize: providerId => source?.sharedGroupSize(providerId) ?? null,
  };
  return {
    handler,
    attach(next: RemoteSource): () => Promise<void> {
      source = next;
      return () => {
        if (source === next) source = null;
        return next.close();
      };
    },
  };
}

function readBoundReserve(read: HostReadBoundSubscriptionBelowReserve) {
  return (controller: string, request: { providerId: string; sessionId: string; model: string; reservePercent: number }) =>
    read(request.providerId, hostSessionIdFor(controller, request.sessionId), request.model, request.reservePercent);
}

export function createHostProviderGroupRemoteSource(sources: HostProviderGroupRemoteSources): RemoteSource {
  let closed = false;
  let live: { bundle: HostProviderGroupRemoteBundle; inbound: ProviderGroupInbound; lifetime: AbortController } | null = null;
  const retiring = new Set<Promise<void>>();
  const callState = new AsyncLocalStorage<{ committed: boolean }>();

  function markCommitted<T>(work: Promise<T>, committed: (result: T) => boolean = () => true): Promise<T> {
    return work.then(result => {
      if (committed(result)) {
        const state = callState.getStore();
        if (state) state.committed = true;
      }
      return result;
    });
  }

  function retire(entry: NonNullable<typeof live>) {
    entry.lifetime.abort();
    const done = entry.inbound.close().finally(() => retiring.delete(done));
    retiring.add(done);
  }

  function inboundFor(bundle: HostProviderGroupRemoteBundle): ProviderGroupInbound {
    if (live?.bundle === bundle) return live.inbound;
    if (live) retire(live);
    live = null;
    const commands = bundle.command.inbound ?? notReady();
    const lifetime = new AbortController();
    const inbound = createProviderGroupInbound({
      lifetime: lifetime.signal,
      localDeviceId: () => sources.localDeviceId(),
      sameAccount: isSameAccountGroupController,
      captureController: controller => bundle.runtime.captureRemoteAccess(controller),
      readOwner: getActiveDataOwnerPushStamp,
      ownerKey: activeOwnerScopeKey,
      isBoundaryPending: isAppSessionBoundaryPending,
      isProfileHeld: () => sources.isProfileHeld(),
      holdGeneration: () => sources.holdGeneration(),
      assertWritable: () => { if (closed || sources.bundle() !== bundle) stale(); bundle.policy.check(); },
      isRemoteAllowed: providerId => sources.isRemoteAllowed(providerId),
      readGroup: providerId => sources.readGroup(providerId),
      scope: () => bundle.runtime.ownerScope(),
      now: () => Date.now(),
      ...(sources.acceptReportedUsage ? {
        get acceptReportedUsage() {
          if (sources.canAcceptReportedUsage && !sources.canAcceptReportedUsage()) return undefined;
          return (
            controller: string,
            report: Parameters<NonNullable<ProviderGroupInboundSources['acceptReportedUsage']>>[1],
            admit: () => void,
          ) => markCommitted(sources.acceptReportedUsage!(controller, report, admit), applied => applied === true);
        },
      } : {}),
      ...(sources.readBoundSubscriptionBelowReserve ? { readBoundReserve: readBoundReserve(sources.readBoundSubscriptionBelowReserve) } : {}),
      readLocalReservePercent: providerId => sources.readLocalReservePercent(providerId),
      ...(sources.continuity ?? {}),
      sessionGroup: async sessionId => await commands.read(null, { action: 'session-group', sessionId }) as ProviderGroupSessionGroup,
      rebalanceSuggestion: async sessionId =>
        await commands.read(null, { action: 'rebalance-suggestion', sessionId }) as ProviderGroupRebalanceSuggestion,
      executeRebalance: (link, command) => markCommitted(commands.rebalance(link, command)),
      bindFastPolicy: (input, link) => commands.bindFastPolicy(link, input),
      management: {
        read: (link, command) => commands.read(link, command),
        write: (link, command) => markCommitted(commands.conditionalWrite(link, command)),
      },
      warn: (code, detail) => log.warn(code, detail),
    });
    live = { bundle, inbound, lifetime };
    return inbound;
  }

  function current(): HostProviderGroupRemoteBundle {
    if (closed) notReady();
    return sources.bundle() ?? notReady();
  }

  return {
    async handle(controller, raw) {
      const bundle = current();
      const generation = sources.holdGeneration();
      const state = { committed: false };
      const result = await callState.run(state, () => inboundFor(bundle).handler.handle(controller, raw));
      if (!state.committed && (closed || sources.bundle() !== bundle || sources.holdGeneration() !== generation || sources.isProfileHeld())) stale();
      return result;
    },
    async decorateProviderList(result) {
      const bundle = closed ? null : sources.bundle();
      return bundle ? inboundFor(bundle).handler.decorateProviderList(result) : result;
    },
    sharedGroupSize(providerId) {
      const bundle = closed ? null : sources.bundle();
      return bundle ? inboundFor(bundle).handler.sharedGroupSize(providerId) : null;
    },
    async close() {
      closed = true;
      if (live) retire(live);
      live = null;
      await Promise.allSettled([...retiring]);
    },
  };
}
