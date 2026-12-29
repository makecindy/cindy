import type { AppServerConfig } from './connection.js';
import type { McpAppRecord } from '../../shared/mcpApps.js';

export interface McpAppViewIdentity {
  owner: object;
  caller: string;
  sessionId: string | null;
  openId?: string;
}

export interface McpAppViewSession extends McpAppViewIdentity {
  generation: number;
}

export function mcpAppViewOpenKey(caller: string, sessionId: string | null, openId: string): string {
  return JSON.stringify([caller, sessionId, openId]);
}

export function ownsMcpAppView(view: McpAppViewIdentity | undefined, owner: object | undefined, caller: string, sessionId: string | null): boolean {
  return !!view && view.owner === owner && view.caller === caller && view.sessionId === sessionId;
}

export function isMcpAppDocumentCurrent(view: McpAppViewSession, current: McpAppViewSession | undefined, generation: number): boolean {
  return view === current && view.generation === generation;
}

export function assertMcpAppCardSource(expected: McpAppRecord, current: McpAppRecord): void {
  if (current.serverId !== expected.serverId ||
      current.serverRevision !== expected.serverRevision ||
      current.resourceUri !== expected.resourceUri ||
      current.tool.name !== expected.tool.name)
    throw new Error('MCP_APP_CARD_UNAVAILABLE');
}

export function assertMcpAppSessionOpen(sessionId: string | null, supportsSessionPage: boolean): asserts sessionId is string {
  if (sessionId === null || !supportsSessionPage) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
}

export function assertMcpAppOwnerCapability(available: boolean): void {
  if (!available) throw new Error('MCP_APP_OWNER_ONLY');
}

export function assertMcpAppSessionOwner(current: object | null | undefined, expected: object): void {
  if (current !== expected) throw new Error('MCP_APP_OWNER_CHANGED');
}

export function isSameMcpAppPluginInstall(before?: AppServerConfig['plugin'], after?: AppServerConfig['plugin']): boolean {
  return !!before && !!after && before.revision === after.revision &&
    before.packageSha256 === after.packageSha256 && before.directory === after.directory;
}

export function assertMcpAppServerSource(
  config: AppServerConfig | undefined,
  expectedRevision: string,
  revisionOf: (config: AppServerConfig) => string,
  sessionId: string | null,
): asserts config is AppServerConfig {
  if (!config || revisionOf(config) !== expectedRevision) throw new Error('MCP_APP_SERVER_CHANGED');
  config.plugin?.assertCurrent(sessionId ?? undefined);
}
