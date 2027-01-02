import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { RICH_ANSWER_GUIDE } from '@cindy/maker-shared/rich-answer-guide';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { CAPABILITIES, findCapability, listCapabilityIndex } from '../xdt-helper/capabilities.js';
import type { LiziMcpLogger } from '../types.js';

const sessionCtx = {
  agentKind: 'claude-code' as const,
  workingDir: '/tmp',
  sessionId: 'sess-capabilities',
};

function makeLogger(): LiziMcpLogger {
  return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

async function connect(server: McpServer) {
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'capabilities-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

function parsePayload(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const first = content?.[0];
  if (!first || first.type !== 'text' || !first.text) {
    throw new Error('tool result has no text content');
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe('capabilities data source', () => {
  it('每条 capability 的 key / title / oneLiner / detail 都非空', () => {
    expect(CAPABILITIES.length).toBeGreaterThan(0);
    for (const entry of CAPABILITIES) {
      expect(entry.key.trim()).not.toBe('');
      expect(entry.title.trim()).not.toBe('');
      expect(entry.oneLiner.trim()).not.toBe('');
      expect(entry.detail.trim()).not.toBe('');
    }
  });

  it('key 不重复', () => {
    const keys = CAPABILITIES.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('listCapabilityIndex 只暴露索引字段,不带 detail', () => {
    for (const item of listCapabilityIndex()) {
      expect(Object.keys(item).sort()).toEqual(['key', 'oneLiner', 'title']);
    }
  });

  it('about-cindy 覆盖产品身份与源码仓库', () => {
    const entry = findCapability('about-cindy');
    expect(entry).toBeDefined();
    expect(entry!.detail).toContain('https://github.com/makecindy/cindy');
    expect(entry!.detail).toContain('SSH 远程工作区');
    expect(entry!.detail).toContain('https://cindy.cn');
    expect(entry!.detail).toContain('https://cindy.app');
  });

  it('guides a task without desktop tools to Computer automation on its own device', async () => {
    const call = vi.fn();
    const server = createXdtHelperMcpServer({
      appSettings: { call, navigationDeviceId: () => 'computer-a' },
    }, sessionCtx);
    try {
      const payload = parsePayload(await server.hostTools.call('get_capabilities', { key: 'computer-use' }));
      const { detail, oneLiner } = payload.capability as { detail: string; oneLiner: string };
      expect(oneLiner).toContain('当前任务');
      expect(detail).toContain('check_permissions');
      expect(detail).toContain('osascript');
      expect(detail).toContain('支持自动更新的运行中会话会在空闲或下一轮时自动同步');
      expect(detail).not.toContain('MCP 列表在任务启动时固定');
      const page = detail.match(/get_settings_link\(page="([^"]+)"\)/)?.[1];
      const link = parsePayload(await server.hostTools.call('get_settings_link', { page }));
      expect(link.markdown).toContain('cindy://settings-link/computer-use?device=computer-a');
      expect(call).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  it('explains the develop-on-one-computer, test-on-another workflow in each related capability', async () => {
    const server = createXdtHelperMcpServer({}, sessionCtx);
    try {
      for (const key of ['remote-and-mobile', 'self-management', 'computer-use']) {
        const payload = parsePayload(await server.hostTools.call('get_capabilities', { key }));
        const { detail } = payload.capability as { detail: string };
        expect(detail, key).toContain('远程桌面适合人工看屏、登录和直接交互');
        expect(detail, key).toContain('send_to_session 指定 device');
        expect(detail, key).toContain('检出、构建、测试和桌面自动操作');
        expect(detail, key).toContain('Windows 上自动操作默认关闭，无需额外系统权限');
        expect(detail, key).toContain('新会话使用当前设置，支持自动更新的运行中会话会在空闲或下一轮时同步，不支持的会话需新建会话后生效');
        expect(detail, key).not.toContain('开启后只对新开或重启的会话生效');
        expect(detail, key).not.toContain('MCP 列表在会话启动时固定');
        expect(detail, key).toContain('改走远程桌面或请用户在目标机协助');
        expect(detail, key).toContain('不继承源端路径');
        expect(detail, key).toContain('结果和文件留在目标机');
        expect(detail, key).toContain('控制端可在对话中查看返回的远端文件/图片');
        expect(detail, key).toContain('目标机可访问的 Git 仓库检出或外部方式同步');
        expect(detail, key).toContain('不能把本机文件随消息带到另一台电脑');
        expect(detail, key).toContain('list_machines 只能说明电脑是否在线可达');
        expect(detail, key).toContain('不能确认远程桌面或自动操作是否就绪');
        expect(detail, key).toContain('到目标机任务里用本地能力/设置入口检查');
      }
    } finally { await server.close(); }
  });

  it('points Feishu data requests at the public plugin first and the internal plugin as its fallback', async () => {
    const server = createXdtHelperMcpServer({}, sessionCtx);
    try {
      const read = async (key: string) =>
        parsePayload(await server.hostTools.call('get_capabilities', { key })).capability as { detail: string; oneLiner: string };
      const feishu = await read('feishu-integration');
      expect(feishu.oneLiner).toContain('由 feishu 插件(未安装时为企业档 xd-feishu)经 ghost 网关提供');
      expect(feishu.detail).toContain('有 feishu 就用 feishu,否则用 xd-feishu');
      expect(feishu.detail).toContain('以 ghost_list 里已安装并启用的为准');
      expect(feishu.detail).not.toContain('ghost_info({ghost_id:"xd-feishu"})');
      expect((await read('plugins')).detail).toContain('feishu(飞书数据;未安装时为企业档 xd-feishu)');
      const slack = await read('slack-integration');
      expect(slack.oneLiner).toContain('slack 插件');
      expect(slack.detail).toContain('connect_account({kind:"plugin", id:"slack"})');
      expect(slack.detail).toContain('cindy_slack');
      expect((await read('plugins')).detail).toContain('slack(Slack 工作区读写)');
    } finally { await server.close(); }
  });

  it('issue-tracker 不套固定问卷,并说明自动附加环境含 Harness / 模型 ID', () => {
    const entry = findCapability('issue-tracker');
    expect(entry).toBeDefined();
    expect(entry!.detail).toContain('不套固定问卷');
    expect(entry!.detail).toContain('Harness / 模型 ID');
    expect(entry!.detail).toContain('提交时的任务环境');
    expect(entry!.detail).toContain('不要声称截图已附');
    expect(entry!.detail).toContain('不写源码级方案');
    expect(entry!.detail).toContain('不一定是出问题的那个');
    expect(entry!.detail).toContain('实际故障环境按需写进正文');
  });

  it('session-handoff 写明 send_to_session 发给已有任务时 target_session_id 必传, 省略即静默新建 (#4884)', () => {
    const entry = findCapability('session-handoff');
    expect(entry).toBeDefined();
    expect(entry!.detail).toContain('target_session_id 必传');
    expect(entry!.detail).toContain('list_sessions');
    expect(entry!.detail).toContain('wake_kind=created');
    expect(entry!.detail).not.toContain('本工具不排队');
    expect(entry!.detail).toContain('wake_kind=queued');
    expect(entry!.detail).toContain('[任务标题](sessionUrl)');
    expect(findCapability('self-management')!.detail).toContain('send_to_session');
  });

  it('collab-mode 明确 Pi 可作本地 Lead 和 Worker，且不扩大到 SSH 远程 Pi', () => {
    const entry = findCapability('collab-mode');

    expect(entry).toBeDefined();
    expect(entry!.detail).toContain('Claude Code / Codex / Pi 本地项目或对话 session');
    expect(entry!.detail).toContain('也都可以作为 Worker');
    expect(entry!.detail).toContain('SSH 远程 Lead 与 Worker 当前只支持 Claude Code / Codex');
  });
});

describe('get_capabilities tool', () => {
  it('serves the complete rich answer protocol through call_tool for Pi', async () => {
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger() }, { ...sessionCtx, agentKind: 'pi' }));
    try {
      const payload = parsePayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_capabilities', args: { key: 'rich-answers' },
      } }));
      expect(payload).toMatchObject({ ok: true, capability: { key: 'rich-answers', detail: RICH_ANSWER_GUIDE } });
      expect(RICH_ANSWER_GUIDE).toContain('rich-answers-evidence');
      const evidence = parsePayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_capabilities', args: { key: 'rich-answers-evidence' },
      } }));
      expect(evidence).toMatchObject({ ok: true, capability: {
        key: 'rich-answers-evidence', detail: expect.stringContaining('kind:"evidence"'),
      } });
    } finally { await h.cleanup(); }
  });
  it('forwards runtime tool search and pagination through the actual MCP entry', async () => {
    const read = vi.fn(async (_ctx: unknown, query: unknown) => ({ ok: true, query, tools: [{ name: 'matching_tool' }] }));
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger(), runtimeCapabilities: read }, sessionCtx));
    try {
      const result = parsePayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_capabilities', args: { scope: 'runtime', server: 'codex_apps', toolQuery: 'github', offset: 50 },
      } }));
      expect(result).toMatchObject({ ok: true, query: { server: 'codex_apps', toolQuery: 'github', offset: 50 }, tools: [{ name: 'matching_tool' }] });
    } finally { await h.cleanup(); }
  });

  it('scope=help 先返回目录再按 key 返回整篇;宿主未注入时明确不可用', async () => {
    const productHelpDocs = [{ id: 'sidebar', title: 'Sidebar', summary: 'Find sessions.', content: 'Status — active / archived / all.' }];
    const call = async (server: McpServer, args: Record<string, unknown>) => {
      const h = await connect(server);
      try {
        return parsePayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'get_capabilities', args } }));
      } finally { await h.cleanup(); }
    };
    const make = () => createXdtHelperMcpServer({ logger: makeLogger(), productHelpDocs }, sessionCtx);

    expect(await call(make(), { scope: 'help' })).toMatchObject({ ok: true, docs: [{ key: 'sidebar', title: 'Sidebar', summary: 'Find sessions.' }] });
    expect(await call(make(), { scope: 'help', key: 'sidebar' })).toMatchObject({ ok: true, doc: { key: 'sidebar', content: 'Status — active / archived / all.' } });
    expect(await call(make(), { scope: 'help', key: 'nope' })).toMatchObject({ ok: false, errorCode: 'UNKNOWN_KEY', data: { available: ['sidebar'] } });
    expect(await call(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx), { scope: 'help' })).toMatchObject({ ok: false, errorCode: 'HELP_UNAVAILABLE' });
  });

  it('不传 key 时返回包含 about-cindy 的索引', async () => {
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx));
    try {
      const payload = parsePayload(
        await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_capabilities', args: {} },
        }),
      );

      expect(payload.ok).toBe(true);
      const caps = payload.capabilities as Array<{ key: string; detail?: unknown }>;
      expect(caps.map((c) => c.key)).toContain('about-cindy');
      expect(caps.every((c) => c.detail === undefined)).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('传 key=about-cindy 时返回 ok 与非空 detail', async () => {
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx));
    try {
      const payload = parsePayload(
        await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_capabilities', args: { key: 'about-cindy' } },
        }),
      );

      expect(payload.ok).toBe(true);
      const capability = payload.capability as { key: string; detail: string };
      expect(capability.key).toBe('about-cindy');
      expect(capability.detail.trim().length).toBeGreaterThan(0);
    } finally {
      await h.cleanup();
    }
  });

  it('未知 key 返回 UNKNOWN_KEY,且 available 列表与当前清单同步', async () => {
    const h = await connect(createXdtHelperMcpServer({ logger: makeLogger() }, sessionCtx));
    try {
      const payload = parsePayload(
        await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_capabilities', args: { key: 'no-such-capability' } },
        }),
      );

      expect(payload.ok).toBe(false);
      expect(payload.errorCode).toBe('UNKNOWN_KEY');
      const data = payload.data as { requested: string; available: string[] };
      expect(data.requested).toBe('no-such-capability');
      expect(data.available).toContain('about-cindy');
      expect(data.available).toEqual(CAPABILITIES.map((c) => c.key));
    } finally {
      await h.cleanup();
    }
  });
});

