import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

let memorySettings = {
  maker: true,
  claudeCode: false,
  codex: false,
};

import { configureUserDataDir } from '../../userDataPath.js';

const userDataDir = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule('node:fs');
  const { tmpdir } = process.getBuiltinModule('node:os');
  return mkdtempSync(process.getBuiltinModule('node:path').join(tmpdir(), 'xdt-maker-test-user-data-'));
});

afterAll(() => process.getBuiltinModule('node:fs').rmSync(userDataDir, { recursive: true, force: true }));
configureUserDataDir(userDataDir);

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => '/tmp/xdt-maker-test-app',
    getPath: (name: string) => {
      if (name !== 'userData') throw new Error(`unexpected path: ${name}`);
      return userDataDir;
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

vi.mock('../../model-access/effectiveEndpoint.js', async () => {
  const { TEST_XD_GATEWAY_BASE_URL } = await import('../../../test/vitest/clientEndpointsFixture');
  return { effectiveXdGatewayBaseUrl: () => TEST_XD_GATEWAY_BASE_URL };
});

describe('runtime-configs', () => {
  beforeEach(async () => {
    vi.resetModules();
    const { configureUserDataDir: configure } = await import('../../userDataPath.js');
    configure(userDataDir);
    memorySettings = {
      maker: true,
      claudeCode: false,
      codex: false,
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

    expect(route('anthropic', 'oauth-bearer')).toBeUndefined();
    expect(route(null, 'oauth-bearer')).toBeUndefined();
    saved = 'glm-5';
    expect(route(null, 'oauth-bearer')).toBeUndefined();
    saved = 'chatgpt/gpt-5.5';
    expect(route('xd', 'gateway-key')).toBe('chatgpt/gpt-5.5');
  });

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
      expect(prompt).toMatch(/available-Skills listing already labels each Skill/u);
      expect(prompt).toMatch(/`cindy` or\s+`cindy-plugin-\*` namespace marks a Cindy-side Skill/u);
      expect(prompt).toMatch(
        /no usable source\s+label, treat the Skill as downstream and still run the applicable Cindy-side Skill first/u,
      );
      expect(prompt).not.toMatch(/\$[\w:-]+|\/(?:Users|home)\/|[A-Z]:\\/u);
    }
  });

  it('omits personal user-facing plan prose rules from Claude and Codex host prompts', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );
    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');

    for (const prompt of [claudeConfig.systemPrompt, desktopCodexRuntimeConfig.systemPrompt]) {
      expect(prompt).not.toContain('## User-facing plans');
      expect(prompt).not.toContain('cindy_mcp_list_tools');
      expect(prompt).toContain('## Waiting for replies and delayed checks');
    }
  });
});

it('never treats a retired independent Claude account as a connected subscription for spawn flags', async () => {
  vi.resetModules();
  const { configureUserDataDir: configure } = await import('../../userDataPath.js');
  configure(userDataDir);
  const readBuiltin = vi.fn(() => true);
  vi.doMock('../active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [
    { id: 'claude-work', auth: { method: 'oauth', native: 'claude' }, routing: {} },
    { id: 'custom-messages', auth: { method: 'none' }, routing: { 'claude-code': { supportsDeferredTools: true } } },
  ] }) }));
  vi.doMock('../claude-native-auth.js', () => ({ hasClaudeNativeLogin: readBuiltin }));
  const readOverride = vi.fn((): string | undefined => undefined);
  const readArtifactOverride = vi.fn(async (_configDir?: string): Promise<string | undefined> => undefined);
  vi.doMock('../claude-user-tool-search.js', () => ({ readUserToolSearchOverride: readOverride }));
  vi.doMock('../claude-user-artifact.js', () => ({ readUserArtifactOverride: readArtifactOverride }));
  try {
    const { buildDesktopClaudeRuntimeConfig } = await import('../runtime-configs.js');
    const { behaviorFlags: flags, resolveClaudeToolSearch, resolveClaudeArtifact } = buildDesktopClaudeRuntimeConfig(() => 'http://localhost');
    if (typeof flags !== 'function') throw new Error('expected spawn flags');
    expect(flags({ credentialMode: 'provider-oauth', sessionProviderId: 'claude-work' } as never))
      .toMatchObject({ CLAUDE_CODE_ATTRIBUTION_HEADER: '0', ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_ARTIFACT: '0' });
    expect(readBuiltin).not.toHaveBeenCalled();
    expect(flags({ credentialMode: 'oauth-bearer', sessionProviderId: 'anthropic' } as never))
      .toMatchObject({ CLAUDE_CODE_ATTRIBUTION_HEADER: '1', ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_ARTIFACT: '0' });
    expect(readBuiltin).toHaveBeenCalledTimes(1);
    const messages = { credentialMode: 'provider-oauth', sessionProviderId: 'custom-messages' } as const;
    expect(flags(messages)).toMatchObject({ ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_ATTRIBUTION_HEADER: '0', CLAUDE_CODE_ARTIFACT: '0' });
    readOverride.mockReturnValueOnce('false');
    expect(await resolveClaudeToolSearch!(messages)).toBe('false');
    readOverride.mockReturnValue('true');
    const custom = { credentialMode: 'provider-oauth', sessionProviderId: 'openrouter-custom' } as const;
    expect(await resolveClaudeToolSearch!({ ...custom, spawnMode: 'local' } as never)).toBe('true');
    readOverride.mockClear();
    expect(await resolveClaudeToolSearch!({ ...custom, spawnMode: 'remote' } as never)).toBe('false');
    expect(readOverride).not.toHaveBeenCalled();

    expect(await resolveClaudeArtifact!({ ...custom, spawnMode: 'local' })).toBe('0');
    readArtifactOverride.mockResolvedValueOnce('1');
    expect(await resolveClaudeArtifact!({ ...custom, spawnMode: 'local', claudeConfigDir: '/tmp/custom-claude' })).toBe('1');
    expect(readArtifactOverride).toHaveBeenLastCalledWith('/tmp/custom-claude');
    readArtifactOverride.mockClear();
    readArtifactOverride.mockResolvedValue('1');
    expect(await resolveClaudeArtifact!({ ...custom, spawnMode: 'remote' })).toBe('0');
    expect(readArtifactOverride).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('../active-catalog.js');
    vi.doUnmock('../claude-native-auth.js');
    vi.doUnmock('../claude-user-tool-search.js');
    vi.doUnmock('../claude-user-artifact.js');
    vi.resetModules();
  }
});
