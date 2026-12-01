import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cindy-credential-switch-test' } }));
vi.mock('original-fs', async () => {
  const fs = await import('node:fs');
  return { ...fs, default: fs };
});
vi.mock('electron-store', () => ({ default: class {
  get(): unknown { return undefined; }
  set(): void {}
  delete(): void {}
} }));

const nativeLogin = vi.hoisted(() => ({ connected: false }));
const toolSearchOverride = vi.hoisted(() => vi.fn<() => string | undefined>());
vi.mock('../claude-user-tool-search.js', () => ({ readUserToolSearchOverride: toolSearchOverride }));
vi.mock('../claude-native-auth.js', () => ({ hasClaudeNativeLogin: () => nativeLogin.connected }));

import {
  codexImportedThreadModelProviderId,
  isCodexThreadModelProviderIdentityMismatch,
  prepareLocalSessionCredentialModeSwitch,
  prepareLocalCodexCredentialModeSwitch,
  shouldCloseSessionForCredentialSwitch,
  type PrepareLocalCodexCredentialModeSwitchInput,
} from '../codex-credential-switch.js';
import { rehydrateCloseSuppression } from '../rehydrateCloseSuppression.js';
import { setActiveCatalog } from '../active-catalog.js';

afterEach(() => {
  toolSearchOverride.mockReset();
  rehydrateCloseSuppression.resetForTest();
  setActiveCatalog(BUNDLED_CATALOG);
  nativeLogin.connected = false;
});

