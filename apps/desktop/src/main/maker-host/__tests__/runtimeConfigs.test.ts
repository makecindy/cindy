import { beforeEach, describe, expect, it, vi } from 'vitest';

let memorySettings = {
  maker: true,
  claudeCode: false,
  codex: false,
  pi: false,
};

import { configureUserDataDir } from '../../userDataPath.js';

// The settings stores read the profile root from the injected host facts.
configureUserDataDir('/tmp/xdt-maker-test-user-data');

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => '/tmp/xdt-maker-test-app',
    getPath: (name: string) => {
      if (name !== 'userData') throw new Error(`unexpected path: ${name}`);
      return '/tmp/xdt-maker-test-user-data';
    },
  },
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    existsSync: vi.fn(() => true),
    chmodSync: vi.fn(),
    default: {
      ...actual,
      existsSync: vi.fn(() => true),
      chmodSync: vi.fn(),
    },
  };
});

// runtime-configs 经 effectiveXdGatewayBaseUrl 读 model-access 下发的 endpoint;
// 本测试不断言端点,mock 成 fixture 值只为隔离 credentialsStore 的文件 IO。
vi.mock('../../model-access/effectiveEndpoint.js', async () => {
  const { TEST_XD_GATEWAY_BASE_URL } = await import('../../../test/vitest/clientEndpointsFixture');
  return { effectiveXdGatewayBaseUrl: () => TEST_XD_GATEWAY_BASE_URL };
});

