import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ root: '', gateway: '' }));
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => fixture.root,
    getAppPath: () => fixture.root,
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));
vi.mock('../../clientEndpointsService.js', async () => {
  const { TEST_CLIENT_ENDPOINTS } = await import('../../../test/vitest/clientEndpointsFixture');
  return {
    getClientEndpoint: (key: keyof typeof TEST_CLIENT_ENDPOINTS) => TEST_CLIENT_ENDPOINTS[key],
  };
});
vi.mock('../../model-access/effectiveEndpoint.js', () => ({
  effectiveXdGatewayBaseUrl: () => fixture.gateway,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn() {}, error() {} }),
  getLogLevel: () => 'info',
  getLogDir: () => fixture.root,
}));
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>();
  return {
    ...actual,
    createAnthropicCompatProxy: (
      options: Parameters<typeof actual.createAnthropicCompatProxy>[0],
    ) => actual.createAnthropicCompatProxy({ ...options, resolveOutboundProxy: () => null }),
  };
});

import * as catalog from '../active-catalog.js';
import * as proxy from '../codex-proxy-host.desktop.js';
import * as sessions from '../session-provider-store.js';

describe('Codex Responses through a loopback XD gateway', () => {
  it.each(['x-ai-grok/grok-4.7', 'deepseek/deepseek-v4.1-flash'])(
    'restores streaming namespace calls and replays them for %s',
    async (model) => {
      fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-xd-gateway-wire-'));
      const requests: Array<Record<string, unknown>> = [];
      const failures: unknown[] = [];
      const server = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          if (req.method !== 'POST' || req.url !== '/v1/responses')
            throw new Error('Unexpected gateway request');
          requests.push(
            JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          );
          const items = [
            {
              type: 'function_call',
              id: 'fc_exec',
              call_id: 'call_exec',
              name: 'exec',
              arguments: JSON.stringify({ input: 'text("synthetic")' }),
            },
            {
              type: 'function_call',
              id: 'fc_read',
              call_id: 'call_read',
              name: 'files__read',
              arguments: '{"path":"README.md"}',
            },
          ];
          const events: unknown[] = items.flatMap((item, index) => [
            {
              type: 'response.output_item.added',
              output_index: index,
              item: { ...item, arguments: '' },
            },
            {
              type: 'response.function_call_arguments.delta',
              output_index: index,
              item_id: item.id,
              delta: item.arguments,
            },
            {
              type: 'response.function_call_arguments.done',
              output_index: index,
              item_id: item.id,
              arguments: item.arguments,
            },
            { type: 'response.output_item.done', output_index: index, item },
          ]);
          events.push({ type: 'response.completed', response: { output: items } });
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
        } catch (error) {
          failures.push(error);
          res.writeHead(500).end('Synthetic gateway failure');
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      fixture.gateway = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const tools = [
        { type: 'custom', name: 'exec', description: 'Run JavaScript' },
        {
          type: 'namespace',
          name: 'files',
          tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
        },
      ];
      try {
        catalog.setXdGatewayModels([{ id: model, agents: ['codex'] }]);
        sessions.setSessionProvider('gateway-wire', 'xd');
        proxy.setCodexProxyAuthInjection('env-key');
        proxy.setCodexProxyGatewayKeyReader(() => 'synthetic-gateway-key');
        proxy.registerComposed('gateway-wire', 'thread-wire', 'PRODUCT_PROMPT');
        await proxy.ensureCodexProxyReady();
        const post = async (input: unknown[]) => {
          const response = await fetch(proxy.getCodexProxyEndpoint() + '/responses', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'thread-id': 'thread-wire',
              authorization: 'Bearer synthetic-gateway-key',
            },
            body: JSON.stringify({ model, stream: true, tools, input }),
          });
          expect(response.status).toBe(200);
          return (await response.text())
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => JSON.parse(line.slice(6)));
        };
        const events = await post([{ type: 'message', role: 'user', content: 'read README.md' }]);
        expect(requests[0]?.tools).toEqual([
          expect.objectContaining({ type: 'function', name: 'exec' }),
          expect.objectContaining({ type: 'function', name: 'files__read' }),
        ]);
        expect(
          events.find(
            (event) => event.type === 'response.output_item.done' && event.output_index === 0,
          )?.item,
        ).toMatchObject({
          type: 'custom_tool_call',
          name: 'exec',
          call_id: 'call_exec',
          input: 'text("synthetic")',
        });
        expect(
          events.find((event) => event.type === 'response.custom_tool_call_input.done'),
        ).toMatchObject({ input: 'text("synthetic")' });
        expect(
          events.find(
            (event) => event.type === 'response.output_item.done' && event.output_index === 1,
          )?.item,
        ).toMatchObject({
          type: 'function_call',
          namespace: 'files',
          name: 'read',
          call_id: 'call_read',
          arguments: '{"path":"README.md"}',
        });
        await post([
          {
            type: 'custom_tool_call',
            id: 'ctc_exec',
            name: 'exec',
            call_id: 'call_exec',
            input: 'text("synthetic")',
          },
          {
            type: 'custom_tool_call_output',
            call_id: 'call_exec',
            output: 'synthetic exec result',
          },
          {
            type: 'function_call',
            id: 'fc_read',
            namespace: 'files',
            name: 'read',
            call_id: 'call_read',
            arguments: '{"path":"README.md"}',
          },
          { type: 'function_call_output', call_id: 'call_read', output: 'synthetic file contents' },
        ]);
        const [instructions, ...replay] = requests[1]?.input as Array<Record<string, unknown>>;
        expect(instructions).toEqual({
          type: 'message',
          role: model.startsWith('x-ai-grok/') ? 'system' : 'developer',
          content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }],
        });
        expect(replay).toHaveLength(4);
        expect(replay[0]).toMatchObject({
          type: 'function_call',
          id: 'fc_exec',
          name: 'exec',
          call_id: 'call_exec',
          arguments: JSON.stringify({ input: 'text("synthetic")' }),
        });
        expect(replay[1]).toMatchObject({
          type: 'function_call_output',
          call_id: 'call_exec',
          output: 'synthetic exec result',
        });
        expect(replay[2]).toMatchObject({
          type: 'function_call',
          name: 'files__read',
          call_id: 'call_read',
        });
        expect(replay[2]).not.toHaveProperty('namespace');
        expect(replay[3]).toMatchObject({
          type: 'function_call_output',
          call_id: 'call_read',
          output: 'synthetic file contents',
        });
        expect(failures).toEqual([]);
      } finally {
        proxy.unregister('gateway-wire');
        sessions.clearSessionProvider('gateway-wire');
        await proxy.disposeCodexProxy();
        proxy.setCodexProxyGatewayKeyReader(() => null);
        proxy.clearCodexProxyAuthInjection();
        catalog.setXdGatewayModels([]);
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(fixture.root, { recursive: true, force: true });
        fixture.gateway = '';
      }
    },
    60_000,
  );
});
