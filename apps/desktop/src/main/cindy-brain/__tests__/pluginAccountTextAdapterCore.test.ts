import { describe, expect, it, vi } from 'vitest';
import type { Provider } from '@cindy/model-providers';
import { GHOST_PIPE_CALL_MAX_TOTAL_MS } from '../../../shared/ghost.js';
import {
  createPluginAccountTextAdapter,
  formatHostAccountDisplayLabel,
  isSubscriptionAccountTextRouteAvailable,
  type PluginAccountTextAdapterPorts,
} from '../pluginAccountTextAdapterCore.js';

function makeOpenAiProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'openai',
    name: 'OpenAI',
    source: 'builtin',
    agents: ['codex'],
    subscriptionPool: 'openai',
    auth: { method: 'oauth', native: 'codex' },
    routing: {
      codex: { upstream: 'https://chatgpt.com/backend-api/codex', authStrategy: 'oauth-token', wireProtocol: 'openai-responses' },
    },
    models: {
      codex: [{ id: 'gpt-5', name: 'GPT-5' }],
    },
    ...overrides,
  } as Provider;
}

function makeUserProvider(): Provider {
  return {
    id: 'my-api',
    name: 'My Custom API',
    source: 'user',
    agents: ['codex', 'pi'],
    auth: {},
    routing: {
      codex: { upstream: 'https://api.example.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' },
    },
    models: {
      codex: [{ id: 'custom-model', name: 'Custom Model' }],
    },
  } as Provider;
}