describe('shouldCloseSessionForCredentialSwitch codex mode', () => {
  it('closes local Codex sessions when switching between XD key and OpenAI OAuth', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: 'openai',
      currentModel: 'codex/gpt-5.5',
      nextModel: 'gpt-5.4',
    })).toBe(true);
  });

  it('closes a proxy-active OAuth Codex session when switching to XD gateway routing (远端压缩身份边界)', () => {
    // 订阅直连 thread 以 OpenAI 身份 provider 创建(远端压缩),身份 thread 级冻结;
    // 切到网关路由必须关会话重建,否则远端压缩请求会打到不支持它的上游(硬失败)。
    // host 仍复用(方案 A 的 host 级放宽不变),只是本会话关闭重建。
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'openai',
      nextProviderId: 'xd',
      currentModel: 'gpt-5.4',
      nextModel: 'codex/gpt-5.5',
      currentCodexProxyActive: true,
    })).toBe(true);
  });

  it('keeps a proxy-active gateway Codex session for pure gateway model changes', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: 'xd',
      currentModel: 'codex/gpt-5.5',
      nextModel: 'codex/gpt-5.4',
      currentCodexProxyActive: true,
    })).toBe(false);
  });

  // 导入的外部 Codex 线程记录的是 openai，Cindy 按路由身份恢复会被拒绝（会话导入 #新导入器）。
  it.each([
    ['xd', 'openai/gpt-6.1-sol', 'cindy_gateway'],
    ['xd', 'codex/gpt-5.5', 'cindy_codex'],
    ['openai', 'gpt-5.4', 'cindy_openai'],
  ])('tags an imported thread with the identity Cindy resumes %s %s under', (providerId, model, expected) => {
    const identity = codexImportedThreadModelProviderId({ providerId, model });
    expect(identity).toBe(expected);
    expect(isCodexThreadModelProviderIdentityMismatch({ agentKind: 'codex',
      currentProviderId: providerId, nextProviderId: providerId, currentModel: model, nextModel: model,
      currentCodexProxyActive: true, currentCodexThreadModelProviderId: identity,
    })).toBe(false);
  });

  it('keeps a task on its sticky native summary fallback', () => {
    expect(isCodexThreadModelProviderIdentityMismatch({ agentKind: 'codex',
      currentProviderId: 'xd', nextProviderId: 'xd', currentModel: 'codex/gpt-6-astra', nextModel: 'codex/gpt-6-astra',
      currentCodexProxyActive: true, currentCodexThreadModelProviderId: 'cindy_summary',
    })).toBe(false);
  });

  it('keeps a matching Cindy Codex remote-compaction thread for Cindy codex model changes', () => {
    const input = {
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: 'xd',
      currentModel: 'codex/gpt-5.5',
      nextModel: 'codex/gpt-5.6-sol',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'cindy_codex',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  it('keeps a local-compaction Cindy Codex thread when its independent subagent is incompatible', () => {
    const input = {
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: 'xd',
      currentModel: 'codex/gpt-5.5',
      nextModel: 'codex/gpt-5.6-sol',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'cindy_gateway',
      currentCodexCindyRemoteCompactionCompatible: false,
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  it('keeps a proxy-active OAuth Codex session for oauth-family model changes', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'openai',
      nextProviderId: 'openai',
      currentModel: 'gpt-5.4',
      nextModel: 'gpt-5.5',
      currentCodexProxyActive: true,
    })).toBe(false);
    // 隐式来源两侧,注入形态解析同为 oauth 家族 → 不跨边界,保持热切。
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: null,
      nextProviderId: null,
      currentModel: 'gpt-5.4',
      nextModel: 'gpt-5.5',
      currentCodexProxyActive: true,
      codexAuthInjection: 'oauth-bearer',
    })).toBe(false);
  });

  it('closes when the live thread is still OpenAI even if the provider store already says DeepSeek', () => {
    // 现场回归:provider store 已被选择器提前写成新来源,仅比较 current/next 会误判为
    // 同一家族；thread/start 的实际响应仍是 cindy_openai,必须以它为准重建。
    const input = {
      agentKind: 'codex',
      currentProviderId: 'deepseek',
      nextProviderId: 'deepseek',
      currentModel: 'deepseek/deepseek-v4-pro',
      nextModel: 'deepseek/deepseek-v4-pro',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'cindy_openai',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(true);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(true);
  });

  it('keeps a matching gateway thread when the provider store already says DeepSeek', () => {
    const input = {
      agentKind: 'codex',
      currentProviderId: 'deepseek',
      nextProviderId: 'deepseek',
      currentModel: 'deepseek/deepseek-v4-pro',
      nextModel: 'deepseek/deepseek-v4-pro',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'cindy_gateway',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  it('rebuilds when the live thread reports a non-Cindy provider before switching to Cindy', () => {
    // Older app-server/provider combinations report `openai` or a vendor id
    // instead of Cindy's cindy_* aliases. That is still a sticky thread
    // identity; hot-switching would reuse response items that the Cindy route
    // cannot resolve (`Item ... not found`, store=false).
    const input = {
      agentKind: 'codex',
      currentProviderId: 'openai',
      nextProviderId: 'xd',
      currentModel: 'gpt-5.4',
      nextModel: 'codex/gpt-5.5',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'openai',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(true);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(true);
  });

  it('keeps a raw provider identity for same-provider model changes', () => {
    const input = {
      agentKind: 'codex',
      currentProviderId: 'openai',
      nextProviderId: 'openai',
      currentModel: 'gpt-5.4',
      nextModel: 'gpt-5.5',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'openai',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  it('matches a raw OpenAI identity for an account-specific Codex provider id', () => {
    const account = buildUserProvider({
      id: 'openai-account', name: 'OpenAI account',
      auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [] } },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, account],
    });
    const input = {
      agentKind: 'codex',
      currentProviderId: 'openai',
      nextProviderId: 'openai-account',
      currentModel: 'gpt-5.4',
      nextModel: 'gpt-5.5',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'openai',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  // #11639: a split OpenAI subscription copies builtin oauth auth and adds
  // subscriptionPool, without auth.native. Its live thread is still cindy_openai.
  it('keeps a split OpenAI subscription on the builtin OpenAI thread family', () => {
    const openai = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'openai');
    expect(openai?.auth.native).toBeUndefined();
    const splitId = 'openai-sub-12345678';
    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers,
        { ...openai!, id: splitId, name: 'Work', subscriptionPool: 'openai' },
      ],
    });
    const input = {
      agentKind: 'codex' as const,
      currentProviderId: splitId,
      nextProviderId: splitId,
      currentModel: 'gpt-6.2-sol',
      nextModel: 'gpt-6.2-sol',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'cindy_openai',
    };
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
    expect(isCodexThreadModelProviderIdentityMismatch({
      ...input,
      currentCodexThreadModelProviderId: 'cindy_gateway',
    })).toBe(true);
  });

  it('keeps a raw OpenAI identity for the implicit OAuth route', () => {
    const input = {
      agentKind: 'codex',
      currentProviderId: null,
      nextProviderId: null,
      currentModel: 'gpt-5.4',
      nextModel: 'gpt-5.5',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'openai',
      codexAuthInjection: 'oauth-bearer',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  it('matches raw Azure identity for a renamed Azure preset connection', () => {
    const preset = BUNDLED_CATALOG.presets!.find((entry) => entry.id === 'azure-openai-responses')!;
    const account = buildUserProvider({
      id: 'azure-openai', name: 'Azure account',
      auth: { method: 'apiKey' },
      runtimes: { codex: { ...preset.runtimes.codex!, catalogPresetId: preset.id } },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry, presets: BUNDLED_CATALOG.presets });
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const input = {
      agentKind: 'codex',
      currentProviderId: 'azure-openai',
      nextProviderId: 'azure-openai',
      currentModel: 'gpt-4.1',
      nextModel: 'gpt-4.1',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'azure',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  it('matches raw source identity for a renamed official preset connection', () => {
    const preset = BUNDLED_CATALOG.presets!.find((entry) => entry.id === 'openai-api')!;
    const account = buildUserProvider({
      id: 'openai-api-account', name: 'OpenAI API account',
      auth: { method: 'apiKey' },
      runtimes: { codex: { ...preset.runtimes.codex!, catalogPresetId: preset.id } },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry, presets: BUNDLED_CATALOG.presets });
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, account] });
    const input = {
      agentKind: 'codex',
      currentProviderId: 'openai-api-account',
      nextProviderId: 'openai-api-account',
      currentModel: 'gpt-4.1',
      nextModel: 'gpt-4.1',
      currentCodexProxyActive: true,
      currentCodexThreadModelProviderId: 'openai',
    } as const;
    expect(isCodexThreadModelProviderIdentityMismatch(input)).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(false);
  });

  it('still closes a gateway Codex session when switching to OAuth on a proxy-active host', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: 'openai',
      currentModel: 'codex/gpt-5.5',
      nextModel: 'gpt-5.4',
      currentCodexProxyActive: true,
    })).toBe(true);
  });

  it('closes when the default codex model host switches to a custom fallback provider', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: null,
      nextProviderId: 'openrouter',
      currentModel: 'codex/gpt-5.5',
      nextModel: 'meta/llama-4',
    })).toBe(true);
  });

  it('keeps the session when provider route changes but credential mode stays gateway key', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: null,
      currentModel: 'codex/gpt-5.5',
      nextModel: 'codex/gpt-5.5',
    })).toBe(false);
  });

  it('closes existing Codex sessions when switching into xAI provider OAuth without a proxy-active host', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: 'xai',
      currentModel: 'gpt-5.4',
      nextModel: 'xai/grok-4.3',
    })).toBe(true);
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'openai',
      nextProviderId: 'xai',
      currentModel: 'gpt-5.4',
      nextModel: 'xai/grok-4.3',
    })).toBe(true);
  });

  it('keeps gateway-family Codex sessions when switching into xAI provider OAuth on a proxy-active host', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xd',
      nextProviderId: 'xai',
      currentModel: 'gpt-5.4',
      nextModel: 'xai/grok-4.3',
      currentCodexProxyActive: true,
    })).toBe(false);
    // 隐式来源 + env-key spawn:解析为 gateway 家族,不涉及远端压缩身份,保持热切。
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: null,
      nextProviderId: 'xai',
      currentModel: 'gpt-5.4',
      nextModel: 'xai/grok-4.3',
      currentCodexProxyActive: true,
      codexAuthInjection: 'env-key',
    })).toBe(false);
  });

  it('closes oauth-family Codex sessions when switching into xAI provider OAuth on a proxy-active host (远端压缩身份边界)', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'openai',
      nextProviderId: 'xai',
      currentModel: 'gpt-5.4',
      nextModel: 'xai/grok-4.3',
      currentCodexProxyActive: true,
    })).toBe(true);
    // 隐式来源 + oauth spawn:解析为订阅家族(thread 是 OpenAI 身份)→ 必须关会话重建。
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: null,
      nextProviderId: 'xai',
      currentModel: 'gpt-5.4',
      nextModel: 'xai/grok-4.3',
      currentCodexProxyActive: true,
      codexAuthInjection: 'oauth-bearer',
    })).toBe(true);
    // 隐式来源且未提供注入形态:无法证明不跨边界 → 保守关闭。
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: null,
      nextProviderId: null,
      currentModel: 'gpt-5.4',
      nextModel: 'xai/grok-4.3',
      currentCodexProxyActive: true,
    })).toBe(true);
  });

  it('closes when switching from xAI provider OAuth host back to gateway/OpenAI credentials', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xai',
      nextProviderId: 'xd',
      currentModel: 'xai/grok-4.3',
      nextModel: 'gpt-5.4',
    })).toBe(true);
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      currentProviderId: 'xai',
      nextProviderId: 'openai',
      currentModel: 'xai/grok-4.3',
      nextModel: 'gpt-5.4',
    })).toBe(true);
  });

  it('does not close remote Codex sessions', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'codex',
      remoteHostId: 'remote-1',
      currentProviderId: 'xd',
      nextProviderId: 'openai',
      currentModel: 'codex/gpt-5.5',
      nextModel: 'gpt-5.4',
    })).toBe(false);
  });
});

