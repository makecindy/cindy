import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isJSONRPCRequest, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from '@cindy/maker-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserMcpServer, createXdtHelperMcpServer } from '@cindy/mcps';
import {
  antigravityServerBudget,
  createCatalogTransport,
  projectAntigravityCatalog,
} from '../antigravityToolCatalog.js';

async function listedTools(server: Pick<ReturnType<typeof createBrowserMcpServer>, 'connect' | 'close'>): Promise<Tool[]> {
  const client = new Client({ name: 'antigravity-catalog-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const tools = (await client.listTools()).tools as Tool[];
  await client.close();
  await server.close();
  return tools;
}

async function browserTools(): Promise<Tool[]> {
  return listedTools(createBrowserMcpServer({
    getRuntime: () => { throw new Error('runtime is not needed to list tools'); },
    getBackendKind: () => 'external',
  }));
}

async function helperTools(): Promise<Tool[]> {
  const server = createXdtHelperMcpServer({
    askUserQuestionAsync: () => ({ request_id: 'question-1', questions: [], pending_count: 0 }),
    manageUserQuestions: () => ({ questions: [] }),
  }, {
    agentKind: 'pi', workingDir: '',
    getSessionContext: () => ({
      agentKind: 'pi', workingDir: '/repo', sessionId: 'task-1', sessionInstanceId: 'instance-1',
      mcpCallerKind: 'root', mcpCallerAttested: true,
    }),
  });
  return listedTools(server);
}

describe('Antigravity catalog projection', () => {
  const crowdedServers = ['cindy', 'cindy_orca', 'cindy_helper', 'orca_worker_bridge',
    ...Array.from({ length: 18 }, (_, index) => `extra_${index}`)];

  it('always declares the async question entry, with the rest reachable through run_tool', async () => {
    const tools = await helperTools();
    const budget = antigravityServerBudget('cindy_helper', crowdedServers);
    expect(budget).toBeLessThan(1000);

    const projection = projectAntigravityCatalog('cindy_helper', tools, budget);
    const declared = projection.tools.map(tool => tool.name);
    expect(declared).toContain('ask_user_question_async');
    expect(projection.hidden).not.toContain('ask_user_question_async');
    expect(declared).toEqual(expect.arrayContaining(['list_tools', 'describe_tool', 'run_tool']));
    const own = declared.filter(name => name !== 'describe_tool' && name !== 'run_tool');
    expect([...own, ...projection.hidden].sort()).toEqual(tools.map(tool => tool.name).sort());
    expect(projection.hidden).toContain('manage_user_questions');
  });

  it('keeps the helper gateway pair and asynchronous questions together without exceeding the share', async () => {
    const tools = await helperTools();
    const budget = antigravityServerBudget('cindy_helper', crowdedServers);
    const bytes = (entries: Tool[]) => entries.reduce((total, tool) => total + Buffer.byteLength(JSON.stringify({
      name: tool.name, description: tool.description, parameters: tool.inputSchema,
    })), 0);
    const names = ['list_tools', 'call_tool', 'ask_user_question_async', 'describe_tool', 'run_tool'];
    const reference = projectAntigravityCatalog('cindy_helper', tools, 1100).tools;
    const minimum = bytes(reference.map(tool => ({ ...tool, description: undefined })));
    for (const limit of [budget, minimum, minimum + 1, 1000]) {
      const projection = projectAntigravityCatalog('cindy_helper', tools, limit);
      expect(bytes(projection.tools)).toBeLessThanOrEqual(limit);
      expect(projection.tools.map(tool => tool.name).sort()).toEqual([...names].sort());
      for (const tool of projection.tools) {
        expect(tool.inputSchema).toEqual(reference.find(entry => entry.name === tool.name)?.inputSchema);
      }
    }
    const fallback = projectAntigravityCatalog('cindy_helper', tools, minimum - 1);
    expect(bytes(fallback.tools)).toBeLessThan(minimum);
    expect(fallback.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'ask_user_question_async', 'describe_tool', 'run_tool',
    ]));
    expect(fallback.hidden).toEqual(expect.arrayContaining(['list_tools', 'call_tool']));
  });

  it('does not exceed a share smaller than the fallback declarations', async () => {
    const tools = await helperTools();
    const projection = projectAntigravityCatalog('cindy_helper', tools, 64);
    expect(projection.tools).toEqual([]);
    expect(projection.hidden).toEqual(tools.map(tool => tool.name));
  });

  it('declares every helper entry when the share is large enough', async () => {
    const tools = await helperTools();
    const projection = projectAntigravityCatalog('cindy_helper', tools, 4096);
    expect(projection.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'list_tools', 'call_tool', 'ask_user_question_async', 'manage_user_questions',
    ]));
  });

  it('keeps a usable browser card on the gateway entries and shortens it as the share shrinks', async () => {
    const tools = await browserTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(['call_tool', 'list_tools']);
    const describe = (projection: ReturnType<typeof projectAntigravityCatalog>, name: string) =>
      projection.tools.find(tool => tool.name === name)?.description ?? '';

    const typical = projectAntigravityCatalog('cindy_browser', tools,
      antigravityServerBudget('cindy_browser', ['cindy', 'cindy_helper', 'cindy_browser', 'cindy_computer', 'cindy_docs']));
    expect(typical.hidden).toEqual([]);
    const rich = describe(typical, 'call_tool');
    for (const fragment of ['action:"read"', 'action:"open"', 'action:"act"', '"scroll"', 'action:"batch"', 'list_tools']) {
      expect(rich).toContain(fragment);
    }
    expect(describe(typical, 'list_tools')).toContain('{topic}');

    const richBytes = typical.tools.reduce((total, tool) => total
      + Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })), 0);
    const tight = projectAntigravityCatalog('cindy_browser', tools, richBytes - 1);
    const short = describe(tight, 'call_tool');
    expect(short).not.toBe(rich);
    for (const fragment of ['read{url}', 'open{url', 'act{targetId', 'batch{steps}', 'list_tools']) {
      expect(short).toContain(fragment);
    }

    const crowded = projectAntigravityCatalog('cindy_browser', tools, 64);
    expect(crowded.tools.every(tool => !tool.description?.includes('read{url}'))).toBe(true);
    expect([...crowded.tools.map(tool => tool.name), ...crowded.hidden]).toEqual(
      expect.arrayContaining(['call_tool', 'list_tools']),
    );
  });

  it('keeps installed plugin tools ahead of ghost_market_search within the cindy server share', () => {
    const schema: Tool['inputSchema'] = { type: 'object', properties: { query: { type: 'string' } } };
    const cindyTools: Tool[] = [
      { name: 'ghost_info', description: 'Inspect plugin', inputSchema: schema },
      { name: 'ghost_call', description: 'Call plugin tool', inputSchema: schema },
      { name: 'ghost_manual', description: 'Read plugin manual', inputSchema: schema },
      { name: 'ghost_market_search', description: 'Search plugin market', inputSchema: schema },
      { name: 'ghost_list', description: 'List installed plugins', inputSchema: schema },
      { name: 'ghost_market_install', description: 'Install plugin', inputSchema: schema },
      { name: 'ghost_market_update', description: 'Update plugin', inputSchema: schema },
      { name: 'ghost_market_uninstall', description: 'Uninstall plugin', inputSchema: schema },
      { name: 'connect_account', description: 'Connect plugin account', inputSchema: schema },
    ];
    const typicalBudget = antigravityServerBudget('cindy', ['cindy', 'cindy_helper', 'cindy_browser', 'cindy_computer', 'cindy_docs']);
    const typical = projectAntigravityCatalog('cindy', cindyTools, typicalBudget);
    const typicalNames = typical.tools.map(tool => tool.name);
    expect(typicalNames).toEqual(expect.arrayContaining([
      'ghost_info', 'ghost_call', 'ghost_manual', 'ghost_market_search',
    ]));
    expect(typicalNames.indexOf('ghost_manual')).toBeLessThan(typicalNames.indexOf('ghost_market_search'));

    const tightBudget = antigravityServerBudget('cindy', crowdedServers);
    const tight = projectAntigravityCatalog('cindy', cindyTools, tightBudget);
    const tightBytes = tight.tools.reduce((total, tool) => total
      + Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })), 0);
    expect(tightBytes).toBeLessThanOrEqual(tightBudget);
    const tightNames = tight.tools.map(tool => tool.name);
    expect(tightNames).toEqual(expect.arrayContaining(['ghost_info', 'ghost_call']));
    if (tight.hidden.length > 0) {
      expect(tightNames).toEqual(expect.arrayContaining(['describe_tool', 'run_tool']));
    }
    if (tightNames.includes('ghost_market_search')) {
      expect(tightNames).toContain('ghost_manual');
    }
  });
});

