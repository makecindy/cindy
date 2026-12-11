import type { ContentBlock } from '@modelcontextprotocol/sdk/types.js';

export const MCP_APP_MESSAGE_GUARD = Symbol('MCP_APP_MESSAGE_GUARD');
export type McpAppMessageGuard = () => Promise<void>;
export interface McpAppMessageSource { serverId: string; title: string }
export const MCP_APP_MESSAGE_CLIENT_PREFIX = 'mcp-app-message:';

type McpAppQueuedMessage = {
  clientId: string;
  sourcePlugin?: { pluginId: string };
  readonly [MCP_APP_MESSAGE_GUARD]?: McpAppMessageGuard;
};

export function isUnrestorableMcpAppMessage(item: McpAppQueuedMessage): boolean {
  return !item[MCP_APP_MESSAGE_GUARD] &&
    (item.clientId.startsWith(MCP_APP_MESSAGE_CLIENT_PREFIX) ||
      item.sourcePlugin?.pluginId.startsWith('mcp-app:') === true);
}

export function queuedAppMessageGuard(item: McpAppQueuedMessage): McpAppMessageGuard | undefined {
  if (item[MCP_APP_MESSAGE_GUARD]) return item[MCP_APP_MESSAGE_GUARD];
  if (!isUnrestorableMcpAppMessage(item)) return undefined;
  return async () => { throw new Error('MCP_APP_CARD_UNAVAILABLE'); };
}

export function appMessageBlocks(
  content: unknown[],
): Array<{ type: string; [key: string]: unknown }> {
  return (content as ContentBlock[]).map((block) => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text };
      case 'resource_link':
        return { type: 'text', text: `${block.name}: ${block.uri}` };
      case 'resource':
        if ('text' in block.resource) return { type: 'text', text: block.resource.text };
        throw new Error('MCP_APP_MESSAGE_CONTENT_UNSUPPORTED');
      default:
        throw new Error('MCP_APP_MESSAGE_CONTENT_UNSUPPORTED');
    }
  });
}

export function appMessageInput(content: unknown[]) {
  const authored = appMessageBlocks(content);
  const persistedContent = authored.map((block) => String(block.text)).join('\n');
  const blocks = authored.map((block) => ({
    ...block,
    text: String(block.text).replace(/^(\s*)\//, '$1\\/'),
  }));
  return { blocks, text: blocks.map((block) => block.text).join('\n'), persistedContent };
}
