import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { createBrowserMcpServer, createXdtHelperMcpServer } from '@cindy/mcps';
import { antigravityServerBudget, projectAntigravityCatalog } from '../antigravityToolCatalog.js';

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