describe('Antigravity catalog transport logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const declarationBytes = (tools: Tool[]) => tools.reduce((total, tool) => total + Buffer.byteLength(JSON.stringify({
    name: tool.name, description: tool.description, parameters: tool.inputSchema,
  })), 0);

  const tools: Tool[] = [
    {
      name: 'ghost_info',
      description: '查看插件详情 🧩 '.repeat(30),
      inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    },
    {
      name: 'ghost_call',
      description: '调用插件工具 🚀 '.repeat(30),
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] },
    },
    {
      name: 'rare_plugin_tool',
      description: '隐藏的工具说明 ✨ '.repeat(30),
      inputSchema: { type: 'object', properties: { input: { type: 'string' } } },
    },
  ];

  it('logs whether the client hit the catalog without recording the raw client name', async () => {
    const info = vi.fn();
    const logger = { info } as unknown as Pick<Logger, 'info'>;
    const rawClientName = 'private-client-name-marker';
    const miss = createCatalogTransport(rawClientName, 'cindy', ['cindy', 'cindy_helper'], {
      sessionIdGenerator: () => 'miss-session',
    }, undefined, undefined, logger);
    expect(info).toHaveBeenCalledWith('antigravity tool catalog transport', {
      serverName: 'cindy',
      clientHit: false,
      serverCount: 2,
    });
    await miss.close();

    info.mockClear();
    const hit = createCatalogTransport('antigravity-client', 'cindy', ['cindy', 'cindy_helper'], {
      sessionIdGenerator: () => 'hit-session',
    }, undefined, undefined, logger);
    expect(info).toHaveBeenCalledWith('antigravity tool catalog transport', {
      serverName: 'cindy',
      clientHit: true,
      serverCount: 2,
      budgetBytes: antigravityServerBudget('cindy', ['cindy', 'cindy_helper']),
    });
    await hit.close();
    const serialized = JSON.stringify(info.mock.calls);
    expect(serialized).not.toContain(rawClientName);
    expect(serialized).not.toContain('antigravity-client');
  });

  it.each([
    { trimmed: false, serverNames: ['cindy'] },
    { trimmed: true, serverNames: ['cindy', ...Array.from({ length: 100 }, (_, index) => `extra_${index}`)] },
  ])('logs per-server tool counts and declaration bytes before and after projection (trimmed: $trimmed)', async ({ trimmed, serverNames }) => {
    vi.spyOn(StreamableHTTPServerTransport.prototype, 'send').mockResolvedValue(undefined);
    const info = vi.fn();
    const logger = { info } as unknown as Pick<Logger, 'info'>;
    const transport = createCatalogTransport('antigravity-client', 'cindy', serverNames, {
      sessionIdGenerator: () => 'projection-session',
    }, undefined, undefined, logger);
    const budgetBytes = antigravityServerBudget('cindy', serverNames);
    const expected = projectAntigravityCatalog('cindy', tools, budgetBytes);
    expect(expected.tools).not.toBe(tools);
    transport.onmessage = (message) => {
      if (!isJSONRPCRequest(message) || message.method !== 'tools/list') return;
      void transport.send({ jsonrpc: '2.0', id: message.id, result: { tools } });
    };
    await transport.onmessage!({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, {} as never);
    const projectionLogs = info.mock.calls.filter(([message]) => message === 'antigravity tool catalog projection');
    expect(projectionLogs).toHaveLength(1);
    expect(projectionLogs[0]![1]).toEqual({
      serverName: 'cindy',
      toolCount: tools.length,
      declaredToolCount: expected.tools.length,
      hiddenToolCount: expected.hidden.length,
      budgetBytes,
      beforeBytes: declarationBytes(tools),
      afterBytes: declarationBytes(expected.tools),
    });
    const log = projectionLogs[0]![1] as Record<string, number>;
    if (trimmed) {
      expect(log.afterBytes).toBeLessThan(log.beforeBytes);
      expect(log.hiddenToolCount).toBeGreaterThan(0);
    } else {
      expect(log.afterBytes).toBe(log.beforeBytes);
      expect(log.hiddenToolCount).toBe(0);
    }
    expect(log.beforeBytes).toBeGreaterThan(JSON.stringify(tools).length);
    const serialized = JSON.stringify(info.mock.calls);
    expect(serialized).not.toContain('查看插件详情');
    expect(serialized).not.toContain('隐藏的工具说明');
    expect(serialized).not.toContain('antigravity-client');
    await transport.close();
  });
});
