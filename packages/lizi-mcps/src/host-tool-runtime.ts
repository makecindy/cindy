import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { XdtHelperToolResult } from './lizi_xdtHelperToolRegistry.js';

export interface HostToolRuntime {
  list?(): Array<{ name: string; category: string }>;
  describe(name: string): { name: string; category: string } | undefined;
  call(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<XdtHelperToolResult>;
  close(): Promise<void>;
}

export type HostToolMcpServer = McpServer & { hostTools: HostToolRuntime };
