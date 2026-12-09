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
