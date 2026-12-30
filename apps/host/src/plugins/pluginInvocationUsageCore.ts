import type { PluginCallKind, PluginUsageSource } from '@cindy/plugin-protocol';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { InvocationSource, PluginInvocationObserver } from '../../../desktop/src/main/plugin-usage/invocations.js';
import type { PluginUsageReporting } from '../../../desktop/src/main/plugin-usage/reportingCore.js';
import { PluginUsageService } from '../../../desktop/src/main/plugin-usage/service.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type {
  PluginUsageEntryKind, PluginUsageHandle, PluginUsageIdentity, PluginUsageOutcome,
} from '../../../desktop/src/shared/pluginUsage.js';
import type { HostPluginInvocationTarget } from './pluginInvocationLedgerCore.js';

export const HOST_PLUGIN_INVOCATION_USAGE_NOTES = {
  service: '复用桌面 PluginUsageService 写本机用量表：每个绑定键（属主、属主代次、库纪元和写权保持代次）用一个服务，键变了就关掉旧的、换新的。服务的 isCurrent 同时要求写权仍在，所以绑定、受理和结算在送进库之前都会再核一次属主和写权。',
  queue: '首次绑定是异步的。绑定完成前的受理和结算先排队；目标变了或绑定失败，整队丢弃，不补记。',
  target: '每次写入前再核对插件仍是同一批准修订；改批准、停用或下线后，排队和后续的用量都不再写。',
  reporting: '上报与桌面同一条路：服务带上 reporting，用量只走服务里的内存十分钟桶，不回读本机用量表。工具调用和执行在受理时取上报准入（排队的在入队时取），写库成功且准入未变才入桶；工具调用还等结果，按桌面规则记失败数。准入跟着服务走：绑定键变了、写权没了或服务关了，准入就是空，未发的桶丢弃，不补发。hold（经 invalidateReporting）和关闭会立刻中止在途请求；没有 hold 的丢写权只在请求每一跳前后的复核里生效，在途请求的回包作废，桶照样丢弃。',
  recorded: 'plugin43 的 view 与控制点自己在同步事务里写表，写成后立刻 reportRecorded：只入桶、不再写表，同一个服务、同一份桶。要求插件仍是同一批准修订，绑定当前且有写权，否则不入桶。',
  invalidate: 'invalidateReporting 给 hold 用：运行时暂停插件时主动让当前服务的上报失效，在途请求立即中止、未发的桶丢弃。sessionInvalidated 与桌面 onAppSessionInvalidated 同一个时机：会话边界一开始就作废当前服务的上报，关闭时退订。',
} as const;

export interface HostPluginInvocationUsageBinding {
  readonly key: string;
  readonly client: DbClient;
}

export interface HostPluginInvocationUsagePorts {
  binding(): HostPluginInvocationUsageBinding | null;
  writable(): boolean;
  identity(ghost: InstalledGhost): PluginUsageIdentity | null;
  stillTarget(pluginId: string, revision: string): boolean;
  reporting?(): PluginUsageReporting | null;
  sessionInvalidated?(listener: () => void): () => void;
  deviceName: string;
  warn(): void;
}

export interface HostPluginInvocationUsage {
  observe(pluginId: string, target: HostPluginInvocationTarget, source: InvocationSource,
    resolvedAtAcceptance?: boolean): PluginInvocationObserver | null;
  reportFunctional(pluginId: string, target: HostPluginInvocationTarget, kind: PluginCallKind, origin?: PluginUsageSource): void;
  flushOnExit(): Promise<void>;
  reportRecorded(pluginId: string, identity: PluginUsageIdentity, subjectId: string, kind: PluginUsageEntryKind, source: PluginUsageSource): void;
  invalidateReporting(): void;
  close(): Promise<void>;
}

type Queued =
  | { kind: 'accepted'; callId: string; eventKind: PluginUsageEntryKind; at: number; admission: number | null }
  | { kind: 'settled'; callId: string; outcome: PluginUsageOutcome };