describe('shouldCloseSessionForCredentialSwitch Pi routing', () => {
  it('leaves cross-provider viability to the Pi runtime', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      currentProviderId: 'xai',
      nextProviderId: 'openai',
      currentModel: 'grok-4.6',
      nextModel: 'gpt-5.6-sol',
    })).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      currentProviderId: 'openai',
      nextProviderId: 'xai',
      currentModel: 'gpt-5.6-sol',
      nextModel: 'grok-4.6',
    })).toBe(false);
  });

  it('does not infer a restart from native and gateway identities', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      currentProviderId: 'xai',
      nextProviderId: 'xd',
      currentModel: 'grok-4.6',
      nextModel: 'gpt-5.6-sol',
    })).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      currentProviderId: 'xd',
      nextProviderId: 'xai',
      currentModel: 'gpt-5.6-sol',
      nextModel: 'grok-4.6',
    })).toBe(false);
  });

  it('keeps a live Pi process for same-family model changes', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      currentProviderId: 'xai',
      nextProviderId: 'xai',
      currentModel: 'grok-4.6',
      nextModel: 'grok-4.5',
    })).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      currentProviderId: 'openai',
      nextProviderId: 'openai',
      currentModel: 'gpt-5.6-sol',
      nextModel: 'gpt-5.4',
    })).toBe(false);
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      currentProviderId: 'xd',
      nextProviderId: 'cindy',
      currentModel: 'gpt-5.6-sol',
      nextModel: 'gpt-5.4',
    })).toBe(false);
  });

  it('does not close remote Pi sessions for proxy-identity switches', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'pi',
      remoteHostId: 'remote-1',
      currentProviderId: 'xai',
      nextProviderId: 'openai',
      currentModel: 'grok-4.6',
      nextModel: 'gpt-5.6-sol',
    })).toBe(false);
  });
});