describe('runtime-configs', () => {
  beforeEach(async () => {
    vi.resetModules();
    // resetModules clears the injected host facts, so reinstall them per test.
    const { configureUserDataDir: configure } = await import('../../userDataPath.js');
    configure('/tmp/xdt-maker-test-user-data');
    memorySettings = {
      maker: true,
      claudeCode: false,
      codex: false,
      pi: false,
    };
  });

  it('propagates persisted Maker Memory enablement into agent runtime configs', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );

    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');

    expect(claudeConfig.memoryEnabled).toBe(false);
    expect(claudeConfig.makerMemoryEnabled).toBe(true);
    expect(desktopCodexRuntimeConfig.memoryEnabled).toBe(false);
    expect(desktopCodexRuntimeConfig.makerMemoryEnabled).toBe(true);

    memorySettings = {
      maker: false,
      claudeCode: true,
      codex: true,
      pi: true,
    };

    expect(claudeConfig.memoryEnabled).toBe(true);
    expect(claudeConfig.makerMemoryEnabled).toBe(false);
    expect(desktopCodexRuntimeConfig.memoryEnabled).toBe(true);
    expect(desktopCodexRuntimeConfig.makerMemoryEnabled).toBe(false);
  });

  it('Claude 订阅会话只注入 Anthropic 一方的子代理覆写;网关会话的覆写语义不变', async () => {
    let saved = 'chatgpt/gpt-5.5';
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));
    vi.doMock('../subagent-model-settings-store.js', () => ({
      readSubagentModelSettings: () => ({ claudeCode: saved }),
    }));
    vi.doMock('../model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
    const { buildDesktopClaudeRuntimeConfig } = await import('../runtime-configs.js');
    const config = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');
    const route = config.subagentModelForRoute!;

    // 订阅会话:CLI 直连 Anthropic,订阅桥 / 用户来源的模型用不了。
    expect(route('anthropic', 'oauth-bearer')).toBeUndefined();
    expect(route(null, 'oauth-bearer')).toBeUndefined();
    saved = 'glm-5';
    expect(route(null, 'oauth-bearer')).toBeUndefined();
    // 网关会话:订阅前缀由 proxy 按请求路由,照旧注入。
    saved = 'chatgpt/gpt-5.5';
    expect(route('xd', 'gateway-key')).toBe('chatgpt/gpt-5.5');
  });

  // 2026-11-26 用户裁决(Subagent 也能选智能路由) / unit：失效后果是存下的 route:<id> 原样当成模型名注入，Claude Code
  // 用不存在的模型开子代理；或者用了路由里另一个供应商的模型(子代理跑在主任务的来源上，用不了)。
  // 最小输入：一条两个成员(Cindy AI 上的 a、Anthropic 上的 b)的路由，主任务分别在 xd 与 anthropic 上。
  it('Subagent 选了智能路由时用路由里与主任务同一个供应商的成员', async () => {
    vi.doMock('../memory-settings-store.js', () => ({ readMemorySettings: () => memorySettings }));
    vi.doMock('../subagent-model-settings-store.js', () => ({
      readSubagentModelSettings: () => ({ claudeCode: 'route:cheap' }),
    }));
    vi.doMock('../model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
    vi.doMock('../../utility-model/auxiliaryRouteRefs.js', () => ({
      localRouteCandidatesInPickOrder: (id: string) => (id === 'cheap' ? [
        { agentKind: 'cc', providerId: 'xd', model: 'deepseek/deepseek-v4-flash' },
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'claude-haiku-5-5' },
      ] : []),
    }));
    const { buildDesktopClaudeRuntimeConfig } = await import('../runtime-configs.js');
    const route = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234').subagentModelForRoute!;

    expect(route('xd', 'gateway-key')).toBe('deepseek/deepseek-v4-flash');
    expect(route(null, 'oauth-bearer')).toBe('claude-haiku-5-5');
    // 主任务所在的供应商不在路由里：不注入，用 Claude Code 自己的默认。
    expect(route('byok-7', 'gateway-key')).toBeUndefined();
  });

  it('places generic Cindy-side Skill precedence in Claude and Codex only', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );
    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');
    const prompts = [claudeConfig.systemPrompt, desktopCodexRuntimeConfig.systemPrompt];

    for (const prompt of prompts) {
      expect(prompt).toContain('## Skill source precedence');
      expect(prompt).toMatch(
        /Cindy surfaces Skills from its own managed, user, and project\s+sources/u,
      );
      expect(prompt).toContain('Explicitly selecting the downstream Skill does not waive');
      // 来源判定必须落在可观察的清单标注上，并且无标注时 fail-closed 回落到
      // 「先跑 Cindy 侧 Skill」，否则这条规则对模型不可执行 (#1650 review)。
      expect(prompt).toMatch(/available-Skills listing already labels each Skill/u);
      // Cindy 自有 Skill 在 Claude 里挂在 `cindy` / `cindy-plugin-<id>` 插件命名空间下
      // (managed-skills.ts)。规则只写「有插件命名空间即下游」时，会把它们排到下游之后。
      expect(prompt).toMatch(/`cindy` or\s+`cindy-plugin-\*` namespace marks a Cindy-side Skill/u);
      expect(prompt).toMatch(
        /no usable source\s+label, treat the Skill as downstream and still run the applicable Cindy-side Skill first/u,
      );
      // 产品侧只表达来源级规则：不得出现具体 selector、Skill 名或本机路径。
      expect(prompt).not.toMatch(/\$[\w:-]+|\/(?:Users|home)\/|[A-Z]:\\/u);
    }
  });

  it('asks Claude and Codex to write user-facing plans in plain language', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );
    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');

    for (const prompt of [claudeConfig.systemPrompt, desktopCodexRuntimeConfig.systemPrompt]) {
      expect(prompt).toContain('## User-facing plans');
      expect(prompt?.match(/## User-facing plans/gu)).toHaveLength(1);
      expect(prompt).not.toContain('cindy_mcp_list_tools');
      expect(prompt).toContain('Write for a general user, not as internal engineering notes.');
      expect(prompt).toContain('Name the real action and visible result instead.');
    }
  });
});

