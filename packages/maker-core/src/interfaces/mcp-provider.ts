import type { AgentKind } from '../types/common.js';

export type McpCallerKind = 'root' | 'descendant' | 'unknown';

export interface McpProviderContext {
  agentKind: AgentKind;
  providerId?: string;
  claudeToolSearch?: string;
  workingDir: string;
  memoryScopeKey?: string;
  memoryProjectOnly?: boolean;
  isMemoryAccessAllowed?: () => boolean;
  vendorOptions?: Record<string, unknown>;
  sessionId?: string;
  sessionInstanceId?: string;
  mcpCallerKind?: McpCallerKind;
  mcpCallerAttested?: boolean;
  systemGhostRosterPrompt?: string;
  getSessionContext?: () => McpProviderContext | undefined;
}

export interface CodexHttpMcpServerConfig {
  type: 'http';
  url: string;
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
}

export interface McpProvider {
  name: string;
  readonly compactWhenClaudeToolSearchDisabled?: boolean;
  displayName?: string;
  readonly remoteCustomMcp?: boolean;
  capability?: {
    title: string;
    description: string;
    source: 'builtin' | 'plugin' | 'custom' | 'harness';
    discovery?: { tool: string; args?: Record<string, unknown> };
  };
  isEnabled?(context: McpProviderContext): boolean;
  getConfigFingerprint?(context: McpProviderContext): string;
  toClaudeSdkConfig?(context: McpProviderContext): unknown | null;
  toCodexMcpConfig?(context: McpProviderContext): CodexHttpMcpServerConfig | null;
  getExtraEnv?(context: McpProviderContext): Promise<Record<string, string> | null> | Record<string, string> | null;
}
