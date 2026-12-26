import type { ProviderShareAvailabilityRoutes } from './providerShareAvailabilitySyncCore.js';

export const PROVIDER_SHARE_AVAILABILITY_GATE_NOTES = {
  g1: 'G1（PORTS §14）：旧路由可用性只在「本机没有 Agent-Net 路由 ∪ 属主列表行来自旧路由 ∪ 执行者证明是旧路由」三项同时成立时发布。列表来源归 4c-2/O1（authoritySource），执行者证明归 6c/O4；任一端口没接、返回未知或抛错，都当成 Agent-Net 分享，记为 UNSUPPORTED，不发布。',
  shape: '闸门实现 ProviderShareAvailabilityRoutes，直接交给 createProviderShareAvailabilitySync 的 agentNet，不改同步 Core 的分类逻辑。',
} as const;

export type ProviderShareRouteSource = 'legacy' | 'agent-net' | 'unknown';

export interface ProviderShareAvailabilityEvidence {
  routes?(): ProviderShareAvailabilityRoutes | null;
  listSource?(shareId: string): ProviderShareRouteSource;
  executorProof?(shareId: string): ProviderShareRouteSource;
}

export type ProviderShareAvailabilityGateReason = 'route' | 'list' | 'proof';

function legacy(read: (() => ProviderShareRouteSource) | undefined): boolean {
  if (!read) return false;
  try { return read() === 'legacy'; } catch { return false; }
}

export function createProviderShareAvailabilityGate(evidence: ProviderShareAvailabilityEvidence) {
  const routes = () => {
    try { return evidence.routes?.() ?? null; } catch { return null; }
  };
  function blocked(shareId: string): ProviderShareAvailabilityGateReason | null {
    const store = routes();
    if (!store) return 'route';
    try {
      if (!store.allowsLegacy() || store.route(shareId)) return 'route';
    } catch {
      return 'route';
    }
    const { listSource, executorProof } = evidence;
    if (!legacy(listSource && (() => listSource(shareId)))) return 'list';
    if (!legacy(executorProof && (() => executorProof(shareId)))) return 'proof';
    return null;
  }
  const gate: ProviderShareAvailabilityRoutes & { blocked: typeof blocked; complete(): boolean } = {
    allowsLegacy() {
      const store = routes();
      if (!store || !evidence.listSource || !evidence.executorProof) return false;
      try { return store.allowsLegacy(); } catch { return false; }
    },
    route(shareId) {
      const reason = blocked(shareId);
      return reason ? { gated: reason } : null;
    },
    blocked,
    complete: () => !!evidence.routes && !!evidence.listSource && !!evidence.executorProof,
  };
  return gate;
}
