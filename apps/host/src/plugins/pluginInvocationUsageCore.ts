import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { InvocationSource, PluginInvocationObserver } from '../../../desktop/src/main/plugin-usage/invocations.js';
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
  reporting: '桌面的用量上报只走内存里的十分钟桶，不回读本机用量表，表里的行一律标成不上报。Host 建服务时不传上报、受理时也不给上报准入，所以 Host 写下的用量只留在本机表里：不会上报，也不会和桌面重复上报。补上报另开一包。',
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
  deviceName: string;
  warn(): void;
}

export interface HostPluginInvocationUsage {
  observe(pluginId: string, target: HostPluginInvocationTarget, source: InvocationSource): PluginInvocationObserver | null;
  close(): Promise<void>;
}

type Queued =
  | { kind: 'accepted'; callId: string; eventKind: PluginUsageEntryKind; at: number }
  | { kind: 'settled'; callId: string; outcome: PluginUsageOutcome };

export function createHostPluginInvocationUsage(ports: HostPluginInvocationUsagePorts): HostPluginInvocationUsage {
  let active: { key: string; service: PluginUsageService } | null = null;
  let closed = false;
  const retired = new Set<Promise<void>>();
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
    const service = new PluginUsageService({
      client: binding.client,
      deviceName: ports.deviceName,
      warn: ports.warn,
      isCurrent: () => !closed && ports.binding()?.key === key && ports.writable(),
    });
    active = { key, service };
    return service;
  };
  const isActive = (service: PluginUsageService) =>
    !closed && active?.service === service && ports.binding()?.key === active.key && ports.writable();
  const record = (
    service: PluginUsageService, handle: PluginUsageHandle, source: InvocationSource, check: () => void, event: Queued,
  ) => {
    if (event.kind === 'accepted') {
      service.accept(handle, event.callId, source.operation ?? event.eventKind, source.sessionId ?? null, event.at,
        event.eventKind, null, source.origin, false, check);
    } else {
      check();
      service.settle(handle, event.callId, event.outcome);
    }
  };
  const sameHandle = (service: PluginUsageService, pluginId: string, revision: string, handle: PluginUsageHandle) => {
    const current = service.captureBound(pluginId, revision);
    return current?.subjectId === handle.subjectId && current.historyGeneration === handle.historyGeneration;
  };
  return {
    observe(pluginId, target, source) {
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
            try { record(service, existing, source, check, { kind: 'accepted', callId, eventKind, at }); } catch { }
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
          queued.push({ kind: 'accepted', callId, eventKind, at });
          flush();
        },
        settled: (callId, outcome) => {
          if (failed) return;
          queued.push({ kind: 'settled', callId, outcome });
          flush();
        },
      };
    },
    async close() {
      closed = true;
      if (active) retire(active.service);
      active = null;
      await Promise.allSettled([...retired]);
    },
  };
}
