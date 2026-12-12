import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export async function invokeProjectQuery(
  config: unknown,
  tool: string,
  input: Record<string, unknown>,
  isCurrent: () => boolean,
): Promise<string> {
  const server = (config as { instance: McpServer }).instance;
  const client = new Client({ name: 'cindy-project-query', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    if (!isCurrent()) throw new Error('Project query ended');
    const result = await client.callTool({ name: tool, arguments: input });
    if (!isCurrent() || result.isError || !Array.isArray(result.content)) throw new Error('Project query unavailable');
    const text = result.content.filter(part => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n');
    if (!text) throw new Error('Project query returned no text');
    return text.length > 32_768 ? text.slice(0, 32_768) + '\n[truncated]' : text;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