describe('capability text follows the tools this host registered', () => {
  const capability = async (server: ReturnType<typeof createXdtHelperMcpServer>, key: string) =>
    parsePayload(await server.hostTools.call('get_capabilities', { key })).capability as { oneLiner: string; detail: string };
  const listToolsText = async (server: ReturnType<typeof createXdtHelperMcpServer>) => {
    const h = await connect(server);
    try { return (await h.client.listTools()).tools.find((tool) => tool.name === 'list_tools')!.description!; }
    finally { await h.cleanup(); }
  };
  const noop = vi.fn(async () => ({ ok: true as const }));
  const fullDeps = () => ({
    github: { call: vi.fn() },
    githubIssue: { call: noop },
    inputHandoff: { start: noop, startImage: noop },
  } as unknown as Parameters<typeof createXdtHelperMcpServer>[0]);

  it('without issue, GitHub and input-handoff tools nothing tells the task to call them', async () => {
    const server = createXdtHelperMcpServer({}, sessionCtx);
    try {
      const issue = await capability(server, 'issue-tracker');
      const about = await capability(server, 'about-cindy');
      expect(issue.detail).toContain('反馈交流群');
      expect(about.detail).toContain('https://github.com/makecindy/cindy');
      const index = JSON.stringify(parsePayload(await server.hostTools.call('get_capabilities', {})));
      for (const text of [issue.oneLiner, issue.detail, about.detail, index]) expect(text).not.toContain('submit_github_issue');
      expect(issue.detail).not.toContain('/issue');
    } finally { await server.close(); }
    const described = await listToolsText(createXdtHelperMcpServer({}, sessionCtx));
    expect(described).not.toContain('request_input_handoff');
    expect(described).not.toContain('github 类目');
    expect(described).toContain('connect_account');
  });

  it('with those tools registered the text is the same as the shared catalogue', async () => {
    const server = createXdtHelperMcpServer(fullDeps(), sessionCtx);
    try {
      for (const key of ['issue-tracker', 'about-cindy']) {
        const entry = CAPABILITIES.find((c) => c.key === key)!;
        expect(await capability(server, key)).toEqual({ key, title: entry.title, oneLiner: entry.oneLiner, detail: entry.detail });
      }
      expect(JSON.stringify(parsePayload(await server.hostTools.call('get_capabilities', {})))).toContain('经确认卡片提交 GitHub issue');
    } finally { await server.close(); }
    const described = await listToolsText(createXdtHelperMcpServer(fullDeps(), sessionCtx));
    expect(described).toContain('request_input_handoff');
    expect(described).toContain('github 类目');
  });
});