describe('shouldCloseSessionForCredentialSwitch', () => {
  it('restarts Claude when switching between custom connections with different deferred tool support', () => {
    const providers = [false, true].map(supportsDeferredTools => buildUserProvider({
      id: supportsDeferredTools ? 'deferred' : 'inline', name: 'Messages', runtimes: { 'claude-code': {
        baseUrl: 'https://example.test', models: [{ id: 'local', name: 'Local' }], supportsDeferredTools,
      } },
    }));
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, ...providers] });
    const input = { agentKind: 'claude-code' as const,
      currentProviderId: providers[1]!.id, nextProviderId: providers[0]!.id, currentModel: 'local', nextModel: 'local',
    };
    expect(shouldCloseSessionForCredentialSwitch(input)).toBe(true);
    toolSearchOverride.mockReturnValue('false');
    expect(shouldCloseSessionForCredentialSwitch({ ...input, appliedClaudeToolSearch: 'true' })).toBe(true);
    for (const override of ['true', 'false', 'auto:10']) {
      toolSearchOverride.mockReturnValue(override);
      expect(shouldCloseSessionForCredentialSwitch({ ...input, appliedClaudeToolSearch: override })).toBe(false);
    }
    toolSearchOverride.mockReturnValue(undefined);
    expect(shouldCloseSessionForCredentialSwitch({ ...input, appliedClaudeToolSearch: 'auto:10' })).toBe(true);
    expect(shouldCloseSessionForCredentialSwitch({ ...input, appliedClaudeToolSearch: 'false' })).toBe(false);
  });
  it('closes local Claude sessions when switching from XD key to Anthropic OAuth', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'claude-code',
      currentProviderId: 'xd',
      nextProviderId: 'anthropic',
      currentModel: 'claude-sonnet-4-6',
      nextModel: 'claude-opus-4-8',
    })).toBe(true);
  });

  describe('未指定来源的会话可能跑在本机 Claude Code 登录上', () => {
    const implicit = (next: { providerId: string | null; model: string }, current = 'claude-opus-4-7') => ({
      agentKind: 'claude-code' as const,
      currentProviderId: null,
      nextProviderId: next.providerId,
      currentModel: current,
      nextModel: next.model,
    });

    it('订阅已连接:隐式会话换到显式来源、或在 Claude 与非 Claude 模型间切换,都重建', () => {
      nativeLogin.connected = true;
      expect(shouldCloseSessionForCredentialSwitch(implicit({ providerId: 'xd', model: 'claude-opus-4-7' }))).toBe(true);
      expect(shouldCloseSessionForCredentialSwitch(implicit({ providerId: null, model: 'glm-5' }))).toBe(true);
      expect(shouldCloseSessionForCredentialSwitch({
        agentKind: 'claude-code', currentProviderId: 'xd', nextProviderId: null,
        currentModel: 'claude-opus-4-7', nextModel: 'claude-opus-4-7',
      })).toBe(true);
    });

    it('订阅已连接:隐式会话内 Claude 模型之间切换可热切', () => {
      nativeLogin.connected = true;
      expect(shouldCloseSessionForCredentialSwitch(implicit({ providerId: null, model: 'claude-sonnet-4-6' }))).toBe(false);
    });

    it('没连订阅:行为与改动前一致,不因此重建', () => {
      expect(shouldCloseSessionForCredentialSwitch(implicit({ providerId: null, model: 'glm-5' }))).toBe(false);
      expect(shouldCloseSessionForCredentialSwitch(implicit({ providerId: null, model: 'claude-sonnet-4-6' }))).toBe(false);
      expect(shouldCloseSessionForCredentialSwitch({
        agentKind: 'claude-code', currentProviderId: 'xd', nextProviderId: 'xd',
        currentModel: 'claude-opus-4-7', nextModel: 'claude-sonnet-4-6',
      })).toBe(false);
    });

    it('两侧都是显式来源:不受订阅连接状态影响', () => {
      nativeLogin.connected = true;
      expect(shouldCloseSessionForCredentialSwitch({
        agentKind: 'claude-code', currentProviderId: 'xd', nextProviderId: 'xd',
        currentModel: 'claude-opus-4-7', nextModel: 'claude-sonnet-4-6',
      })).toBe(false);
    });
  });

  it('does not close remote Claude sessions for provider switches', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'claude-code',
      remoteHostId: 'remote-1',
      currentProviderId: 'xd',
      nextProviderId: 'anthropic',
      currentModel: 'claude-sonnet-4-6',
      nextModel: 'claude-opus-4-8',
    })).toBe(false);
  });
});

