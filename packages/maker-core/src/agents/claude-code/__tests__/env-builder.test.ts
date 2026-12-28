import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AuthAdapter, AuthAdapterOptions } from '../../../interfaces/auth-adapter.js';
import type { AgentRuntimeConfig } from '../../../interfaces/runtime-config.js';
import {
  EXPLORE_INHERIT_CAP_DISABLE_ENV,
  SENSITIVE_ANTHROPIC_ENV_KEYS,
  applyClaudeContextWindow,
  applyClaudeEntrypoint,
  applyExploreInheritCapEnv,
  applySubagentModelEnv,
  buildClaudeEnv,
  exploreInheritCapEnvNeedsSync,
  shouldDisableExploreInheritCap,
  stripSensitiveAnthropicEnv,
} from '../env-builder.js';

const MODEL_CONTEXT_WINDOWS_ENV = 'XDT_MAKER_MODEL_CONTEXT_WINDOWS';

function createAuthAdapter(env: Record<string, string> = {}): AuthAdapter {
  return {
    async getState() {
      return { authenticated: true };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return env;
    },
  };
}

describe('buildClaudeEnv', () => {
  it('waits for the managed local endpoint and does not emit the fallback after failure', async () => {
    let complete!: (url: string) => void;
    const resolveLocalEndpoint = vi.fn(() => new Promise<string>(resolve => { complete = resolve; }));
    const config = { endpoint: 'https://upstream.invalid', resolveLocalEndpoint };
    let settled = false;
    const env = buildClaudeEnv(createAuthAdapter(), config).then(value => { settled = true; return value; });
    await Promise.resolve();
    expect(settled).toBe(false);
    complete('http://127.0.0.1:12345');
    expect((await env).ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:12345');
    resolveLocalEndpoint.mockRejectedValueOnce(new Error('proxy unavailable'));
    await expect(buildClaudeEnv(createAuthAdapter(), config)).rejects.toThrow('proxy unavailable');
  });

  it('keeps native subscription and remote environments independent of the local proxy', async () => {
    const resolveLocalEndpoint = vi.fn(async () => { throw new Error('proxy unavailable'); });
    const config = { endpoint: 'https://metadata.invalid', remoteEndpoint: 'https://remote.invalid', resolveLocalEndpoint };
    expect((await buildClaudeEnv(createAuthAdapter(), config, { nativeCliAuth: true })).ANTHROPIC_BASE_URL).toBeUndefined();
    expect((await buildClaudeEnv(createAuthAdapter(), config, { mode: 'remote' })).ANTHROPIC_BASE_URL).toBe(config.remoteEndpoint);
    expect(resolveLocalEndpoint).not.toHaveBeenCalled();
  });
  it('uses an explicit subscription profile only for local native authentication', async () => {
    const nativeSubscriptionAccount = { id: 'fixture', configDir: '/fixture/.claude-second', assertCurrent() {}, readState: async () => ({ authenticated: true }) };
    const getAuthEnv = vi.fn(async (options?: AuthAdapterOptions): Promise<Record<string, string>> => options?.nativeSubscriptionAccount ? { CLAUDE_CONFIG_DIR: options.nativeSubscriptionAccount.configDir } : {});
    const auth = { ...createAuthAdapter(), getAuthEnv };
    const env = await buildClaudeEnv(auth, {}, { nativeCliAuth: true, nativeSubscriptionAccount });
    expect(env.CLAUDE_CONFIG_DIR).toBe(nativeSubscriptionAccount.configDir);
    const remote = await buildClaudeEnv(auth, {}, { mode: 'remote', nativeCliAuth: true, nativeSubscriptionAccount });
    expect(remote.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(getAuthEnv.mock.calls[1][0]?.nativeSubscriptionAccount).toBeUndefined();
  });
  const originalDisableCron = process.env.CLAUDE_CODE_DISABLE_CRON;
  const originalNoColor = process.env.NO_COLOR;
  const originalCliColor = process.env.CLICOLOR;
  const originalForceColor = process.env.FORCE_COLOR;
  const originalTerm = process.env.TERM;
  const originalPsOutputRendering = process.env.PSStyle__OutputRendering;
  const originalSubagentModel = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
  const originalMaxContextTokens = process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  const originalCompactWindow = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const originalCompactPctOverride = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  const originalExploreInheritCap = process.env[EXPLORE_INHERIT_CAP_DISABLE_ENV];

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalDisableCron === undefined) {
      delete process.env.CLAUDE_CODE_DISABLE_CRON;
    } else {
      process.env.CLAUDE_CODE_DISABLE_CRON = originalDisableCron;
    }
    const restore = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('NO_COLOR', originalNoColor);
    restore('CLICOLOR', originalCliColor);
    restore('FORCE_COLOR', originalForceColor);
    restore('TERM', originalTerm);
    restore('PSStyle__OutputRendering', originalPsOutputRendering);
    restore('CLAUDE_CODE_SUBAGENT_MODEL', originalSubagentModel);
    restore('CLAUDE_CODE_MAX_CONTEXT_TOKENS', originalMaxContextTokens);
    restore('CLAUDE_CODE_AUTO_COMPACT_WINDOW', originalCompactWindow);
    restore('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', originalCompactPctOverride);
    restore(EXPLORE_INHERIT_CAP_DISABLE_ENV, originalExploreInheritCap);
  });

  it('disables Claude Code native cron for host-managed sessions', async () => {
    const env = await buildClaudeEnv(createAuthAdapter(), {});

    expect(env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
  });

  it('keeps native subscription feature-flag fetching enabled by default', async () => {
    vi.stubEnv('DISABLE_TELEMETRY', undefined);
    vi.stubEnv('DISABLE_ERROR_REPORTING', undefined);
    vi.stubEnv('OTEL_SDK_DISABLED', undefined);
    const env = await buildClaudeEnv(createAuthAdapter(), {}, { nativeCliAuth: true });

    expect(env.DISABLE_TELEMETRY).toBeUndefined();
    expect(env.DISABLE_ERROR_REPORTING).toBe('1');
    expect(env.OTEL_SDK_DISABLED).toBe('true');
  });

  it.each(['local', 'remote'] as const)('keeps telemetry disabled by default for %s gateway sessions', async (mode) => {
    vi.stubEnv('DISABLE_TELEMETRY', undefined);
    const env = await buildClaudeEnv(createAuthAdapter(), {}, {
      mode,
      nativeCliAuth: mode === 'remote',
    });
    expect(env.DISABLE_TELEMETRY).toBe('1');
  });

  it.each(['1', '0', ''])('preserves an explicit subscription telemetry setting %j', async (value) => {
    vi.stubEnv('DISABLE_TELEMETRY', value);
    const env = await buildClaudeEnv(createAuthAdapter(), {}, { nativeCliAuth: true });
    expect(env.DISABLE_TELEMETRY).toBe(value);
  });

  it.each(['local', 'remote'] as const)('pins the SDK entrypoint for API keys after auth and behavior flags in %s mode', async (mode) => {
    const env = await buildClaudeEnv(
      createAuthAdapter({ ANTHROPIC_API_KEY: 'session-key', CLAUDE_CODE_ENTRYPOINT: 'cli' }),
      { behaviorFlags: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } },
      { mode },
    );
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('sdk-ts');
    expect(env.ANTHROPIC_API_KEY).toBe('session-key');
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
  });

  it.each([
    ['ANTHROPIC_AUTH_TOKEN', 'sdk-ts'],
    ['CLAUDE_CODE_OAUTH_TOKEN', 'claude-desktop'],
  ])('reselects the entrypoint after a remote %s route without changing credentials', (credential, entrypoint) => {
    const env = { CLAUDE_CODE_ENTRYPOINT: 'stale-entrypoint', [credential]: 'route-token' };
    applyClaudeEntrypoint(env);
    expect(env).toEqual({ CLAUDE_CODE_ENTRYPOINT: entrypoint, [credential]: 'route-token' });
  });

  it('removes the inherited small fast model from the host startup environment', () => {
    const startupEnv = { ANTHROPIC_SMALL_FAST_MODEL: 'parent/model' };
    stripSensitiveAnthropicEnv(startupEnv);
    expect(startupEnv.ANTHROPIC_SMALL_FAST_MODEL).toBeUndefined();
  });

  it.each([
    { source: 'CLI default', pin: undefined, explicit: undefined, expected: undefined },
    { source: 'session model', pin: 'session/model', explicit: undefined, expected: 'session/model' },
    { source: 'explicit override', pin: 'session/model', explicit: 'user/model', expected: 'user/model' },
  ])('uses the $source for internal calls despite an inherited small fast model', async ({ pin, explicit, expected }) => {
    vi.stubEnv('ANTHROPIC_SMALL_FAST_MODEL', 'parent/model');
    const behaviorFlags = explicit ? { ANTHROPIC_SMALL_FAST_MODEL: explicit } : undefined;
    const env = await buildClaudeEnv(createAuthAdapter(), { behaviorFlags }, { smallFastModel: pin });
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe(expected);
  });

  it('passes requested credential mode to the auth adapter', async () => {
    const getAuthEnv = vi.fn(async () => ({ ANTHROPIC_API_KEY: 'key' }));
    const env = await buildClaudeEnv(
      {
        ...createAuthAdapter(),
        getAuthEnv,
      },
      {},
      { credentialMode: 'gateway-key' },
    );

    expect(getAuthEnv).toHaveBeenCalledWith({ credentialMode: 'gateway-key' });
    expect(env.ANTHROPIC_API_KEY).toBe('key');
  });

  it.each(['local', 'remote'] as const)('passes the selected subscription account into %s auth', async (mode) => {
    const getAuthEnv = vi.fn(async (options?: AuthAdapterOptions) => ({
      CLAUDE_CODE_OAUTH_TOKEN: `test-token-${options?.providerId ?? 'wrong-account'}`,
    }));
    const auth = { ...createAuthAdapter(), getAuthEnv };
    for (const providerId of ['anthropic-a', 'anthropic-b']) {
      const env = await buildClaudeEnv(auth, {}, {
        credentialMode: 'provider-oauth', sessionProviderId: providerId, mode,
      });
      expect(getAuthEnv).toHaveBeenLastCalledWith({ credentialMode: 'provider-oauth', providerId });
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(`test-token-${providerId}`);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    }
  });

  it('keeps a remote gateway fallback independent of the selected subscription account', async () => {
    const getAuthEnv = vi.fn(async (options?: AuthAdapterOptions): Promise<Record<string, string>> =>
      options?.providerId
        ? { CLAUDE_CODE_OAUTH_TOKEN: 'test-token-must-not-reach-gateway' }
        : { ANTHROPIC_API_KEY: 'test-gateway-key' },
    );
    const env = await buildClaudeEnv({ ...createAuthAdapter(), getAuthEnv }, {}, {
      credentialMode: 'gateway-key', sessionProviderId: 'anthropic-a', mode: 'remote',
    });
    expect(getAuthEnv).toHaveBeenCalledWith({ credentialMode: 'gateway-key' });
    expect(env.ANTHROPIC_API_KEY).toBe('test-gateway-key');
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('does not inherit another Claude account refresh identity from the parent process', async () => {
    const previous = process.env.CINDY_CLAUDE_ACCOUNT_PROVIDER_ID;
    process.env.CINDY_CLAUDE_ACCOUNT_PROVIDER_ID = 'anthropic-parent';
    try {
      const env = await buildClaudeEnv(createAuthAdapter({ CLAUDE_CODE_OAUTH_TOKEN: 'test-native-token' }), {});
      expect(env.CINDY_CLAUDE_ACCOUNT_PROVIDER_ID).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CINDY_CLAUDE_ACCOUNT_PROVIDER_ID;
      else process.env.CINDY_CLAUDE_ACCOUNT_PROVIDER_ID = previous;
    }
  });

  it('evaluates function-form behaviorFlags with the spawn route context', async () => {
    const behaviorFlags = vi.fn(() => ({ CLAUDE_CODE_ATTRIBUTION_HEADER: '0' }));

    const env = await buildClaudeEnv(
      createAuthAdapter(),
      { behaviorFlags },
      { credentialMode: 'gateway-key', sessionProviderId: 'xd' },
    );

    expect(behaviorFlags).toHaveBeenCalledWith({
      credentialMode: 'gateway-key',
      sessionProviderId: 'xd',
      spawnMode: 'local',
    });
    expect(env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
  });

  it('marks remote spawns so hosts can skip local-only behavior flags', async () => {
    const behaviorFlags = vi.fn(() => ({}));

    await buildClaudeEnv(
      createAuthAdapter(),
      { behaviorFlags },
      { credentialMode: 'gateway-key', mode: 'remote' },
    );

    expect(behaviorFlags).toHaveBeenCalledWith({
      credentialMode: 'gateway-key',
      sessionProviderId: undefined,
      spawnMode: 'remote',
    });
  });

  it('does not forward a controller-local CLAUDE_CONFIG_DIR to a remote host', async () => {
    const env = await buildClaudeEnv(
      createAuthAdapter({
        ANTHROPIC_API_KEY: 'sk-gw',
        CLAUDE_CONFIG_DIR: 'C:\\Users\\Admin\\AppData\\Roaming\\Cindy-dev2\\claude-home',
      }),
      {},
      { credentialMode: 'gateway-key', mode: 'remote' },
    );

    expect(env.ANTHROPIC_API_KEY).toBe('sk-gw');
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('lets behaviorFlags override an inherited CLAUDE_CODE_ATTRIBUTION_HEADER from the host env', async () => {
    process.env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    try {
      const env = await buildClaudeEnv(createAuthAdapter(), {
        behaviorFlags: () => ({ CLAUDE_CODE_ATTRIBUTION_HEADER: '1' }),
      });
      expect(env.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('1');
    } finally {
      delete process.env.CLAUDE_CODE_ATTRIBUTION_HEADER;
    }
  });

  it('injects the configured Claude subagent model', async () => {
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;

    const env = await buildClaudeEnv(createAuthAdapter(), {
      subagentModel: 'claude-haiku-4-5-20251001',
    });

    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('claude-haiku-4-5-20251001');
  });

  it('does not inject a subagent model when the host setting is blank', async () => {
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;

    const env = await buildClaudeEnv(createAuthAdapter(), { subagentModel: '   ' });

    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });

  it('options.subagentModel = null → 明确不设 env(让手写 agent 的 frontmatter model 生效)', async () => {
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;

    const env = await buildClaudeEnv(
      createAuthAdapter(),
      { subagentModel: 'claude-haiku-4-5-20251001' },
      { subagentModel: null },
    );

    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });

  it('options.subagentModel 为字符串时压过 runtimeConfig', async () => {
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;

    const env = await buildClaudeEnv(
      createAuthAdapter(),
      { subagentModel: 'from-runtime-config' },
      { subagentModel: 'from-caller' },
    );

    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('from-caller');
  });

  it('省略 options.subagentModel 时回落 runtimeConfig(未接该解析的调用方保持旧行为)', async () => {
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;

    const env = await buildClaudeEnv(createAuthAdapter(), { subagentModel: 'legacy' }, {});

    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('legacy');
  });

  it('CLAUDE_CODE_SUBAGENT_MODEL 在 strip 名单里,process.env 的继承值不漏给子进程', async () => {
    expect(SENSITIVE_ANTHROPIC_ENV_KEYS).toContain('CLAUDE_CODE_SUBAGENT_MODEL');

    process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'inherited-from-outer-cc-session';

    const env = await buildClaudeEnv(createAuthAdapter(), {}, {});

    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });

  it.each([
    ['default account', undefined],
    ['added subscription account', '/fixture/.claude-second'],
  ] as const)('drops an inherited CLAUDE_SECURESTORAGE_CONFIG_DIR for the %s', async (_label, configDir) => {
    expect(SENSITIVE_ANTHROPIC_ENV_KEYS).toContain('CLAUDE_SECURESTORAGE_CONFIG_DIR');
    vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', '');
    const nativeSubscriptionAccount = configDir
      ? { id: 'fixture', configDir, assertCurrent() {}, readState: async () => ({ authenticated: true }) }
      : undefined;
    const auth = createAuthAdapter(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {});

    const env = await buildClaudeEnv(auth, {}, { nativeCliAuth: true, nativeSubscriptionAccount });

    expect('CLAUDE_SECURESTORAGE_CONFIG_DIR' in env).toBe(false);
    expect(env.CLAUDE_CONFIG_DIR).toBe(configDir);
  });

  it('null 决定要**删掉** behaviorFlags 带进来的同名键(只跳过赋值不够)', async () => {
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;

    const env = await buildClaudeEnv(
      createAuthAdapter(),
      { behaviorFlags: { CLAUDE_CODE_SUBAGENT_MODEL: 'from-flags' } },
      { subagentModel: null },
    );

    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });

  it('keeps native cron disabled even when inherited env or runtime flags try to enable it', async () => {
    process.env.CLAUDE_CODE_DISABLE_CRON = '0';
    const runtimeConfig: AgentRuntimeConfig = {
      behaviorFlags: {
        CLAUDE_CODE_DISABLE_CRON: '0',
      },
    };

    const env = await buildClaudeEnv(
      createAuthAdapter({ CLAUDE_CODE_DISABLE_CRON: '0' }),
      runtimeConfig,
    );

    expect(env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
  });

  it('passes maker model context windows to Claude Code runtime', async () => {
    const env = await buildClaudeEnv(createAuthAdapter(), {}, {
      modelContextWindows: [
        { id: 'qwen/qwen3.7-max', contextWindow: 992_000 },
        { id: 'deepseek/deepseek-v4-pro', contextWindow: 1_048_576 },
      ],
    });

    expect(JSON.parse(env[MODEL_CONTEXT_WINDOWS_ENV] ?? '{}')).toEqual({
      'qwen/qwen3.7-max': 992_000,
      'qwen/qwen3.7-max[1m]': 992_000,
      'deepseek/deepseek-v4-pro': 1_048_576,
      'deepseek/deepseek-v4-pro[1m]': 1_048_576,
    });
  });

  it('大写 [1M] 后缀不再镜像出 [1M][1m] 垃圾键 (#3661)', async () => {
    const env = await buildClaudeEnv(createAuthAdapter(), {}, {
      modelContextWindows: [
        { id: 'claude-opus-4-6[1M]', contextWindow: 1_000_000 },
      ],
    });

    expect(JSON.parse(env[MODEL_CONTEXT_WINDOWS_ENV] ?? '{}')).toEqual({
      'claude-opus-4-6[1M]': 1_000_000,
    });
  });

  it('mirrorOneMillionSuffix=false 的条目只写原样键,不镜像 [1m] (#3661)', async () => {
    const env = await buildClaudeEnv(createAuthAdapter(), {}, {
      modelContextWindows: [
        { id: 'claude-opus-4-6', contextWindow: 1_000_000, mirrorOneMillionSuffix: false },
        { id: 'deepseek/deepseek-v4-pro', contextWindow: 1_048_576 },
      ],
    });

    expect(JSON.parse(env[MODEL_CONTEXT_WINDOWS_ENV] ?? '{}')).toEqual({
      'claude-opus-4-6': 1_000_000,
      'deepseek/deepseek-v4-pro': 1_048_576,
      'deepseek/deepseek-v4-pro[1m]': 1_048_576,
    });
  });

  it('does not inject empty or invalid context windows', async () => {
    const env = await buildClaudeEnv(createAuthAdapter(), {}, {
      modelContextWindows: [
        { id: 'qwen/qwen3.7-max', contextWindow: 0 },
        { id: '', contextWindow: 992_000 },
      ],
    });

    expect(env[MODEL_CONTEXT_WINDOWS_ENV]).toBeUndefined();
  });

  it('tells Claude Code the selected provider model context window', async () => {
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '1000';
    process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '30';

    const env = await buildClaudeEnv(createAuthAdapter(), { autoCompactThresholdPct: 80.4 }, {
      activeModel: 'xai/grok-4.6',
      modelContextWindows: [
        { id: 'xai/grok-4.6', contextWindow: 372_000.4 },
        { id: 'other/model', contextWindow: 992_000 },
      ],
    });

    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('372000');
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('372000');
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');
  });

  it('sets the native working window for a known Claude model and clears inherited windows on reset', async () => {
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '123000';
    const env = await buildClaudeEnv(createAuthAdapter(), {}, {
      activeModel: 'claude-opus-4-6[1m]',
      modelContextWindows: [{ id: 'claude-opus-4-6[1m]', contextWindow: 500_000 }],
    });
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('500000');
    const reset = await buildClaudeEnv(createAuthAdapter(), {}, { activeModel: 'unknown' });
    expect(reset.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  it('matches a catalog model when the active SDK wire id carries [1m]', async () => {
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '1000';

    const env = await buildClaudeEnv(createAuthAdapter(), {}, {
      activeModel: 'z-ai/glm-5.3[1m]',
      modelContextWindows: [{ id: 'z-ai/glm-5.3', contextWindow: 1_000_000 }],
    });

    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000');
  });

  it('does not set a context window when the selected model is provider-unrouted', async () => {
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '1000';
    process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '30';

    const env = await buildClaudeEnv(createAuthAdapter(), { autoCompactThresholdPct: 80 }, {
      activeModel: 'claude-sonnet-5',
      modelContextWindows: [{ id: 'xai/grok-4.6', contextWindow: 372_000 }],
    });

    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');
  });

  describe('built-in Explore inherit cap (CC 2.1.198+)', () => {
    it('disables the cap for non-Claude session models so Explore inherits the parent', async () => {
      for (const activeModel of ['gpt-5.6-sol[1m]', 'codex/gpt-5.6-sol', 'z-ai/glm-5.2[1m]']) {
        const env = await buildClaudeEnv(createAuthAdapter(), {}, { activeModel });
        expect(env[EXPLORE_INHERIT_CAP_DISABLE_ENV], activeModel).toBe('1');
      }
    });

    it('keeps upstream behaviour for Claude-family session models', async () => {
      for (const activeModel of [
        'claude-opus-5[1m]',
        'claude-sonnet-5',
        'claude-haiku-4-5-20251001',
        'claude-fable-5-1',
        'anthropic/claude-fable-5-1',
      ]) {
        const env = await buildClaudeEnv(createAuthAdapter(), {}, { activeModel });
        expect(env[EXPLORE_INHERIT_CAP_DISABLE_ENV], activeModel).toBeUndefined();
      }
    });

    it('does not guess when the spawn model is unknown', async () => {
      const env = await buildClaudeEnv(createAuthAdapter(), {});

      expect(env[EXPLORE_INHERIT_CAP_DISABLE_ENV]).toBeUndefined();
      expect(shouldDisableExploreInheritCap(undefined)).toBe(false);
      expect(shouldDisableExploreInheritCap('   ')).toBe(false);
    });

    it('keeps an explicit override from behaviorFlags or the inherited host env', async () => {
      const flagged = await buildClaudeEnv(
        createAuthAdapter(),
        { behaviorFlags: { [EXPLORE_INHERIT_CAP_DISABLE_ENV]: '0' } },
        { activeModel: 'gpt-5.6-sol[1m]' },
      );
      expect(flagged[EXPLORE_INHERIT_CAP_DISABLE_ENV]).toBe('0');

      process.env[EXPLORE_INHERIT_CAP_DISABLE_ENV] = '0';
      const inherited = await buildClaudeEnv(createAuthAdapter(), {}, {
        activeModel: 'gpt-5.6-sol[1m]',
      });
      expect(inherited[EXPLORE_INHERIT_CAP_DISABLE_ENV]).toBe('0');
    });

    it('applies to the remote spawn env too', async () => {
      const env = await buildClaudeEnv(createAuthAdapter(), {}, {
        mode: 'remote',
        activeModel: 'gpt-5.6-sol[1m]',
      });

      expect(env[EXPLORE_INHERIT_CAP_DISABLE_ENV]).toBe('1');
    });

    it('replaces a Cindy-managed cap flag when the live model crosses the policy boundary', () => {
      const env: Record<string, string> = {
        [EXPLORE_INHERIT_CAP_DISABLE_ENV]: '1',
      };

      applyExploreInheritCapEnv(env, 'claude-fable-5', 'replace');
      expect(env[EXPLORE_INHERIT_CAP_DISABLE_ENV]).toBeUndefined();

      applyExploreInheritCapEnv(env, 'gpt-5.6-sol[1m]', 'replace');
      expect(env[EXPLORE_INHERIT_CAP_DISABLE_ENV]).toBe('1');
    });

    it('keeps an explicit override in if-undefined mode even when replace would flip it', () => {
      const env: Record<string, string> = {
        [EXPLORE_INHERIT_CAP_DISABLE_ENV]: '0',
      };

      applyExploreInheritCapEnv(env, 'gpt-5.6-sol[1m]', 'if-undefined');
      expect(env[EXPLORE_INHERIT_CAP_DISABLE_ENV]).toBe('0');
    });

    it('treats an explicit override as already in sync so live switches do not rebuild', () => {
      const env: Record<string, string> = {
        [EXPLORE_INHERIT_CAP_DISABLE_ENV]: '0',
      };
      expect(exploreInheritCapEnvNeedsSync(env, 'gpt-5.6-sol[1m]')).toBe(false);
      expect(exploreInheritCapEnvNeedsSync(env, 'claude-fable-5')).toBe(false);
      expect(exploreInheritCapEnvNeedsSync({}, 'gpt-5.6-sol[1m]')).toBe(true);
      expect(exploreInheritCapEnvNeedsSync(
        { [EXPLORE_INHERIT_CAP_DISABLE_ENV]: '1' },
        'claude-fable-5',
      )).toBe(true);
    });
  });

  it('defaults command output to plain text across common CLI color controls', async () => {
    delete process.env.NO_COLOR;
    delete process.env.CLICOLOR;
    delete process.env.FORCE_COLOR;
    delete process.env.TERM;
    delete process.env.PSStyle__OutputRendering;

    const env = await buildClaudeEnv(createAuthAdapter(), {});

    expect(env.NO_COLOR).toBe('1');
    expect(env.CLICOLOR).toBe('0');
    expect(env.FORCE_COLOR).toBe('0');
    expect(env.TERM).toBe('dumb');
    expect(env.PSStyle__OutputRendering).toBe('PlainText');
  });

  it('keeps explicit command color environment overrides', async () => {
    process.env.NO_COLOR = '0';
    process.env.CLICOLOR = '1';
    process.env.FORCE_COLOR = '1';
    process.env.TERM = 'xterm-256color';
    process.env.PSStyle__OutputRendering = 'Ansi';

    const env = await buildClaudeEnv(createAuthAdapter(), {});

    expect(env.NO_COLOR).toBe('0');
    expect(env.CLICOLOR).toBe('1');
    expect(env.FORCE_COLOR).toBe('1');
    expect(env.TERM).toBe('xterm-256color');
    expect(env.PSStyle__OutputRendering).toBe('Ansi');
  });

  describe('net debug logging (bound to XDT_CC_DEBUG_NET = Debug 日志开关)', () => {
    const origDebugNet = process.env.XDT_CC_DEBUG_NET;
    const origAnthropicLog = process.env.ANTHROPIC_LOG;
    const origNodeDebug = process.env.NODE_DEBUG;

    function restore(key: string, val: string | undefined): void {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }

    afterEach(() => {
      restore('XDT_CC_DEBUG_NET', origDebugNet);
      restore('ANTHROPIC_LOG', origAnthropicLog);
      restore('NODE_DEBUG', origNodeDebug);
    });

    it('enables NODE_DEBUG without ANTHROPIC_LOG when toggle on', async () => {
      process.env.XDT_CC_DEBUG_NET = '1';
      delete process.env.ANTHROPIC_LOG;
      delete process.env.NODE_DEBUG;

      const env = await buildClaudeEnv(createAuthAdapter(), {});

      expect(env).not.toHaveProperty('ANTHROPIC_LOG');
      expect(env.NODE_DEBUG).toBe('http,https,net,tls');
    });

    it('does not inject NODE_DEBUG when toggle off', async () => {
      delete process.env.XDT_CC_DEBUG_NET;
      delete process.env.ANTHROPIC_LOG;
      delete process.env.NODE_DEBUG;

      const env = await buildClaudeEnv(createAuthAdapter(), {});

      expect(env).not.toHaveProperty('ANTHROPIC_LOG');
      expect(env.NODE_DEBUG).toBeUndefined();
    });

    it.each([
      { toggle: '1', mode: 'local' },
      { toggle: undefined, mode: 'local' },
      { toggle: '1', mode: 'remote' },
    ] as const)(
      'keeps SDK request logs off the stream-json stdout (toggle=$toggle, mode=$mode)',
      async ({ toggle, mode }) => {
        restore('XDT_CC_DEBUG_NET', toggle);
        process.env.ANTHROPIC_LOG = 'debug';

        const env = await buildClaudeEnv(
          createAuthAdapter(),
          { behaviorFlags: { ANTHROPIC_LOG: 'info' } },
          { mode },
        );

        expect(env).not.toHaveProperty('ANTHROPIC_LOG');
      },
    );

    it('removes differently cased ANTHROPIC_LOG names as well', async () => {
      process.env.anthropic_log = 'debug';

      try {
        const env = await buildClaudeEnv(createAuthAdapter(), { behaviorFlags: { Anthropic_Log: 'info' } });

        expect(Object.keys(env).filter((key) => key.toUpperCase() === 'ANTHROPIC_LOG')).toEqual([]);
      } finally {
        delete process.env.anthropic_log;
      }
    });
  });

  describe('ANTHROPIC_BASE_URL endpoint selection', () => {
    const LOOPBACK = 'http://127.0.0.1:54321';
    const UPSTREAM = 'https://llm-proxy.example.com';

    it('local mode uses endpoint (loopback proxy URL)', async () => {
      const env = await buildClaudeEnv(createAuthAdapter(), {
        endpoint: LOOPBACK,
        remoteEndpoint: UPSTREAM,
      });

      expect(env.ANTHROPIC_BASE_URL).toBe(LOOPBACK);
    });

    it('remote mode prefers remoteEndpoint over endpoint (never the local loopback)', async () => {
      const env = await buildClaudeEnv(
        createAuthAdapter(),
        { endpoint: LOOPBACK, remoteEndpoint: UPSTREAM },
        { mode: 'remote' },
      );

      expect(env.ANTHROPIC_BASE_URL).toBe(UPSTREAM);
    });

    it('remote mode falls back to endpoint when remoteEndpoint is unset', async () => {
      const env = await buildClaudeEnv(
        createAuthAdapter(),
        { endpoint: UPSTREAM },
        { mode: 'remote' },
      );

      expect(env.ANTHROPIC_BASE_URL).toBe(UPSTREAM);
    });
  });

  describe('subscription OAuth env boundaries', () => {
    const METADATA_KEYS = [
      'CLAUDE_CODE_OAUTH_SCOPES',
      'CLAUDE_CODE_SUBSCRIPTION_TYPE',
      'CLAUDE_CODE_RATE_LIMIT_TIER',
    ] as const;
    const origOauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const origEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
    const origIdeSkip = process.env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL;
    const origMetadata = new Map(METADATA_KEYS.map((k) => [k, process.env[k]]));

    function restore(key: string, val: string | undefined): void {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }

    afterEach(() => {
      restore('CLAUDE_CODE_OAUTH_TOKEN', origOauthToken);
      restore('CLAUDE_CODE_ENTRYPOINT', origEntrypoint);
      restore('CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL', origIdeSkip);
      for (const [k, v] of origMetadata) restore(k, v);
    });

    it('oauth-spawn: uses the Desktop entrypoint without IDE-specific defaults', async () => {
      process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts';
      delete process.env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL;
      const env = await buildClaudeEnv(
        createAuthAdapter({ CLAUDE_CODE_OAUTH_TOKEN: 'at-live' }),
        {},
      );
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('at-live');
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop');
      expect(env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL).toBeUndefined();
      expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
    });

    it('gateway-key: uses the SDK entrypoint without OAuth or IDE defaults', async () => {
      delete process.env.CLAUDE_CODE_ENTRYPOINT;
      delete process.env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL;
      const env = await buildClaudeEnv(createAuthAdapter({ ANTHROPIC_API_KEY: 'sk-gw' }), {});
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('sdk-ts');
      expect(env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL).toBeUndefined();
    });

    it('合并顺序:process.env 的订阅 token 被剥离,authEnv 注入值存活', async () => {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = 'at-system-leak';
      const injected = await buildClaudeEnv(
        createAuthAdapter({ CLAUDE_CODE_OAUTH_TOKEN: 'at-injected' }),
        {},
      );
      expect(injected.CLAUDE_CODE_OAUTH_TOKEN).toBe('at-injected');

      const notInjected = await buildClaudeEnv(createAuthAdapter({}), {});
      expect(notInjected.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    });

    it('订阅身份元数据 env 同受 strip 防线管辖:继承残留被剥离,authEnv 注入存活', async () => {
      process.env.CLAUDE_CODE_OAUTH_SCOPES = 'user:inference stale:scope';
      process.env.CLAUDE_CODE_SUBSCRIPTION_TYPE = 'stale-pro';
      process.env.CLAUDE_CODE_RATE_LIMIT_TIER = 'stale-tier';
      const bare = await buildClaudeEnv(
        createAuthAdapter({ CLAUDE_CODE_OAUTH_TOKEN: 'at-live' }),
        {},
      );
      expect(bare.CLAUDE_CODE_OAUTH_SCOPES).toBeUndefined();
      expect(bare.CLAUDE_CODE_SUBSCRIPTION_TYPE).toBeUndefined();
      expect(bare.CLAUDE_CODE_RATE_LIMIT_TIER).toBeUndefined();

      const injected = await buildClaudeEnv(
        createAuthAdapter({
          CLAUDE_CODE_OAUTH_TOKEN: 'at-live',
          CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max',
        }),
        {},
      );
      expect(injected.CLAUDE_CODE_SUBSCRIPTION_TYPE).toBe('max');
    });

    it('remote 模式 + gateway-key:env 不含订阅 token(订阅凭证不出本机)', async () => {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = 'at-system-leak';
      const env = await buildClaudeEnv(
        createAuthAdapter({ ANTHROPIC_API_KEY: 'sk-gw' }),
        {},
        { mode: 'remote', credentialMode: 'gateway-key' },
      );
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBe('sk-gw');
      expect(env.HOME).toBeUndefined();
    });
  });

  describe('native CLI auth (Claude subscription)', () => {
    const LOOPBACK = 'http://127.0.0.1:54321';
    const origManaged = process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
    const origEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;

    afterEach(() => {
      if (origManaged === undefined) delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
      else process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = origManaged;
      if (origEntrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
      else process.env.CLAUDE_CODE_ENTRYPOINT = origEntrypoint;
    });

    it('neither routes through the loopback proxy nor marks the provider as host-managed', async () => {
      const env = await buildClaudeEnv(
        createAuthAdapter({}),
        { endpoint: LOOPBACK, behaviorFlags: { ANTHROPIC_BASE_URL: 'https://flag.example.com' } },
        { credentialMode: 'oauth-bearer', nativeCliAuth: true },
      );
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
      expect(env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    });

    it('drops every host-provided credential even if the adapter returns one', async () => {
      delete process.env.CLAUDE_CODE_ENTRYPOINT;
      const env = await buildClaudeEnv(
        createAuthAdapter({
          CLAUDE_CODE_OAUTH_TOKEN: 'at-host',
          CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max',
          ANTHROPIC_API_KEY: 'sk-gw',
          ANTHROPIC_AUTH_TOKEN: 'tok',
          ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer x',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
        }),
        { endpoint: LOOPBACK },
        { credentialMode: 'oauth-bearer', nativeCliAuth: true },
      );
      for (const key of [
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CODE_SUBSCRIPTION_TYPE',
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_CUSTOM_HEADERS',
      ]) {
        expect(env[key]).toBeUndefined();
      }
      expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop');
    });

    it('strips an inherited host-managed marker so the CLI can read its own login', async () => {
      process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
      const native = await buildClaudeEnv(createAuthAdapter({}), {}, { nativeCliAuth: true });
      expect(native.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
      expect(SENSITIVE_ANTHROPIC_ENV_KEYS).toContain('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST');
    });

    it('leaves gateway / provider sessions unchanged', async () => {
      const gateway = await buildClaudeEnv(
        createAuthAdapter({ ANTHROPIC_API_KEY: 'sk-gw' }),
        { endpoint: LOOPBACK },
        { credentialMode: 'gateway-key' },
      );
      expect(gateway.ANTHROPIC_BASE_URL).toBe(LOOPBACK);
      expect(gateway.ANTHROPIC_API_KEY).toBe('sk-gw');
      expect(gateway.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
    });

    it('is ignored for remote spawns', async () => {
      const env = await buildClaudeEnv(
        createAuthAdapter({ ANTHROPIC_API_KEY: 'sk-gw' }),
        { endpoint: LOOPBACK, remoteEndpoint: 'https://gw.example.com' },
        { mode: 'remote', credentialMode: 'gateway-key', nativeCliAuth: true },
      );
      expect(env.ANTHROPIC_BASE_URL).toBe('https://gw.example.com');
      expect(env.ANTHROPIC_API_KEY).toBe('sk-gw');
      expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe('1');
    });
  });

  describe('parallel async env resolution', () => {
    it('starts resolveClaudeToolSearch, resolveLocalEndpoint, and getAuthEnv concurrently', async () => {
      const started: string[] = [];
      let releaseToolSearch!: (value: string) => void;
      let releaseEndpoint!: (value: string) => void;
      let releaseAuthEnv!: (value: Record<string, string>) => void;
      let releaseBarrier!: () => void;
      const allStarted = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      const markStarted = (name: string) => {
        started.push(name);
        if (started.length === 3) releaseBarrier();
      };

      const config: AgentRuntimeConfig = {
        resolveClaudeToolSearch: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              releaseToolSearch = resolve;
              markStarted('toolSearch');
            }),
        ),
        resolveLocalEndpoint: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              releaseEndpoint = resolve;
              markStarted('endpoint');
            }),
        ),
      };
      const auth: AuthAdapter = {
        ...createAuthAdapter(),
        getAuthEnv: vi.fn(
          () =>
            new Promise<Record<string, string>>((resolve) => {
              releaseAuthEnv = resolve;
              markStarted('authEnv');
            }),
        ),
      };

      const pending = buildClaudeEnv(auth, config, {
        mode: 'local',
        credentialMode: 'gateway-key',
      });
      await allStarted;
      expect(started).toEqual(['toolSearch', 'endpoint', 'authEnv']);

      releaseAuthEnv({ ANTHROPIC_API_KEY: 'sk-parallel' });
      releaseEndpoint('http://127.0.0.1:43210');
      releaseToolSearch('auto:5');

      const env = await pending;
      expect(env.ENABLE_TOOL_SEARCH).toBe('auto:5');
      expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:43210');
      expect(env.ANTHROPIC_API_KEY).toBe('sk-parallel');
    });

    it('reuses preResolvedLocalEndpoint for local non-native spawns without invoking resolveLocalEndpoint again', async () => {
      const resolveLocalEndpoint = vi.fn(async () => 'http://127.0.0.1:9999');
      const config: AgentRuntimeConfig = {
        endpoint: 'https://fallback.invalid',
        remoteEndpoint: 'https://remote.invalid',
        resolveLocalEndpoint,
      };

      const localEnv = await buildClaudeEnv(
        createAuthAdapter({ ANTHROPIC_API_KEY: 'sk-local' }),
        config,
        {
          mode: 'local',
          credentialMode: 'provider-oauth',
          preResolvedLocalEndpoint: 'http://127.0.0.1:54321',
        },
      );
      expect(localEnv.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:54321');
      expect(resolveLocalEndpoint).not.toHaveBeenCalled();

      const nativeEnv = await buildClaudeEnv(createAuthAdapter({}), config, {
        mode: 'local',
        nativeCliAuth: true,
        preResolvedLocalEndpoint: 'http://127.0.0.1:54321',
      });
      expect(nativeEnv.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(resolveLocalEndpoint).not.toHaveBeenCalled();

      const remoteEnv = await buildClaudeEnv(createAuthAdapter({}), config, {
        mode: 'remote',
        preResolvedLocalEndpoint: 'http://127.0.0.1:54321',
      });
      expect(remoteEnv.ANTHROPIC_BASE_URL).toBe('https://remote.invalid');
      expect(resolveLocalEndpoint).not.toHaveBeenCalled();
    });

    it('preserves deterministic error precedence (toolSearch -> endpoint -> authEnv) without unhandled rejections', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const endpointErr = new Error('endpoint failed');
        const authErr = new Error('auth failed');
        let rejectEndpoint!: (reason: unknown) => void;
        let rejectAuth!: (reason: unknown) => void;

        const pending1 = buildClaudeEnv(
          {
            ...createAuthAdapter(),
            getAuthEnv: () =>
              new Promise((_, reject) => {
                rejectAuth = reject;
              }),
          },
          {
            resolveLocalEndpoint: () =>
              new Promise((_, reject) => {
                rejectEndpoint = reject;
              }),
          },
          { mode: 'local' },
        );
        await Promise.resolve();
        rejectAuth(authErr);
        await Promise.resolve();
        rejectEndpoint(endpointErr);
        await expect(pending1).rejects.toBe(endpointErr);

        const toolErr = new Error('toolSearch sync failure');
        const pending2 = buildClaudeEnv(
          {
            ...createAuthAdapter(),
            getAuthEnv: async () => {
              throw authErr;
            },
          },
          {
            resolveClaudeToolSearch: () => {
              throw toolErr;
            },
            resolveLocalEndpoint: async () => {
              throw endpointErr;
            },
          },
          { mode: 'local' },
        );
        await expect(pending2).rejects.toBe(toolErr);
        await Promise.resolve();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('overrides shell-inherited CLAUDE_CODE_ARTIFACT with default-off while respecting resolveClaudeArtifact and configDir', async () => {
      const originalArtifact = process.env.CLAUDE_CODE_ARTIFACT;
      process.env.CLAUDE_CODE_ARTIFACT = '1';
      try {
        const defaultOff = await buildClaudeEnv(
          createAuthAdapter({ ANTHROPIC_API_KEY: 'sk-test' }),
          {
            behaviorFlags: { CLAUDE_CODE_ARTIFACT: '0' },
            resolveClaudeArtifact: async () => '0',
          },
          { mode: 'local', credentialMode: 'gateway-key' },
        );
        expect(defaultOff.CLAUDE_CODE_ARTIFACT).toBe('0');

        const resolveClaudeArtifact = vi.fn(async (ctx: { claudeConfigDir?: string }) =>
          ctx.claudeConfigDir === '/tmp/isolated-claude-account' ? '1' : '0',
        );
        const isolatedAccountEnv = await buildClaudeEnv(
          createAuthAdapter({ CLAUDE_CONFIG_DIR: '/tmp/isolated-claude-account' }),
          {
            behaviorFlags: { CLAUDE_CODE_ARTIFACT: '0' },
            resolveClaudeArtifact,
          },
          {
            mode: 'local',
            nativeCliAuth: true,
            nativeSubscriptionAccount: {
              id: 'acct-work',
              configDir: '/tmp/isolated-claude-account',
              defaultProfile: false,
              assertCurrent: () => {},
              readState: async () => ({ authenticated: true }),
            },
          },
        );
        expect(isolatedAccountEnv.CLAUDE_CODE_ARTIFACT).toBe('1');
        expect(resolveClaudeArtifact).toHaveBeenCalledTimes(1);
        expect(resolveClaudeArtifact).toHaveBeenCalledWith(
          expect.objectContaining({
            spawnMode: 'local',
            claudeConfigDir: '/tmp/isolated-claude-account',
          }),
        );

        const dynamicConfigDirResolver = vi.fn(async (ctx: { claudeConfigDir?: string }) =>
          ctx.claudeConfigDir === '/tmp/dynamic-claude-account' ? 'true' : '0',
        );
        const dynamicEnv = await buildClaudeEnv(
          createAuthAdapter({ CLAUDE_CONFIG_DIR: '/tmp/dynamic-claude-account' }),
          {
            behaviorFlags: { CLAUDE_CODE_ARTIFACT: '0' },
            resolveClaudeArtifact: dynamicConfigDirResolver,
          },
          { mode: 'local', nativeCliAuth: true },
        );
        expect(dynamicEnv.CLAUDE_CODE_ARTIFACT).toBe('true');
        expect(dynamicConfigDirResolver).toHaveBeenCalledTimes(2);

        const restrictedResolver = vi.fn(async () => '1');
        const restrictedEnv = await buildClaudeEnv(
          createAuthAdapter({ ANTHROPIC_API_KEY: 'sk-test' }),
          {
            behaviorFlags: { CLAUDE_CODE_ARTIFACT: '0' },
            resolveClaudeArtifact: restrictedResolver,
          },
          { mode: 'local', allowUserSettingsOverride: false },
        );
        expect(restrictedEnv.CLAUDE_CODE_ARTIFACT).toBe('0');
        expect(restrictedResolver).not.toHaveBeenCalled();
      } finally {
        if (originalArtifact === undefined) delete process.env.CLAUDE_CODE_ARTIFACT;
        else process.env.CLAUDE_CODE_ARTIFACT = originalArtifact;
      }
    });
  });
});

describe('applySubagentModelEnv', () => {
  it('非空串 → 设值', () => {
    const env: Record<string, string> = {};
    applySubagentModelEnv(env, ' claude-sonnet-5 ');
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('claude-sonnet-5');
  });

  it('null / 空串 → 删键(明确「不要设」)', () => {
    const withNull: Record<string, string> = { CLAUDE_CODE_SUBAGENT_MODEL: 'stale' };
    applySubagentModelEnv(withNull, null);
    expect('CLAUDE_CODE_SUBAGENT_MODEL' in withNull).toBe(false);

    const withBlank: Record<string, string> = { CLAUDE_CODE_SUBAGENT_MODEL: 'stale' };
    applySubagentModelEnv(withBlank, '   ');
    expect('CLAUDE_CODE_SUBAGENT_MODEL' in withBlank).toBe(false);
  });

  it('undefined → 不动(调用方没做过决定)', () => {
    const env: Record<string, string> = { CLAUDE_CODE_SUBAGENT_MODEL: 'keep' };
    applySubagentModelEnv(env, undefined);
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('keep');
  });

  it('会话启动路径的用法:env 先建好(可能带残留),判定后回来覆盖或删除', () => {
    const env: Record<string, string> = { CLAUDE_CODE_SUBAGENT_MODEL: 'leftover' };
    applySubagentModelEnv(env, 'xai/grok-4.5');
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('xai/grok-4.5');
    applySubagentModelEnv(env, null);
    expect('CLAUDE_CODE_SUBAGENT_MODEL' in env).toBe(false);
  });
});

describe('applyClaudeContextWindow', () => {
  it('omits CLAUDE_AUTOCOMPACT_PCT_OVERRIDE for engine-native default on windows >= 100K', () => {
    const env: Record<string, string> = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80' };
    applyClaudeContextWindow(env, 400_000, undefined);
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000');
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();

    const env1m: Record<string, string> = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' };
    applyClaudeContextWindow(env1m, 1_000_000, undefined);
    expect(env1m.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('1000000');
    expect(env1m.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
  });

  it('scales CLAUDE_AUTOCOMPACT_PCT_OVERRIDE below Claude 100K floor even in engine-native mode', () => {
    const env: Record<string, string> = {};
    applyClaudeContextWindow(env, 50_000, undefined);
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('50000');
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('50');
  });

  it('applies explicit custom percentage on >= 100K windows and scales it below 100K', () => {
    const env400k: Record<string, string> = {};
    applyClaudeContextWindow(env400k, 400_000, 80);
    expect(env400k.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000');
    expect(env400k.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');

    const env50k: Record<string, string> = {};
    applyClaudeContextWindow(env50k, 50_000, 80);
    expect(env50k.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('50000');
    expect(env50k.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('40');
  });
});
