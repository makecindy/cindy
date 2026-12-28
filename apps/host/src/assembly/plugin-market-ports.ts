import type { PluginUpdateAttentionHold } from '../../../desktop/src/shared/pluginUpdateAttention.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { FamilyPortRegistration } from './family-ports.js';

export interface PluginMarketReadPorts {
  readonly captureCachedServerIconOperation: (request: HostIpcHandlerContext) => ((payload: unknown) => Promise<unknown>) | null;
  readonly listUpdateAttention: () => PluginUpdateAttentionHold[];
}

declare module './family-ports.js' {
  interface HostFamilySources extends Partial<PluginMarketReadPorts> {}
  interface HostFamilyPorts {
    readonly captureCachedServerIconOperation: PluginMarketReadPorts['captureCachedServerIconOperation'];
    readonly listUpdateAttention: PluginMarketReadPorts['listUpdateAttention'];
  }
}

export const pluginMarketPorts = {
  family: 'plugin-market',
  ports: {
    captureCachedServerIconOperation: s => request => s.captureCachedServerIconOperation?.(request) ?? null,
    listUpdateAttention: s => () => s.listUpdateAttention?.() ?? [],
  },
} satisfies FamilyPortRegistration;
