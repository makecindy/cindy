import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { claudeBehaviorFlagsForSpawn, claudeToolSearchMode } from '../claude-behavior-flags.js';
import { readUserTodoToolsOverride, readUserToolSearchOverride } from '../claude-user-tool-search.js';
import { shouldCloseSessionForCredentialSwitch } from '../codex-credential-switch.js';

describe('claudeBehaviorFlagsForSpawn', () => {
  it('keeps Tool Search for retired independent Claude accounts; provider-oauth never keeps attribution', () => {
    const flags = claudeBehaviorFlagsForSpawn({ providerId: 'anthropic-work',
      nativeAuth: 'claude', credentialMode: 'provider-oauth', oauthConnected: () => true });
    expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
    expect(flags.ENABLE_TOOL_SEARCH).toBe('true');
    expect(claudeToolSearchMode('grok-work', 'provider-oauth', 'xai')).toBe('false');
  });

  it('disables attribution for gateway-key spawns without touching the keychain', () => {
    // 显式 XD source / SSH remote 恒为 gateway-key:请求全走网关,无订阅直连路径。
    // oauthConnected 必须不被调用 —— spawn 热路径不为此分支付出钥匙串读取。
    const oauthConnected = vi.fn(() => true);
    const flags = claudeBehaviorFlagsForSpawn({ credentialMode: 'gateway-key', oauthConnected });

    expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
    expect(oauthConnected).not.toHaveBeenCalled();
  });

  it('keeps the CLI attribution default for spawns that may use the local Claude Code login (issue #758)', () => {
    // oauth-bearer / 未显式指定:CLI 可能用本机登录直连 api.anthropic.com,归因块必须保留,
    // 否则分类器子请求被上游 429。
    const cases = [
      { credentialMode: 'oauth-bearer', providerId: 'anthropic', toolSearch: 'true' },
      { credentialMode: undefined, providerId: undefined, toolSearch: 'true' },
    ] as const;
    for (const { credentialMode, providerId, toolSearch } of cases) {
      const flags = claudeBehaviorFlagsForSpawn({
        credentialMode,
        providerId,
        oauthConnected: () => true,
      });
      // 显式 '1' 而非缺席:local spawn 继承宿主 process.env,宿主 shell export 过
      // CLAUDE_CODE_ATTRIBUTION_HEADER=0 时,缺席的 key 压不住继承值(#758 复现)。
      expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('1');
      expect(flags.CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS).toBe('1');
      expect(flags.ENABLE_TOOL_SEARCH).toBe(toolSearch);
    }
  });

  it('provider-oauth spawns always go through the proxy and disable attribution, subscription or not', () => {
    for (const oauthConnected of [true, false]) {
      const flags = claudeBehaviorFlagsForSpawn({
        credentialMode: 'provider-oauth',
        providerId: 'openrouter-custom',
        oauthConnected: () => oauthConnected,
      });
      expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
      expect(flags.ENABLE_TOOL_SEARCH).toBe('false');
    }
  });

  // #11024 / #9871:CLI 只对内置白名单模型开放 Task* 计划工具,网关模型与
  // claude-opus-5、*-latest 都不在名单里。宿主必须对每种 spawn 形态显式 opt-in,
  // 否则计划面板对多数模型静默失效。
  it('enables the CLI plan tools for every spawn shape', () => {
    const cases = [
      { credentialMode: 'gateway-key', providerId: 'xd' },
      { credentialMode: 'oauth-bearer', providerId: 'anthropic' },
      { credentialMode: 'provider-oauth', providerId: 'openrouter-custom' },
      { credentialMode: undefined, providerId: undefined },
    ] as const;
    for (const { credentialMode, providerId } of cases) {
      const flags = claudeBehaviorFlagsForSpawn({ credentialMode, providerId, oauthConnected: () => false });
      expect(flags.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
    }
  });

  it('disables attribution when no Claude.ai subscription is connected', () => {
    // 未连订阅 = 不存在订阅直连路径,保留网关 body 缓存优化。
    const flags = claudeBehaviorFlagsForSpawn({ oauthConnected: () => false });
    expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
  });

  it('returns a fresh object per call — env-builder Object.assign must not mutate shared state', () => {
    const a = claudeBehaviorFlagsForSpawn({ oauthConnected: () => false });
    a.CLAUDE_CODE_ATTRIBUTION_HEADER = 'mutated';
    expect(
      claudeBehaviorFlagsForSpawn({ oauthConnected: () => false }).CLAUDE_CODE_ATTRIBUTION_HEADER,
    ).toBe('0');
  });

  it('enables Tool Search only for known compatible upstreams', () => {
    expect(claudeToolSearchMode('xd', 'gateway-key')).toBe('true');
    expect(claudeToolSearchMode('anthropic', 'oauth-bearer')).toBe('true');
    expect(claudeToolSearchMode(null, 'gateway-key')).toBe('true');
    expect(claudeToolSearchMode(null, 'oauth-bearer')).toBe('true');

    expect(claudeToolSearchMode('openrouter-custom', 'provider-oauth')).toBe('false');
    expect(claudeToolSearchMode('xai', 'provider-oauth')).toBe('false');
    expect(claudeToolSearchMode(null, 'provider-oauth')).toBe('false');
  });

  it('writes the custom-provider Tool Search override into the spawn flags', () => {
    const flags = claudeBehaviorFlagsForSpawn({
      credentialMode: 'provider-oauth',
      providerId: 'openrouter-custom',
      oauthConnected: () => false,
    });

    expect(flags.ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('recreates local Claude sessions when Tool Search support changes', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'claude-code',
      currentProviderId: 'xd',
      nextProviderId: 'openrouter-custom',
      currentModel: 'claude-sonnet-4-6',
      nextModel: 'x-ai/grok-4.6',
    })).toBe(true);

    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'claude-code',
      currentProviderId: 'openrouter-a',
      nextProviderId: 'openrouter-b',
      currentModel: 'x-ai/grok-4.6',
      nextModel: 'openai/gpt-5.4',
    })).toBe(false);
  });

  // issue #7524:自定义供应商默认 'false'(#2929 防线),但用户在 settings.json / 宿主环境
  // 里显式写下的 ENABLE_TOOL_SEARCH 不能被静默覆盖;未显式配置时默认值不变。
  it('lets an explicit user ENABLE_TOOL_SEARCH override the fail-closed default', () => {
    const base = { credentialMode: 'provider-oauth', providerId: 'openrouter-custom', oauthConnected: () => false } as const;
    expect(claudeBehaviorFlagsForSpawn({ ...base, userToolSearch: () => 'true' }).ENABLE_TOOL_SEARCH).toBe('true');
    expect(claudeBehaviorFlagsForSpawn({ ...base, userToolSearch: () => undefined }).ENABLE_TOOL_SEARCH).toBe('false');
    expect(claudeBehaviorFlagsForSpawn(base).ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('reads the user override asynchronously from host env first, then ~/.claude/settings.json env; ignores junk', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-toolsearch-'));
    const syncRead = vi.spyOn(fs, 'readFileSync');
    try {
      await expect(readUserToolSearchOverride({}, home)).resolves.toBeUndefined();
      fs.mkdirSync(path.join(home, '.claude'));
      const write = (body: string) => fs.writeFileSync(path.join(home, '.claude', 'settings.json'), body);
      write(JSON.stringify({ env: { ENABLE_TOOL_SEARCH: ' TRUE ' } }));
      expect(await readUserToolSearchOverride({}, home)).toBe('true');
      expect(await readUserToolSearchOverride({ ENABLE_TOOL_SEARCH: 'auto:10' }, home)).toBe('auto:10');
      write(JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'banana' } }));
      expect(await readUserToolSearchOverride({}, home)).toBeUndefined();
      // CLI 照常应用带 BOM / 注释 / 尾逗号的设置,这里也必须读到(否则显式 override 仍被覆盖)。
      write(`\uFEFF{\n  // keep tool search on\n  "env": { /* note */ "ENABLE_TOOL_SEARCH": "true", },\n}`);
      expect(await readUserToolSearchOverride({}, home)).toBe('true');
      write('{ not json');
      expect(await readUserToolSearchOverride({}, home)).toBeUndefined();
      expect(syncRead.mock.calls.some(([file]) => file === path.join(home, '.claude', 'settings.json'))).toBe(false);
    } finally {
      syncRead.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // 测试价值（#14082 后续）：验证 claudeBehaviorFlagsForSpawn 尊重用户显式配置的
  // CLAUDE_CODE_ENABLE_TODO_TOOLS，同时保留默认 '1'；最小失败输入为 userTodoTools 返回 '0'/'false'
  // 时仍被静态表写死为 '1'；tier: unit。
  it('lets an explicit user CLAUDE_CODE_ENABLE_TODO_TOOLS override the default opt-in', () => {
    const base = { credentialMode: 'gateway-key', providerId: 'xd', oauthConnected: () => false } as const;
    expect(claudeBehaviorFlagsForSpawn({ ...base, userTodoTools: () => '0' }).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('0');
    expect(claudeBehaviorFlagsForSpawn({ ...base, userTodoTools: () => 'false' }).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('false');
    expect(claudeBehaviorFlagsForSpawn({ ...base, userTodoTools: () => '1' }).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
    expect(claudeBehaviorFlagsForSpawn({ ...base, userTodoTools: () => undefined }).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
    expect(claudeBehaviorFlagsForSpawn(base).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
  });

  it('reads user CLAUDE_CODE_ENABLE_TODO_TOOLS from host env first, then ~/.claude/settings.json env; ignores junk', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-todotools-'));
    try {
      expect(readUserTodoToolsOverride({}, home)).toBeUndefined();
      fs.mkdirSync(path.join(home, '.claude'));
      const write = (body: string) => fs.writeFileSync(path.join(home, '.claude', 'settings.json'), body);
      write(JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: ' FALSE ' } }));
      expect(readUserTodoToolsOverride({}, home)).toBe('false');
      expect(readUserTodoToolsOverride({ CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' }, home)).toBe('0');
      write(JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: 'maybe' } }));
      expect(readUserTodoToolsOverride({}, home)).toBeUndefined();
      write(`\uFEFF{\n  // opt out of todo tools\n  "env": { /* note */ "CLAUDE_CODE_ENABLE_TODO_TOOLS": "0", },\n}`);
      expect(readUserTodoToolsOverride({}, home)).toBe('0');
      write('{ not json');
      expect(readUserTodoToolsOverride({}, home)).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // 回归（PR #15449 Greptile P2 / Issue #16168 验收 1）：两个独立 CLAUDE_CONFIG_DIR 与默认
  // ~/.claude/settings.json 取值相反（或当前账号未配置）时，按实际目录读取且进程 env 优先。
  it('reads overrides from the active CLAUDE_CONFIG_DIR instead of leaking ~/.claude/settings.json', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-config-dir-'));
    try {
      const home = path.join(root, 'home');
      const accountA = path.join(root, 'account-a');
      const accountB = path.join(root, 'account-b');
      const unsetAccountDir = path.join(root, 'account-clean');
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(accountA, { recursive: true });
      fs.mkdirSync(accountB, { recursive: true });
      fs.mkdirSync(unsetAccountDir, { recursive: true });

      fs.writeFileSync(
        path.join(home, '.claude', 'settings.json'),
        JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '0', ENABLE_TOOL_SEARCH: 'false' } }),
      );
      fs.writeFileSync(
        path.join(accountA, 'settings.json'),
        JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', ENABLE_TOOL_SEARCH: 'true' } }),
      );
      fs.writeFileSync(
        path.join(accountB, 'settings.json'),
        JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '0', ENABLE_TOOL_SEARCH: 'false' } }),
      );

      // 两个独立配置目录取值相反，与默认 ~/.claude 隔离互不覆盖。
      expect(readUserTodoToolsOverride({}, home)).toBe('0');
      expect(readUserTodoToolsOverride({}, home, accountA)).toBe('1');
      expect(readUserTodoToolsOverride({}, home, accountB)).toBe('0');
      expect(await readUserToolSearchOverride({}, home, accountA)).toBe('true');
      expect(await readUserToolSearchOverride({}, home, accountB)).toBe('false');

      // 进程环境变量显式值优先于当前账号配置目录。
      expect(readUserTodoToolsOverride({ CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' }, home, accountA)).toBe('0');
      expect(readUserTodoToolsOverride({ CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, home, accountB)).toBe('1');

      // 当前账号目录未配置该键时回落默认（undefined → '1'），绝不串读 ~/.claude 的 '0'。
      expect(readUserTodoToolsOverride({}, home, unsetAccountDir)).toBeUndefined();
      expect(await readUserToolSearchOverride({}, home, unsetAccountDir)).toBeUndefined();

      // 反向验证：默认目录为 '1'、当前账号为 '0' 时，尊重当前账号关闭。
      fs.writeFileSync(
        path.join(home, '.claude', 'settings.json'),
        JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' } }),
      );
      expect(readUserTodoToolsOverride({}, home, accountB)).toBe('0');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