function makeXdProvider(): Provider {
  return {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin',
    agents: ['codex'],
    auth: {},
    routing: {
      codex: { upstream: 'https://gateway.example.com', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' },
    },
    models: {
      codex: [{ id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek Flash' }],
    },
  } as Provider;
}

function makePorts(overrides: Partial<PluginAccountTextAdapterPorts> = {}): PluginAccountTextAdapterPorts {
  return {
    ownerScopeKey: () => 'owner-a',
    getGhost: () => ({
      instanceKey: 'inst-1',
      dir: '/plugins/demo',
      approval: { revision: 'r1' },
      enabled: true,
      manifest: { name: 'Demo Plugin' },
      iconDataUrl: 'data:image/png;base64,AAA',
    }),
    getLocale: () => 'zh-TW',
    getProviders: () => [makeOpenAiProvider(), makeUserProvider(), makeXdProvider()],
    isProviderRouteMutationInProgress: () => false,
    isProviderModelRouteDisabled: () => false,
    readEvaluationSubscriptionUsage: async () => ({
      accounts: [
        { provider: 'openai', providerId: 'openai', accountId: 'slot-paused', status: 'connected', plan: { type: 'plus' } },
        { provider: 'openai', providerId: 'openai', accountId: 'slot-aliased', status: 'connected', plan: { type: 'pro' } },
        { provider: 'openai', providerId: 'openai', accountId: 'slot-email', status: 'connected', plan: { type: 'team' } },
        { provider: 'openai', providerId: 'openai', accountId: 'slot-opaque', status: 'connected', plan: { type: 'plus' } },
      ],
    }),
    evaluationAccountInfo: (_providerId, accountId, model) => {
      if (model !== 'gpt-5') return undefined;
      if (accountId === 'slot-paused') return undefined;
      if (accountId === 'slot-aliased') return { identity: 'id-aliased', label: 'secret.user@corp.example' };
      if (accountId === 'slot-email') return { identity: 'id-email', label: 'abcdef@corp.example' };
      if (accountId === 'slot-opaque') return { identity: 'id-opaque', label: 'opaque-internal-id' };
      return undefined;
    },
    readSubscriptionAccountName: (_provider, accountId) => accountId === 'slot-aliased' ? '工作\n主力' : undefined,
    requestForm: vi.fn(async (_ghostId, spec) => {
      const field = spec.fields[0];
      if (!field || field.type !== 'select') throw new Error('expected select');
      return { ok: true as const, value: { outcome: 'submit' as const, values: { account: field.options[0].value } } };
    }),
    generate: vi.fn(async (prompt, opts) => {
      opts.evaluation?.selected(opts.evaluation.accountId);
      await opts.onUsage?.({ inputTokens: 3, outputTokens: 2 }, {});
      return { ok: true as const, providerId: opts.providerId, model: opts.model!, text: prompt, transport: 'codex-responses' as const };
    }),
    holdPipeCall: vi.fn(),
    releasePipeCall: vi.fn(),
    log: { warn: vi.fn() },
    ...overrides,
  };
}

describe('formatHostAccountDisplayLabel', () => {
  it('prefers sanitized custom alias over identity label and omits raw ids', () => {
    expect(formatHostAccountDisplayLabel({
      customAlias: '  工作\u0007\nPro  ',
      identityLabel: 'abcdef@corp.example',
      planType: 'pro',
      chinese: true,
    })).toBe('工作 Pro');
  });

  it('masks email with a single leading char and never leaks full local part', () => {
    expect(formatHostAccountDisplayLabel({
      identityLabel: 'abcdef@corp.example',
      planType: 'plus',
      chinese: false,
    })).toBe('a•••@corp.example · plus');
    expect(formatHostAccountDisplayLabel({
      identityLabel: 'a@corp.example',
      chinese: false,
    })).toBe('•••@corp.example');
  });

  it('uses generic localized label for non-email identity instead of raw ids', () => {
    expect(formatHostAccountDisplayLabel({
      identityLabel: 'internal-acct-98765',
      planType: 'team',
      chinese: true,
    })).toBe('OpenAI 账号 · team');
    expect(formatHostAccountDisplayLabel({
      chinese: false,
    })).toBe('OpenAI account');
  });
});

describe('isSubscriptionAccountTextRouteAvailable', () => {
  const basePorts = {
    isProviderRouteMutationInProgress: () => false,
    isProviderModelRouteDisabled: () => false,
  };

  it('only accepts enabled OpenAI subscription codex routes with selectable models', () => {
    expect(isSubscriptionAccountTextRouteAvailable(makeOpenAiProvider(), 'gpt-5', basePorts)).toBe(true);
    expect(isSubscriptionAccountTextRouteAvailable(makeXdProvider(), 'deepseek/deepseek-v4-flash', basePorts)).toBe(false);
    expect(isSubscriptionAccountTextRouteAvailable(makeUserProvider(), 'custom-model', basePorts)).toBe(false);
    expect(isSubscriptionAccountTextRouteAvailable(
      makeOpenAiProvider({ routing: { codex: { upstream: 'https://chatgpt.com/backend-api/codex', authStrategy: 'oauth-token', wireProtocol: 'openai-responses', disabled: true } } } as Partial<Provider>),
      'gpt-5',
      basePorts,
    )).toBe(false);
    expect(isSubscriptionAccountTextRouteAvailable(makeOpenAiProvider(), 'gpt-5', {
      ...basePorts,
      isProviderModelRouteDisabled: () => true,
    })).toBe(false);
    expect(isSubscriptionAccountTextRouteAvailable(makeOpenAiProvider(), 'gpt-5', {
      ...basePorts,
      isProviderRouteMutationInProgress: () => true,
    })).toBe(false);
  });
});

describe('createPluginAccountTextAdapter', () => {
  it('uses readEvaluationSubscriptionUsage and evaluationAccountInfo(providerId, accountId, model), keeps focused picker options, and returns opaque alias', async () => {
    const readEvaluationSubscriptionUsage = vi.fn(makePorts().readEvaluationSubscriptionUsage);
    const evaluationAccountInfo = vi.fn(makePorts().evaluationAccountInfo);
    const requestForm = vi.fn(makePorts().requestForm);
    const onDispatching = vi.fn();
    const ports = makePorts({ readEvaluationSubscriptionUsage, evaluationAccountInfo, requestForm });
    const adapter = createPluginAccountTextAdapter(ports);

    const receipt = await adapter.handle(
      'demo',
      { providerId: 'openai', model: 'gpt-5', prompt: 'ping', callId: 'call-1' },
      () => true,
      undefined,
      onDispatching,
    );

    expect(readEvaluationSubscriptionUsage).toHaveBeenCalledWith('openai');
    expect(evaluationAccountInfo).toHaveBeenCalledWith('openai', 'slot-paused', 'gpt-5');
    expect(evaluationAccountInfo).toHaveBeenCalledWith('openai', 'slot-aliased', 'gpt-5');
    expect(evaluationAccountInfo).toHaveBeenCalledWith('openai', 'slot-email', 'gpt-5');
    expect(evaluationAccountInfo).toHaveBeenCalledWith('openai', 'slot-opaque', 'gpt-5');

    const shownSpec = requestForm.mock.calls[0]![1];
    const field = shownSpec.fields[0];
    expect(field.type).toBe('select');
    if (field.type !== 'select') throw new Error('expected select');
    expect(field.options.map((opt) => opt.label)).toEqual([
      '1. 工作 主力',
      '2. a•••@corp.example · team',
      '3. OpenAI 账号 · plus',
    ]);
    expect(JSON.stringify(shownSpec)).not.toContain('slot-');
    expect(JSON.stringify(shownSpec)).not.toContain('abcdef');
    expect(JSON.stringify(shownSpec)).not.toContain('opaque-internal-id');
    expect(requestForm.mock.calls[0]![2]).toEqual({ callId: 'call-1', signal: undefined });
    expect(ports.holdPipeCall).toHaveBeenCalledWith('demo', 'call-1', GHOST_PIPE_CALL_MAX_TOTAL_MS);
    expect(ports.releasePipeCall).toHaveBeenCalledWith('demo', 'call-1');
    expect(onDispatching.mock.calls).toEqual([[true], [false]]);

    expect(receipt).toMatchObject({ ok: true, text: 'ping', providerId: 'openai', model: 'gpt-5' });
    if (!receipt.ok || !('accountLabel' in receipt)) throw new Error('expected ok receipt');
    expect(receipt.accountLabel).toMatch(/^Account [0-9A-F]{8}$/);
    expect(JSON.stringify(receipt)).not.toContain('工作');
    expect(JSON.stringify(receipt)).not.toContain('corp.example');
    expect(JSON.stringify(receipt)).not.toContain('slot-');
  });

  it('rejects xd, user direct API, and legacy prototype fields without opening the picker or generating', async () => {
    const requestForm = vi.fn(makePorts().requestForm);
    const generate = vi.fn(makePorts().generate);
    const adapter = createPluginAccountTextAdapter(makePorts({ requestForm, generate }));

    for (const providerId of ['xd', 'my-api']) {
      expect(await adapter.handle(
        'demo',
        { providerId, model: providerId === 'xd' ? 'deepseek/deepseek-v4-flash' : 'custom-model', prompt: 'hi' },
        () => true,
      )).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    }
    for (const badInput of [
      { providerId: 'openai', model: 'gpt-5', prompts: ['hi'] },
      { providerId: 'openai', model: 'gpt-5', prompt: 'hi', action: 'pick' },
      { providerId: 'openai', model: 'gpt-5', prompt: 'hi', action: 'inspect' },
      { providerId: 'openai', model: 'gpt-5', prompt: 'hi', selection: 'abc' },
      { providerId: 'openai', model: 'gpt-5', prompt: 'hi', accountId: 'slot-aliased' },
      { providerId: 'openai', model: 'gpt-5', prompt: 'hi', agentDeviceId: 'dev-2' },
    ]) {
      expect(await adapter.handle('demo', badInput, () => true)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    }
    expect(requestForm).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('preserves BUSY, UNAVAILABLE, CANCELLED, and PERMISSION_DENIED from formSlot without quota wording', async () => {
    const generate = vi.fn(makePorts().generate);
    const cases: Array<[
      { ok: false; errorCode: 'BUSY' | 'UNAVAILABLE' | 'CANCELLED' | 'LIFECYCLE_INVALIDATED'; message: string },
      string,
    ]> = [
      [{ ok: false, errorCode: 'BUSY', message: 'busy' }, 'BUSY'],
      [{ ok: false, errorCode: 'UNAVAILABLE', message: 'remote unsupported' }, 'UNAVAILABLE'],
      [{ ok: false, errorCode: 'CANCELLED', message: 'cancelled' }, 'CANCELLED'],
      [{ ok: false, errorCode: 'LIFECYCLE_INVALIDATED', message: 'retired' }, 'PERMISSION_DENIED'],
    ];
    for (const [dialogResult, expectedCode] of cases) {
      const adapter = createPluginAccountTextAdapter(makePorts({
        requestForm: async () => dialogResult,
        generate,
      }));
      const res = await adapter.handle(
        'demo',
        { providerId: 'openai', model: 'gpt-5', prompt: 'ping' },
        () => true,
      );
      expect(res).toMatchObject({ ok: false, errorCode: expectedCode });
      if (!res.ok) expect(res.message).not.toMatch(/quota|配额/i);
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it('uses Chinese copy for non-zh-CN Chinese locales and deduplicates identical identities', async () => {
    const requestForm = vi.fn(makePorts().requestForm);
    const adapter = createPluginAccountTextAdapter(makePorts({
      getLocale: () => 'zh-TW',
      requestForm,
      readEvaluationSubscriptionUsage: async () => ({
        accounts: [
          { provider: 'openai', providerId: 'openai', accountId: 'slot-a', status: 'connected' },
          { provider: 'openai', providerId: 'openai', accountId: 'slot-b', status: 'connected' },
        ],
      }),
      evaluationAccountInfo: () => ({ identity: 'same-id', label: 'dup@corp.example' }),
      readSubscriptionAccountName: () => undefined,
    }));
    const res = await adapter.handle(
      'demo',
      { providerId: 'openai', model: 'gpt-5', prompt: 'hi' },
      () => true,
    );
    expect(res).toMatchObject({ ok: true });
    const spec = requestForm.mock.calls[0]![1];
    expect(spec.title).toBe('选择账号');
    const field = spec.fields[0];
    if (field.type !== 'select') throw new Error('expected select');
    expect(field.options).toHaveLength(1);
  });

  it('passes sanitized provider.name as providerLabel without looking up providers twice', async () => {
    const getProviders = vi.fn(() => [makeOpenAiProvider({ id: 'openai-work', name: '  OpenAI\nTeam  ' })]);
    const requestForm = vi.fn(makePorts().requestForm);
    const adapter = createPluginAccountTextAdapter(makePorts({
      getLocale: () => 'en',
      getProviders,
      readEvaluationSubscriptionUsage: async () => ({
        accounts: [{ provider: 'openai', providerId: 'openai-work', accountId: 'slot-aliased', status: 'connected' }],
      }),
      requestForm,
    }));
    const res = await adapter.handle(
      'demo',
      { providerId: 'openai-work', model: 'gpt-5', prompt: 'hi' },
      () => true,
    );
    expect(res).toMatchObject({ ok: true });
    expect(getProviders).toHaveBeenCalledTimes(1);
    const spec = requestForm.mock.calls[0]![1];
    expect(spec.description).toContain('OpenAI Team / gpt-5');
    expect(spec.description).not.toContain('openai-work');
  });

  it('never lets picker errors override concurrent CANCELLED or PERMISSION_DENIED', async () => {
    const abortController = new AbortController();
    const abortedAdapter = createPluginAccountTextAdapter(makePorts({
      requestForm: async () => {
        abortController.abort();
        return { ok: false, errorCode: 'BUSY', message: 'busy' };
      },
    }));
    expect(await abortedAdapter.handle(
      'demo',
      { providerId: 'openai', model: 'gpt-5', prompt: 'ping' },
      () => !abortController.signal.aborted,
      abortController.signal,
    )).toMatchObject({ ok: false, errorCode: 'CANCELLED' });

    let active = true;
    const revokedAdapter = createPluginAccountTextAdapter(makePorts({
      requestForm: async () => {
        active = false;
        return { ok: false, errorCode: 'BUSY', message: 'busy' };
      },
    }));
    expect(await revokedAdapter.handle(
      'demo',
      { providerId: 'openai', model: 'gpt-5', prompt: 'ping' },
      () => active,
    )).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

    let revokedOnUnavailable = true;
    const revokedUnavailableAdapter = createPluginAccountTextAdapter(makePorts({
      requestForm: async () => {
        revokedOnUnavailable = false;
        return { ok: false, errorCode: 'UNAVAILABLE', reason: 'window_unavailable', message: 'raw internal error' };
      },
    }));
    expect(await revokedUnavailableAdapter.handle(
      'demo',
      { providerId: 'openai', model: 'gpt-5', prompt: 'ping' },
      () => revokedOnUnavailable,
    )).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it('maps structured UNAVAILABLE reasons to controlled locale-matched messages without matching raw text', async () => {
    const cases: Array<{
      locale: string;
      reason?: 'remote' | 'unfocused' | 'window_unavailable';
      raw: string;
      expected: string;
    }> = [
      {
        locale: 'en',
        reason: 'remote',
        raw: 'arbitrary localized text',
        expected: 'Remote plugin calls cannot open the account picker on this computer. Run this on the device where the plugin is installed.',
      },
      {
        locale: 'zh-TW',
        reason: 'remote',
        raw: 'arbitrary localized text',
        expected: '远程插件调用不支持在本机选择账号，请到插件安装设备操作。',
      },
      {
        locale: 'en',
        reason: 'unfocused',
        raw: 'arbitrary localized text',
        expected: 'Bring the Cindy window to the front before choosing an account.',
      },
      {
        locale: 'zh-CN',
        reason: 'unfocused',
        raw: 'arbitrary localized text',
        expected: '请先将 Cindy 窗口切到前台后再选择账号。',
      },
      {
        locale: 'en',
        reason: 'window_unavailable',
        raw: 'SENSITIVE_INTERNAL_WINDOW_DETAIL',
        expected: 'The account picker window is unavailable. No request was sent.',
      },
      {
        locale: 'zh-CN',
        raw: 'Cindy 窗口不在前台;表单只在用户正看着 Cindy 时弹出',
        expected: '当前无法打开账号选择窗口，未发送任何请求。',
      },
    ];
    for (const item of cases) {
      const adapter = createPluginAccountTextAdapter(makePorts({
        getLocale: () => item.locale,
        requestForm: async () => ({
          ok: false,
          errorCode: 'UNAVAILABLE',
          ...(item.reason ? { reason: item.reason } : {}),
          message: item.raw,
        }),
      }));
      const res = await adapter.handle(
        'demo',
        { providerId: 'openai', model: 'gpt-5', prompt: 'ping' },
        () => true,
      );
      expect(res).toEqual({ ok: false, errorCode: 'UNAVAILABLE', message: item.expected });
      if (!res.ok) expect(res.message).not.toContain('SENSITIVE_INTERNAL_WINDOW_DETAIL');
    }
  });

  it('returns CANCELLED immediately when signal is already aborted without holding pipe call', async () => {
    const controller = new AbortController();
    controller.abort();
    const holdPipeCall = vi.fn();
    const requestForm = vi.fn(makePorts().requestForm);
    const adapter = createPluginAccountTextAdapter(makePorts({ holdPipeCall, requestForm }));

    expect(await adapter.handle(
      'demo',
      { providerId: 'openai', model: 'gpt-5', prompt: 'ping', callId: 'c1' },
      () => true,
      controller.signal,
    )).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(holdPipeCall).not.toHaveBeenCalled();
    expect(requestForm).not.toHaveBeenCalled();
  });
});
