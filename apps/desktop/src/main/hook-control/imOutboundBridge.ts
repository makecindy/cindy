/**
 * hook-control/imOutboundBridge.ts
 * ---------------------------------------------------------------------------
 * 官方 IM 主动外发(im-outbound-v1)的进程内注册表(零依赖叶子模块, 同 slackToolBridge.ts)。
 *
 * 避免 mcp-providers.ts 与 hook-control/ipc.ts 形成静态循环依赖:
 * ipc.ts 在 ensureInstances 时注册(委托给 HookControlManager + groupWindow),
 * resetHookControlOwnerBoundary 时注销; cindy_im 经 getImOutboundBridge() 读取,
 * 未注册时按 fail-closed 不可用处理。
 */

import type {
  HookSlackToolResult,
  OfficialImProvider,
  OfficialImProviderAvailability,
} from './manager.js';

export type OfficialImToolResult = HookSlackToolResult;

export interface OfficialLocalGroupMessage {
  messageId: string;
  author: string;
  isBot: boolean;
  text: string;
  fileNames: string[];
  sentAt: number;
  threadId: string;
}

export interface ImOutboundBridge {
  availability(): Record<OfficialImProvider, OfficialImProviderAvailability>;
  callTool(
    provider: OfficialImProvider,
    tool: string,
    args?: Record<string, unknown>,
  ): Promise<OfficialImToolResult>;
  listOfficialTelegramLocalGroups(
    principalId: string,
  ): Promise<Array<{ chatId: string; chatName: string | null }>>;
  readOfficialTelegramLocalMessages(args: {
    principalId: string;
    chatId: string;
    threadId?: string | null;
    limit?: number;
  }): Promise<OfficialLocalGroupMessage[]>;
  findSessionExternalKeys(sessionId: string): string[];
}

export type { OfficialImProvider, OfficialImProviderAvailability };

let bridge: ImOutboundBridge | null = null;

export function registerImOutboundBridge(next: ImOutboundBridge): void {
  bridge = next;
}

export function unregisterImOutboundBridge(): void {
  bridge = null;
}

export function getImOutboundBridge(): ImOutboundBridge | null {
  return bridge;
}