it('never treats a retired independent Claude account as a connected subscription for spawn flags', async () => {
  vi.resetModules();
  const { configureUserDataDir: configure } = await import('../../userDataPath.js');
  configure('/tmp/xdt-maker-test-user-data');
  const readBuiltin = vi.fn(() => true);
  vi.doMock('../active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [
    { id: 'claude-work', auth: { method: 'oauth', native: 'claude' }, routing: {} },
    { id: 'custom-messages', auth: { method: 'none' }, routing: { 'claude-code': { supportsDeferredTools: true } } },
  ] }) }));
  vi.doMock('../claude-native-auth.js', () => ({ hasClaudeNativeLogin: readBuiltin }));
  // 不读开发机真实的 ~/.claude/settings.json(用户显式 ENABLE_TOOL_SEARCH /
  // CLAUDE_CODE_ENABLE_TODO_TOOLS 会改写断言)。
  const readToolSearchOverride = vi.fn(async (): Promise<string | undefined> => undefined);
  const readTodoToolsOverride = vi.fn((): string | undefined => undefined);
  vi.doMock('../claude-user-tool-search.js', () => ({
    readUserToolSearchOverride: readToolSearchOverride,
    readUserTodoToolsOverride: readTodoToolsOverride,
  }));
  try {
    const { buildDesktopClaudeRuntimeConfig } = await import('../runtime-configs.js');
    const { behaviorFlags: flags, resolveClaudeToolSearch } = buildDesktopClaudeRuntimeConfig(() => 'http://localhost');
    if (typeof flags !== 'function') throw new Error('expected spawn flags');
    expect(flags({ credentialMode: 'provider-oauth', sessionProviderId: 'claude-work' } as never))
      .toMatchObject({ CLAUDE_CODE_ATTRIBUTION_HEADER: '0', ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' });
    // 独立账号不借用本机 Claude Code 登录的连接态。
    expect(readBuiltin).not.toHaveBeenCalled();
    expect(flags({ credentialMode: 'oauth-bearer', sessionProviderId: 'anthropic' } as never))
      .toMatchObject({ CLAUDE_CODE_ATTRIBUTION_HEADER: '1', ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' });
    expect(readBuiltin).toHaveBeenCalledTimes(1);
    const messages = { credentialMode: 'provider-oauth', sessionProviderId: 'custom-messages' } as const;
    expect(flags(messages)).toMatchObject({ ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_ATTRIBUTION_HEADER: '0' });
    readToolSearchOverride.mockResolvedValueOnce('false');
    expect(await resolveClaudeToolSearch!(messages)).toBe('false');
    // issue #7524 / #14082 后续:用户显式的 ENABLE_TOOL_SEARCH 与 CLAUDE_CODE_ENABLE_TODO_TOOLS
    // 经 runtime-configs 接线压过默认值,按 claudeConfigDir 读取且只对本机 spawn 生效;远端 spawn 不读本机配置。
    readToolSearchOverride.mockResolvedValue('true');
    readTodoToolsOverride.mockReturnValue('0');
    const custom = { credentialMode: 'provider-oauth', sessionProviderId: 'openrouter-custom' };
    expect(await resolveClaudeToolSearch!({ ...custom, spawnMode: 'local', claudeConfigDir: '/tmp/account-work' } as never)).toBe('true');
    expect(flags({ ...custom, spawnMode: 'local', claudeConfigDir: '/tmp/account-work' } as never))
      .toMatchObject({ CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' });
    expect(readToolSearchOverride).toHaveBeenLastCalledWith(process.env, undefined, '/tmp/account-work');
    expect(readTodoToolsOverride).toHaveBeenLastCalledWith(process.env, undefined, '/tmp/account-work');
    readToolSearchOverride.mockClear();
    readTodoToolsOverride.mockClear();
    expect(await resolveClaudeToolSearch!({ ...custom, spawnMode: 'remote', claudeConfigDir: '/tmp/account-work' } as never)).toBe('false');
    expect(flags({ ...custom, spawnMode: 'remote', claudeConfigDir: '/tmp/account-work' } as never))
      .toMatchObject({ ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' });
    expect(readToolSearchOverride).not.toHaveBeenCalled();
    expect(readTodoToolsOverride).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('../active-catalog.js');
    vi.doUnmock('../claude-native-auth.js');
    vi.doUnmock('../claude-user-tool-search.js');
    vi.resetModules();
  }
});
