import type { GhostCallUsageObserver } from '../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import type { GhostRuntimeState } from '../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.js';
import {
  PluginInvocations, type InvocationSource, type PluginInvocationObserver,
} from '../../../desktop/src/main/plugin-usage/invocations.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { PluginUsageEntryKind, PluginUsageIdentity } from '../../../desktop/src/shared/pluginUsage.js';
import type { PluginUsageSource } from '@cindy/plugin-protocol';

export const HOST_PLUGIN_INVOCATION_LEDGER_NOTES = {
  reuse: '复用桌面 PluginInvocations 内存账本，不另建持久账本：条目 10 分钟过期、上限 4096；父调用必须已受理、属于同一插件、scope 未变。',
  scope: 'scope 由属主作用域键、属主、属主代次、库纪元、写权保持代次、批准修订和运行时代次组成，任一项变了旧父调用一律失效。没有写权、属主边界待定、插件不可用或运行时不是当前的，scope 为空，新调用和父调用都不成立；这类空档原样恢复、各代次都没变时父调用随之恢复，而交接写权必然推进写权保持代次或属主代次，旧父调用不会复活。',
  cleanup: '插件运行时离开 running 时清掉它的全部条目并推进运行时代次；装配关闭时清掉全部条目，之后不再受理。生产里运行时关闭一开始就关闭承载，关闭期间被打断的调用不再计量。',
  attribution: '带父调用的 send 归到父调用名下，不另记用量；不带父调用的 send 记一条 execution；父调用无效时报 INVALID_INVOCATION，调用方在写收据之前就停下。',
  slot: '插件运行时建好时自带一个承载槽，由插件域装配随后绑定一次真正的承载。绑定之前和没有承载时一样：带 invocationId 的 send 在确认之前按不支持拒绝，不带父调用的 send 照常投递但不记用量，工具调用不计量。用量上报的两个口（reportRecorded、invalidateReporting）由槽转给已绑定的承载，没绑定就不做事。槽只接受一次绑定，关闭后不再接受；关闭槽就关闭已绑定的承载。',
} as const;

export interface HostPluginInvocationTarget {
  readonly revision: string;
  readonly ghost: InstalledGhost;
}

export interface HostPluginInvocationLedgerPorts {
  stamp(): readonly unknown[] | null;
  target(pluginId: string): HostPluginInvocationTarget | null;
  observe(pluginId: string, target: HostPluginInvocationTarget, source: InvocationSource): PluginInvocationObserver | null;
  now?(): number;
  id?(): string;
}

export interface HostPluginInvocationPorts {
  prepareInvocation(pluginId: string, operationId: string, parentId?: string, operation?: string, sessionId?: string): string;
  acceptInvocation(pluginId: string, invocationId: string): void;
  carried?(): boolean;
}

export interface HostPluginInvocationCarrier extends HostPluginInvocationPorts {
  prepareTool(ghost: InstalledGhost, callId: string, toolName: string, sessionId?: string): GhostCallUsageObserver | null;
  runtimeState(pluginId: string, state: GhostRuntimeState): void;
  dispose(): void;
}

export interface HostPluginRecordedUsage {
  pluginId: string;
  identity: PluginUsageIdentity;
  subjectId: string;
  kind: PluginUsageEntryKind;
  source: PluginUsageSource;
}

export interface HostPluginInvocationRuntimeCarrier extends HostPluginInvocationCarrier {
  reportRecorded?(usage: HostPluginRecordedUsage): void;
  invalidateReporting?(): void;
  close(): Promise<void>;
}

export interface HostPluginInvocationSlot extends Required<HostPluginInvocationRuntimeCarrier> {
  carried(): boolean;
  bind(carrier: HostPluginInvocationRuntimeCarrier): boolean;
}

export function invalidHostPluginInvocation(): never {
  throw Object.assign(new Error('INVALID_INVOCATION'), { code: 'INVALID_INVOCATION' });
}

export function createHostPluginInvocationSlot(): HostPluginInvocationSlot {
  let bound: HostPluginInvocationRuntimeCarrier | null = null;
  let closed = false;
  return {
    carried: () => bound !== null,
    bind(carrier) {
      if (closed || bound) return false;
      bound = carrier;
      return true;
    },
    prepareTool: (ghost, callId, toolName, sessionId) => bound ? bound.prepareTool(ghost, callId, toolName, sessionId) : null,
    prepareInvocation(pluginId, operationId, parentId, operation, sessionId) {
      if (bound) return bound.prepareInvocation(pluginId, operationId, parentId, operation, sessionId);
      if (parentId !== undefined) invalidHostPluginInvocation();
      return operationId;
    },
    acceptInvocation(pluginId, invocationId) { bound?.acceptInvocation(pluginId, invocationId); },
    runtimeState(pluginId, state) { bound?.runtimeState(pluginId, state); },
    reportRecorded(usage) { bound?.reportRecorded?.(usage); },
    invalidateReporting() { bound?.invalidateReporting?.(); },
    dispose() {
      closed = true;
      bound?.dispose();
    },
    async close() {
      closed = true;
      await bound?.close();
    },
  };
}

export function createHostPluginInvocationLedger(ports: HostPluginInvocationLedgerPorts): HostPluginInvocationCarrier {
  const generations = new Map<string, number>();
  const seen = new Set<string>();
  let disposed = false;
  const resolveCurrent = (pluginId: string) => {
    if (disposed) return null;
    const stamp = ports.stamp();
    const target = stamp ? ports.target(pluginId) : null;
    if (!stamp || !target) return null;
    return { target, scope: JSON.stringify([...stamp, target.revision, generations.get(pluginId) ?? 0]) };
  };
  const ledger = new PluginInvocations({
    scope: pluginId => resolveCurrent(pluginId)?.scope ?? null,
    resolve(pluginId) {
      const resolved = resolveCurrent(pluginId);
      if (!resolved) return null;
      seen.add(pluginId);
      return { scope: resolved.scope, observe: source => ports.observe(pluginId, resolved.target, source) };
    },
    observe(pluginId, source) {
      const resolved = resolveCurrent(pluginId);
      return resolved ? ports.observe(pluginId, resolved.target, source) : null;
    },
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.id ? { id: ports.id } : {}),
  });
  return {
    prepareTool(ghost, callId, toolName, sessionId) {
      const invocation = ledger.begin(installedGhostStoragePart(ghost), 'tool', {
        id: callId, operation: toolName, ...(sessionId ? { sessionId } : {}), context: ghost,
      });
      return {
        accepted: () => ledger.accept(invocation),
        settled: outcome => ledger.settle(invocation, outcome),
      };
    },
    prepareInvocation(pluginId, operationId, parentId, operation, sessionId) {
      try {
        return ledger.begin(pluginId, 'execution', {
          id: operationId, ...(parentId !== undefined ? { parentId } : {}),
          ...(operation ? { operation } : {}), ...(sessionId ? { sessionId } : {}),
        }).id;
      } catch {
        if (parentId !== undefined) invalidHostPluginInvocation();
        return operationId;
      }
    },
    acceptInvocation(pluginId, invocationId) {
      try { ledger.acceptIdentity(pluginId, invocationId); } catch { }
    },
    runtimeState(pluginId, state) {
      if (state === 'running') return;
      ledger.invalidate(pluginId);
      generations.set(pluginId, (generations.get(pluginId) ?? 0) + 1);
    },
    dispose() {
      disposed = true;
      for (const pluginId of seen) ledger.invalidate(pluginId);
      seen.clear();
    },
  };
}
