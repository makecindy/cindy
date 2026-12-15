import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { FamilyPortRegistration } from './family-ports.js';

export type CachedServerIconOperation = (request: HostIpcHandlerContext) => ((payload: unknown) => Promise<unknown>) | null;

declare module './family-ports.js' {
  interface HostFamilySources { readonly captureCachedServerIconOperation?: CachedServerIconOperation; }
  interface HostFamilyPorts { readonly captureCachedServerIconOperation: CachedServerIconOperation; }
}

export const cachedServerIconPorts = {
  family: 'plugin-market',
  ports: { captureCachedServerIconOperation: s => request => s.captureCachedServerIconOperation?.(request) ?? null },
} satisfies FamilyPortRegistration;