export function createHostPluginInvocationUsage(ports: HostPluginInvocationUsagePorts): HostPluginInvocationUsage {
  let active: { key: string; service: PluginUsageService } | null = null;
  let closed = false;
  const retired = new Set<Promise<void>>();
  const unsubscribe = ports.sessionInvalidated?.(() => { active?.service.invalidateReporting(); }) ?? (() => {});
  const retire = (service: PluginUsageService) => {
    const closing = service.close().catch(() => undefined);
    retired.add(closing);
    void closing.finally(() => retired.delete(closing));
  };
  const serviceFor = () => {
    if (closed) return null;
    const binding = ports.binding();
    if (!binding || !ports.writable()) return null;
    if (active?.key === binding.key) return active.service;
    if (active) retire(active.service);
    const { key } = binding;
    let reporting: PluginUsageReporting | null = null;
    try { reporting = ports.reporting?.() ?? null; } catch { }
    const service = new PluginUsageService({
      client: binding.client,
      deviceName: ports.deviceName,
      warn: ports.warn,
      isCurrent: () => !closed && ports.binding()?.key === key && ports.writable(),
      ...(reporting ? { reporting } : {}),
    });
    active = { key, service };
    return service;
  };
  const isActive = (service: PluginUsageService) =>
    !closed && active?.service === service && ports.binding()?.key === active.key && ports.writable();
  const record = (
    service: PluginUsageService, handle: PluginUsageHandle, source: InvocationSource, check: () => void, event: Queued,
    resolvedAtAcceptance = false,
  ) => {
    const marketOnly = source.marketOnly === true || source.parentId !== undefined;
    if (event.kind === 'accepted') {
      if (marketOnly) {
        if (event.admission === null) return;
        if (!resolvedAtAcceptance || source.parentId === undefined) check();
        return service.reportFunctionalCall(handle, event.admission, event.at, event.eventKind,
          source.origin ?? 'unspecified', source.purpose, event.callId);
      }
      service.accept(handle, event.callId, source.operation ?? event.eventKind, source.sessionId ?? null, event.at,
        event.eventKind, event.admission, source.origin, event.eventKind === 'tool', check, source.purpose);
    } else {
      check();
      service.settle(handle, event.callId, event.outcome, marketOnly);
    }
  };
  const sameHandle = (service: PluginUsageService, pluginId: string, revision: string, handle: PluginUsageHandle) => {
    const current = service.captureBound(pluginId, revision);
    return current?.subjectId === handle.subjectId && current.historyGeneration === handle.historyGeneration;
  };
  return {
    observe(pluginId, target, source, resolvedAtAcceptance) {
      const service = serviceFor();
      if (!service) return null;
      const { revision } = target;
      const check = () => {
        if (!ports.stillTarget(pluginId, revision)) throw new Error('[HOST_NOT_READY] Plugin usage target changed');
      };
      const existing = service.captureBound(pluginId, revision);
      if (existing) {
        return {
          isCurrent: () => sameHandle(service, pluginId, revision, existing),
          accepted: (callId, eventKind, at) => {
            try {
              record(service, existing, source, check,
                { kind: 'accepted', callId, eventKind, at, admission: service.captureReporting() }, resolvedAtAcceptance);
            } catch { }
          },
          settled: (callId, outcome) => {
            try { record(service, existing, source, check, { kind: 'settled', callId, outcome }); } catch { }
          },
        };
      }
      const queued: Queued[] = [];
      let handle: PluginUsageHandle | null = null;
      let failed = false;
      const drop = () => { failed = true; queued.length = 0; };
      const flush = () => {
        if (!handle) return;
        for (const event of queued.splice(0)) {
          try { record(service, handle, source, check, event); } catch { }
        }
      };
      void (async () => {
        check();
        const identity = ports.identity(target.ghost);
        if (!identity || identity.revision !== revision) return drop();
        const bound = await service.ensure(identity, check);
        if (!bound) return drop();
        handle = bound;
        flush();
      })().catch(drop);
      return {
        isCurrent: () => {
          if (handle) return sameHandle(service, pluginId, revision, handle);
          return isActive(service) && ports.stillTarget(pluginId, revision);
        },
        accepted: (callId, eventKind, at) => {
          if (failed) return;
          queued.push({ kind: 'accepted', callId, eventKind, at, admission: service.captureReporting() });
          flush();
        },
        settled: (callId, outcome) => {
          if (failed) return;
          queued.push({ kind: 'settled', callId, outcome });
          flush();
        },
      };
    },
    reportFunctional(pluginId, target, kind, origin = 'unspecified') {
      const service = serviceFor();
      const admission = service?.captureReporting();
      if (!service || admission == null) return;
      const { revision } = target;
      const at = Date.now();
      const send = (handle: PluginUsageHandle | null) => {
        if (handle && isActive(service) && ports.stillTarget(pluginId, revision))
          service.reportFunctionalCall(handle, admission, at, kind, origin);
      };
      const handle = service.captureBound(pluginId, revision);
      if (handle) return send(handle);
      const identity = ports.identity(target.ghost);
      if (!identity?.releaseId || identity.revision !== revision) return;
      void service.ensure(identity, () => {
        if (!ports.stillTarget(pluginId, revision)) throw new Error('[HOST_NOT_READY] Plugin usage target changed');
      }).then(send).catch(() => undefined);
    },
    async flushOnExit() {
      if (active && isActive(active.service)) await active.service.close(2_000, true);
    },
    reportRecorded(pluginId, identity, subjectId, kind, source) {
      try {
        const service = serviceFor();
        if (!service || !isActive(service) || identity.ghostId !== pluginId || !ports.stillTarget(pluginId, identity.revision)) return;
        service.reportAccepted(subjectId, identity, Date.now(), kind, source);
      } catch { }
    },
    invalidateReporting() {
      active?.service.invalidateReporting();
    },
    async close() {
      closed = true;
      unsubscribe();
      if (active) retire(active.service);
      active = null;
      await Promise.allSettled([...retired]);
    },
  };
}
