import type { AppRpc } from '@cindy/maker-shared/mcp-app-controller';

export const mcpAppSandboxNotice = {
  initialized: 'ui/notifications/initialized',
  sizeChanged: 'ui/notifications/size-changed',
  escape: 'ui/notifications/sandbox-escape',
  hostContextChanged: 'ui/notifications/host-context-changed',
  failed: 'ui/notifications/sandbox-failed',
  handshakeStarted: 'ui/notifications/sandbox-handshake-started',
  resourceLoaded: 'ui/notifications/sandbox-resource-loaded',
  resultDelivered: 'ui/notifications/sandbox-result-delivered',
  initialToolActive: 'ui/notifications/sandbox-initial-tool-active',
  interaction: 'ui/notifications/sandbox-interaction',
  hiddenActivity: 'ui/notifications/sandbox-hidden-activity',
} as const;

type SandboxNoticeMethod = (typeof mcpAppSandboxNotice)[keyof typeof mcpAppSandboxNotice];
export type McpAppSandboxNotification = AppRpc & { method: SandboxNoticeMethod };

const sandboxNoticeMethods = new Set<string>(Object.values(mcpAppSandboxNotice));
export function isMcpAppSandboxNotification(message: AppRpc): message is McpAppSandboxNotification {
  return typeof message.method === 'string' && sandboxNoticeMethods.has(message.method);
}

export const mcpAppSandboxCommand = {
  colorScheme: 'cindy:sandbox-color-scheme',
  windowPaused: 'cindy:sandbox-window-paused',
  closeRetained: 'cindy:sandbox-close-retained',
} as const;

export type McpAppSandboxCommand =
  | { type: typeof mcpAppSandboxCommand.colorScheme; scheme: 'light' | 'dark' }
  | { type: typeof mcpAppSandboxCommand.windowPaused; paused: boolean }
  | { type: typeof mcpAppSandboxCommand.closeRetained };
