import type { McpTransport } from './customMcp';

export interface McpSetupProposal {
  name?: string;
  url?: string;
  transport?: McpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  envKeys?: string[];
}

export interface McpSetupRequest {
  kind: 'mcp_setup';
  requestId: string;
  proposal: McpSetupProposal;
}

export type McpSetupResult =
  | { status: 'saved'; serverId: string }
  | { status: 'cancelled' };
