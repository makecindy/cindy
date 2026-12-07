import type {
  HookBindingView,
} from '../../shared/hookControlIpc.js';
import type { HookSlackToolAvailability, HookSlackToolResult } from './manager.js';

export interface SlackToolBridge {
  authorizeUpload(input: import('@cindy/mcps').SlackUploadConsent): Promise<import('@cindy/mcps').SlackUploadConsentResult>;
  availability(): HookSlackToolAvailability;
  callTool(
    tool: string,
    args?: Record<string, unknown>,
    teamId?: string | null,
  ): Promise<HookSlackToolResult>;
}

export type { HookBindingView, HookSlackToolAvailability, HookSlackToolResult };

let bridge: SlackToolBridge | null = null;

export function registerSlackToolBridge(b: SlackToolBridge): void {
  bridge = b;
}

export function unregisterSlackToolBridge(): void {
  bridge = null;
}

export function getSlackToolBridge(): SlackToolBridge | null {
  return bridge;
}
