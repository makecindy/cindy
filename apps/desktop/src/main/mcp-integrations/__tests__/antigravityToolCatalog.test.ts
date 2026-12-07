import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { antigravityServerBudget, projectAntigravityCatalog } from '../antigravityToolCatalog.js';

// 测试价值
// - 生产入口与可观察结果：agy 的目录投影（createCatalogTransport 所用的 antigravityServerBudget +
//   projectAntigravityCatalog），输入是 createXdtHelperMcpServer 真实 tools/list 的结果；断言 agy
//   收到的直接声明里仍有 ask_user_question_async，其余入口落到 run_tool 仍可调用。
// - Bug／规则依据：#16181 普通本机 ACP(agy) 任务只剩 list_tools/call_tool/describe_tool/run_tool，
//   12 KB 共享预算把异步提问入口挤出直接声明，模型只会出同步卡，用户不在时整轮停住。
// - 现有覆盖缺口：agy 预算用例（codexHttpBridge.test.ts）只用合成工具，没覆盖 cindy_helper 的
//   提问入口在挂载服务器较多时被挤出。
// - 最小失败输入：cindy_helper 的 4 个工具 + 共 22 个已挂载 server（cindy_helper 份额 857 B，
//   修复前 ask_user_question_async 被挤出）；第二个用例用 4096 B 覆盖充裕预算下入口齐全。
// - tier：unit（进程内 McpServer + 纯投影），实测约 0.03 秒。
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
  const client = new Client({ name: 'antigravity-catalog-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const tools = (await client.listTools()).tools as Tool[];
  await client.close();
  await server.close();
  return tools;
}

describe('Antigravity catalog projection', () => {
  // A long-lived ACP task mounts cindy, cindy_orca, orca_worker_bridge and many optional
  // servers; cindy_helper's weighted share falls to 857 B, less than its own four tools.
  const crowdedServers = ['cindy', 'cindy_orca', 'cindy_helper', 'orca_worker_bridge',
    ...Array.from({ length: 18 }, (_, index) => `extra_${index}`)];

  it('always declares the async question entry, with the rest reachable through run_tool', async () => {
    const tools = await helperTools();
    const budget = antigravityServerBudget('cindy_helper', crowdedServers);
    expect(budget).toBeLessThan(1000);

    const projection = projectAntigravityCatalog('cindy_helper', tools, budget);
    const declared = projection.tools.map(tool => tool.name);
    // The question tools sit outside the gateway registry, so this direct entry is the only
    // way the model learns it can ask without blocking a turn.
    expect(declared).toContain('ask_user_question_async');
    expect(projection.hidden).not.toContain('ask_user_question_async');
    // The gateway and both transport helpers stay declared.
    expect(declared).toEqual(expect.arrayContaining(['list_tools', 'describe_tool', 'run_tool']));
    // Nothing disappears: an entry that loses its declaration stays callable through run_tool.
    const own = declared.filter(name => name !== 'describe_tool' && name !== 'run_tool');
    expect([...own, ...projection.hidden].sort()).toEqual(tools.map(tool => tool.name).sort());
    expect(projection.hidden).toContain('manage_user_questions');
  });

  it('declares every helper entry when the share is large enough', async () => {
    const tools = await helperTools();
    const projection = projectAntigravityCatalog('cindy_helper', tools, 4096);
    expect(projection.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'list_tools', 'call_tool', 'ask_user_question_async', 'manage_user_questions',
    ]));
  });
});
