import { createPiEnvironment } from './piEnvironment.js';
import { startCodexHttpBridge, withMcpRouteIdentity } from './codexHttpBridge.desktop.js';
import { ensureCustomMcpProvidersReady } from './custom-mcp-registry.desktop.js';
export type * from './piEnvironment.js';
export const { getPiExtraSpawnConfig, invalidatePiEnvironment, shutdownPiEnvironment, resetPiEnvironmentForTest } = createPiEnvironment({ startCodexHttpBridge, withMcpRouteIdentity, ensureMcpProvidersReady: () => ensureCustomMcpProvidersReady() });