describe('prepareLocalSessionCredentialModeSwitch', () => {
  it('soft-closes only the target local session', async () => {
    const sideEffect = vi.fn(async () => undefined);
    const closeSession = vi.fn(async (sessionId: string) => {
      await rehydrateCloseSuppression.runOnCloseSideEffects(sessionId, sideEffect);
    });
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [
        {
          id: 'target-claude',
          agentKind: 'claude-code',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
        {
          id: 'other-codex',
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    const result = await prepareLocalSessionCredentialModeSwitch({
      maker,
      sessionId: 'target-claude',
    });

    expect(result).toEqual({ closedSessionIds: ['target-claude'] });
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith('target-claude', 'runtime-refresh');
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('fails closed instead of closing the target session when it is busy', async () => {
    const closeSession = vi.fn(async () => undefined);
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [
        {
          id: 'busy-claude',
          agentKind: 'claude-code',
          remoteHostId: null,
          isTurnRunning: () => true,
        },
      ],
      closeSession,
    };

    await expect(prepareLocalSessionCredentialModeSwitch({
      maker,
      sessionId: 'busy-claude',
    })).rejects.toThrow(/busy-claude/);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('does not close the target session when the switch is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const closeSession = vi.fn(async () => undefined);
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [{
        id: 'aborted-claude',
        agentKind: 'claude-code',
        remoteHostId: null,
        isTurnRunning: () => false,
      }],
      closeSession,
    };

    await expect(prepareLocalSessionCredentialModeSwitch({
      maker,
      sessionId: 'aborted-claude',
      signal: controller.signal,
    })).rejects.toThrow(/aborted/);
    expect(closeSession).not.toHaveBeenCalled();
  });
});

describe('prepareLocalCodexCredentialModeSwitch', () => {
  it('soft-closes idle local Codex sessions without running rehydrate side-effects', async () => {
    const sideEffect = vi.fn(async () => undefined);
    const closeSession = vi.fn(async (sessionId: string) => {
      await rehydrateCloseSuppression.runOnCloseSideEffects(sessionId, sideEffect);
    });
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [
        {
          id: 'local-codex-1',
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
        {
          id: 'remote-codex-1',
          agentKind: 'codex',
          remoteHostId: 'remote-1',
          isTurnRunning: () => false,
        },
        {
          id: 'local-claude-1',
          agentKind: 'claude-code',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    const result = await prepareLocalCodexCredentialModeSwitch({ maker });

    expect(result).toEqual({ closedSessionIds: ['local-codex-1'] });
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith('local-codex-1', 'runtime-refresh');
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('fails closed instead of closing sessions when any local Codex session is busy', async () => {
    const closeSession = vi.fn(async () => undefined);
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [
        {
          id: 'busy-codex-1',
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    await expect(prepareLocalCodexCredentialModeSwitch({
      maker,
      isSessionInTurn: (sessionId) => sessionId === 'busy-codex-1',
    })).rejects.toThrow(/busy-codex-1/);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('does not close local Codex sessions when the switch is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const closeSession = vi.fn(async () => undefined);
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [{
        id: 'aborted-codex',
        agentKind: 'codex',
        remoteHostId: null,
        isTurnRunning: () => false,
      }],
      closeSession,
    };

    await expect(prepareLocalCodexCredentialModeSwitch({
      maker,
      signal: controller.signal,
    })).rejects.toThrow(/aborted/);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('includes the switch direction in the busy error message when modes are provided', async () => {
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [
        {
          id: 'busy-codex-1',
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => true,
        },
      ],
      closeSession: vi.fn(async () => undefined),
    };

    // 方向是日志里唯一的"为什么要切"现场证据(2026-07-03 排队假死排查因缺它多绕一轮)。
    await expect(prepareLocalCodexCredentialModeSwitch({
      maker,
      fromMode: 'oauth-bearer',
      toMode: 'gateway-key',
    })).rejects.toThrow(/\(oauth-bearer -> gateway-key\).*busy-codex-1/);
  });

  it('shows the effective mode with the registered raw value when they differ', async () => {
    const maker: PrepareLocalCodexCredentialModeSwitchInput['maker'] = {
      listActiveSessions: () => [
        {
          id: 'busy-codex-1',
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => true,
        },
      ],
      closeSession: vi.fn(async () => undefined),
    };

    // 隐式来源 host 的原始登记值是 undefined(显示成 fallback),归一化生效形态才说明
    // 实际钥匙(2026-07-04 实排:"fallback -> gateway-key" 还得 ps 看进程参数确认)。
    await expect(prepareLocalCodexCredentialModeSwitch({
      maker,
      fromModeEffective: 'oauth-bearer',
      toMode: 'gateway-key',
    })).rejects.toThrow(/\(oauth-bearer\(registered: fallback\) -> gateway-key\).*busy-codex-1/);
  });
});


describe('Codex host-scoped credential coordination', () => {
  it('soft-closes all selected gateway hosts while preserving busy siblings and history resources', async () => {
    const sideEffect = vi.fn(async () => undefined);
    const closeSession = vi.fn(async (sessionId: string) => {
      await rehydrateCloseSuppression.runOnCloseSideEffects(sessionId, sideEffect);
    });
    const result = await prepareLocalCodexCredentialModeSwitch({
      hostKeys: ['local', 'local-custom-context:gateway:external-auth'],
      maker: {
        listActiveSessions: () => [
          { id: 'shared', agentKind: 'codex', isTurnRunning: () => false },
          { id: 'isolated', agentKind: 'codex', codexHostKey: 'local-custom-context:gateway:external-auth', isTurnRunning: () => false },
          { id: 'oauth', agentKind: 'codex', codexHostKey: 'local-account:openai:oauth', isTurnRunning: () => true },
          { id: 'remote', agentKind: 'codex', remoteHostId: 'ssh', isTurnRunning: () => true },
        ],
        closeSession,
      },
    });
    expect(result.closedSessionIds).toEqual(['shared', 'isolated']);
    expect(closeSession.mock.calls.map(([id]) => id)).toEqual(['shared', 'isolated']);
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('refuses the entire key refresh before closing any selected busy host', async () => {
    const closeSession = vi.fn(async () => undefined);
    await expect(prepareLocalCodexCredentialModeSwitch({
      hostKeys: ['local', 'local:external-auth'],
      maker: {
        listActiveSessions: () => [
          { id: 'idle', agentKind: 'codex', codexHostKey: 'local', isTurnRunning: () => false },
          { id: 'busy', agentKind: 'codex', codexHostKey: 'local:external-auth', isTurnRunning: () => true },
        ],
        closeSession,
      },
    })).rejects.toThrow(/busy/);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('does not close sessions when no host uses the rotated key', async () => {
    const closeSession = vi.fn(async () => undefined);
    const result = await prepareLocalCodexCredentialModeSwitch({
      hostKeys: [],
      maker: {
        listActiveSessions: () => [{ id: 'oauth', agentKind: 'codex', isTurnRunning: () => true }],
        closeSession,
      },
    });
    expect(result.closedSessionIds).toEqual([]);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it.each(['local', 'local:external-auth'])('does not block or close a busy sibling when replacing %s', async (hostKey) => {
    const sibling = hostKey === 'local' ? 'local:external-auth' : 'local';
    const closeSession = vi.fn(async () => undefined);
    const result = await prepareLocalCodexCredentialModeSwitch({
      hostKey,
      maker: {
        listActiveSessions: () => [
          { id: 'target', agentKind: 'codex', codexHostKey: hostKey, isTurnRunning: () => false },
          { id: 'sibling', agentKind: 'codex', codexHostKey: sibling, isTurnRunning: () => true },
        ],
        closeSession,
      },
    });
    expect(result.closedSessionIds).toEqual(['target']);
    expect(closeSession).toHaveBeenCalledExactlyOnceWith('target', 'runtime-refresh');
  });
});
