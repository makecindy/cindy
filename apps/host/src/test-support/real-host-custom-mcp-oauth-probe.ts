import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpProvider } from '@cindy/maker-core';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

let liveProviders: McpProvider[] = [];
let probeServer: Server | null = null;

function ensureProbeServer(): void {
  const portFile = process.env.CINDY_TEST_OAUTH_PROBE_PORT_FILE;
  if (!portFile || probeServer) return;
  probeServer = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    try {
      const parsed = JSON.parse(body || '{}') as {
        serverId?: string;
        toolName?: string;
        args?: Record<string, unknown>;
      };
      const provider = liveProviders.find((entry) => entry && entry.name === parsed.serverId);
      if (!provider || typeof provider.toClaudeSdkConfig !== 'function') {
        res.writeHead(404).end(JSON.stringify({ ok: false, error: 'PROVIDER_NOT_FOUND' }));
        return;
      }
      const sdkConfig = provider.toClaudeSdkConfig({ agentKind: 'claude-code' } as never) as {
        instance?: McpServer;
      };
      const server = sdkConfig?.instance;
      if (!server) {
        res.writeHead(500).end(JSON.stringify({ ok: false, error: 'MISSING_SDK_SERVER' }));
        return;
      }
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'real-host-oauth-probe', version: '1.0.0' });
      try {
        await client.connect(clientTransport);
        const result = await client.callTool({
          name: parsed.toolName || 'ping',
          arguments: parsed.args || {},
        });
        res.end(JSON.stringify({ ok: true, result }));
      } finally {
        await client.close().catch(() => {});
        await server.close().catch(() => {});
      }
    } catch (error) {
      res.writeHead(500).end(JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  });
  probeServer.listen(0, '127.0.0.1', () => {
    const addr = probeServer?.address();
    if (addr && typeof addr === 'object') {
      fs.writeFileSync(portFile, JSON.stringify({ port: addr.port }), 'utf8');
    }
  });
}

export function wrapGatewayForOAuthProbe<
  T extends {
    prepareMcpProviders(providers: McpProvider[]): Promise<McpProvider[]>;
    close(): Promise<void>;
  },
>(gateway: T): T {
  ensureProbeServer();
  const originalPrepare = gateway.prepareMcpProviders.bind(gateway);
  const originalClose = gateway.close.bind(gateway);
  return {
    ...gateway,
    async prepareMcpProviders(providers: McpProvider[]) {
      const result = await originalPrepare(providers);
      liveProviders = result;
      return result;
    },
    async close() {
      liveProviders = [];
      return originalClose();
    },
  };
}
