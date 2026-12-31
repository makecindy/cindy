// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { unifiedModelEntries, type ProviderView } from '@cindy/model-providers';
import dictionary from '../../../i18n/locales/zh-CN/common.json';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  matchingHostRoutedPluginHarnesses,
  pluginEngineSessionCreateFields,
  resolveActivePluginEngine,
  resolveHostRoutedPluginHarnessModelId,
  type PluginEngineChoice,
} from '@/lib/pluginEngineSelection';
import { ModelHarnessPicker } from '../ModelHarnessPicker';
import { ModelConfigFlyout } from '../ModelConfigFlyout';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) => {
      const value = key.split('.').reduce<unknown>((value, part) => (value as Record<string, unknown>)?.[part], dictionary) ?? key;
      return typeof value === 'string' ? value.replace(/{{(\w+)}}/g, (_, name) => String(args?.[name] ?? '')) : value;
    },
  }),
}));
afterEach(cleanup);

function entry(kind: 'gateway' | 'chat-only' = 'gateway') {
  const nativeApi = kind === 'gateway' ? 'google-generative-ai' : 'openai-completions';
  const model = {
    id: kind === 'gateway' ? 'google/gemini-new' : 'chat-model',
    name: kind === 'gateway' ? 'Gemini' : 'Chat Model',
    contextWindow: 1_048_576,
    efforts: [],
    defaultEffort: null,
    nativeApi,
  } as const;
  const wire = (api: string) => (kind === 'gateway' ? api : 'openai-completions');
  const provider = {
    id: kind === 'gateway' ? 'xd' : 'custom-chat',
    name: kind === 'gateway' ? 'Cindy AI' : 'Chat Only',
    connected: true,
    source: kind === 'gateway' ? 'builtin' : 'custom',
    agents: ['claude-code', 'codex', 'pi'],
    auth: { method: 'token' },
    routing: {
      'claude-code': { wireProtocol: wire('anthropic-messages') },
      codex: { wireProtocol: wire('openai-responses') },
      pi: { wireProtocol: wire('openai-responses') },
    },
    models: {
      'claude-code': [{ ...model }],
      codex: [{ ...model }],
      pi: [{ ...model, piApi: nativeApi }],
    },
  } as unknown as ProviderView;
  return unifiedModelEntries({ providers: [provider] })[0]!;
}

describe('model harness choices', () => {
  it.each([true, false])('shows remote native metadata without a controller/catalog fallback (available=%s)', async available => {
    setDataOwnerGeneration('test-owner');
    onTestFinished(() => {
      cleanup();
      setDataOwnerGeneration(null);
      Reflect.deleteProperty(window, 'electronAPI');
    });
    const local = vi.fn().mockResolvedValue({ codexContext: { contextWindow: 272_000 } });
    const invoke = vi.fn().mockResolvedValue({ codexContext: available ? { contextWindow: 100_000 } : null });
    Object.assign(window, { electronAPI: { maker: { getModelContextLimit: local }, deviceLink: { invoke } } });
    const model = entry();
    const capability = model.capabilities.codex!;
    render(<ModelConfigFlyout entry={model} deviceId="execution-device"
      config={{ engine: 'codex', agent: 'codex', capability, efforts: [], effort: null, fast: false,
        fastCapable: false, customized: false, wireModelId: capability.wireModelId }}
      state="recommended" sourceLabel="Cindy AI" price={null} effortLabelOf={(_, effort) => effort}
      onEngineChange={vi.fn()} onEffortChange={vi.fn()} onFastChange={vi.fn()}
      onResetToRecommended={vi.fn()} onAddFavorite={vi.fn()} onRemoveFavorite={vi.fn()} />);
    expect(await screen.findByText(available ? /Cindy AI · 100K 上下文/ : /Cindy AI · 未读取到 CLI 配置/)).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('execution-device', 'maker:model-context-limit:get', [{
      providerId: 'xd', agent: 'codex', modelId: capability.wireModelId,
    }]);
    expect(local).not.toHaveBeenCalled();
  });
  it.each(['cc', 'codex', 'pi'] as const)('shows the saved budget and refreshed default for %s', async (engine) => {
    let changed: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const getModelContextLimit = vi.fn().mockResolvedValue({ limit: 1_000, isCustomized: true,
      codexContext: { contextWindow: 1_000 } });
    Object.assign(window, { electronAPI: { maker: { getModelContextLimit,
      onProvidersChanged: (listener: () => void) => { changed = listener; return unsubscribe; },
    } } });
    const model = entry();
    const agent = engine === 'cc' ? 'claude-code' : engine;
    const capability = model.capabilities[agent]!;
    const rendered = render(<ModelConfigFlyout entry={model}
      config={{ engine, agent, capability, efforts: [], effort: null, fast: false, fastCapable: false,
        customized: false, wireModelId: capability.wireModelId }} state="recommended" sourceLabel="Cindy AI" price={null}
      effortLabelOf={(_, effort) => effort} onEngineChange={vi.fn()} onEffortChange={vi.fn()}
      onFastChange={vi.fn()} onResetToRecommended={vi.fn()} onAddFavorite={vi.fn()} onRemoveFavorite={vi.fn()} />);
    expect(await screen.findByText('Cindy AI · 1K 上下文')).toBeTruthy();
    expect(getModelContextLimit).toHaveBeenCalledWith({ providerId: 'xd', agent, modelId: capability.wireModelId });
    getModelContextLimit.mockResolvedValue({ limit: null, isCustomized: false,
      codexContext: { contextWindow: 1_048_576 } });
    await act(async () => { changed?.(); });
    expect(screen.queryByText('Cindy AI · 1K 上下文')).toBeNull();
    expect(screen.getByText(/Cindy AI · 1M 上下文/)).toBeTruthy();
    rendered.unmount();
    expect(unsubscribe).toHaveBeenCalled();
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('labels only local conversion and recommends Pi without changing selection on open', () => {
    const onChange = vi.fn();
    const model = entry();
    const { container, rerender } = render(
      <ModelHarnessPicker entry={model} value="pi" onChange={onChange} />,
    );
    expect(
      container.querySelector('[data-engine-capsule]')?.getAttribute('data-engine-capsule'),
    ).toBe('pi');
    expect(screen.getByRole('button', { name: 'Pi · Google Gemini · 推荐' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Codex · Responses' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Claude Code · Messages' })).toBeTruthy();
    expect(container.querySelectorAll('[data-engine-capsule]')).toHaveLength(3);
    expect(document.body.innerHTML).not.toMatch(/原生支持|兼容模式|直连/);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Codex · Responses' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('codex');
    rerender(<ModelHarnessPicker entry={model} value="codex" onChange={onChange} />);
    expect(container.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Codex · Responses' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Pi · Google Gemini · 推荐' }).getAttribute('aria-pressed')).toBe('false');

    rerender(<ModelHarnessPicker entry={entry('chat-only')} value="pi" onChange={onChange} />);
    expect(screen.getByRole('button', { name: /^Pi · Chat Completions/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Codex · Chat Completions · 兼容模式/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Claude Code · Chat Completions · 兼容模式/ })).toBeTruthy();
    expect(screen.getAllByText('兼容模式')).toHaveLength(2);
  });

  it('opens the compatibility explanation without selecting its harness', async () => {
    const onChange = vi.fn();
    render(<ModelHarnessPicker entry={entry('chat-only')} value="pi" onChange={onChange} />);
    fireEvent.click(screen.getAllByRole('button', { name: '兼容模式' })[0]!);
    expect((await screen.findByRole('tooltip')).textContent).toContain('建议有经验的用户使用');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('preserves the same-engine lock used by the unified picker', () => {
    const onChange = vi.fn();
    const model = entry('chat-only');
    const capability = model.capabilities.codex!;
    render(
      <ModelConfigFlyout
        entry={model}
        config={{
          engine: 'codex',
          agent: 'codex',
          capability,
          efforts: [],
          effort: null,
          fast: false,
          fastCapable: false,
          customized: true,
          wireModelId: capability.wireModelId,
        }}
        state="customized"
        sourceLabel="Cindy AI"
        price={{
          kind: 'priced',
          current: {
            providerId: 'xd',
            modelId: model.modelId,
            source: 'gateway',
            currency: 'USD',
            approximate: false,
            inputPerMtok: 0.75,
            outputPerMtok: 3.75,
            cacheReadPerMtok: 0.075,
          },
        }}
        effortLabelOf={(_, effort) => effort}
        engineLocked
        onEngineChange={onChange}
        onEffortChange={vi.fn()}
        onFastChange={vi.fn()}
        onResetToRecommended={vi.fn()}
        onAddFavorite={vi.fn()}
        onRemoveFavorite={vi.fn()}
      />,
    );
    expect(screen.getByText('$0.75')).toBeTruthy();
    expect(screen.getByText('$3.75')).toBeTruthy();
    expect(screen.getByText('$0.08')).toBeTruthy();
    expect(document.querySelectorAll('[data-engine-capsule]')).toHaveLength(1);
    const current = screen.getByRole('button', {
      name: /Codex · Chat Completions · 兼容模式/,
    }) as HTMLButtonElement;
    expect(current.disabled).toBe(true);
    fireEvent.click(current);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not restore compatibility choices filtered out by model settings', () => {
    const model = entry();
    model.candidates = ['pi'];
    const onChange = vi.fn();
    render(<ModelHarnessPicker entry={model} value="pi" onChange={onChange} />);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps old or unknown protocol metadata unconfirmed and respects saving state', () => {
    const model = entry();
    for (const capability of Object.values(model.capabilities)) {
      delete capability.protocolMode;
      delete capability.nativeApi;
      delete capability.outboundApi;
    }
    const onChange = vi.fn();
    render(<ModelHarnessPicker entry={model} value="pi" disabled onChange={onChange} />);
    expect(screen.getAllByRole('button', { name: /协议待确认/ })).toHaveLength(3);
    for (const button of screen.getAllByRole('button')) {
      fireEvent.click(button);
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it('offers the byok provider category only on eligible enterprise model rows', () => {
    const engine = {
      key: 'droid:droid',
      availability: { state: 'available' as const },
      byokModelRelay: true as const,
      hostModelRouting: { protocols: ['anthropic-messages', 'openai-responses'] as const },
    };
    const byokId = 'byok-00000000-0000-4000-8000-000000000001';
    const messages = { 'claude-code': { outboundApi: 'anthropic-messages' } };
    const responses = { codex: { outboundApi: 'openai-responses' } };
    const match = (providers?: string[]) => {
      const candidate = { ...engine, hostModelRouting: { protocols: [...engine.hostModelRouting.protocols], providers } };
      const rows = [
        { providerId: byokId, capabilities: messages, provider: { source: 'organization' } },
        { providerId: 'personal-messages', capabilities: messages, provider: { source: 'user' } },
        { providerId: 'byok', capabilities: messages, provider: { source: 'user' } },
        { providerId: 'xai~acct', capabilities: responses, provider: { source: 'user', auth: { native: 'xai' } } },
      ];
      return rows.filter(row => matchingHostRoutedPluginHarnesses([candidate], row, null, row.provider).length)
        .map(row => row.providerId);
    };
    expect(match(['byok'])).toEqual([byokId]);
    expect(match(['xai'])).toEqual(['xai~acct']);
    expect(match(['byok', 'xai'])).toEqual([byokId, 'xai~acct']);
    expect(match()).toEqual([byokId, 'personal-messages', 'byok', 'xai~acct']);
  });

  it('shows the Antigravity harness instead of the subscription brand for a routed model', () => {
    const onSelect = vi.fn();
    const engine: PluginEngineChoice = {
      key: 'fixture:agy', providerId: 'acp-plugin:fixture:agy', ghostId: 'fixture', harnessId: 'agy',
      name: 'Google Gemini', harnessBrand: 'antigravity', availability: { state: 'available' },
      models: [], permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
      hostModelRouting: { protocols: ['google-generative-ai'] },
    };
    render(<ModelHarnessPicker entry={entry()} value="pi" onChange={vi.fn()}
      pluginHarnesses={[{ engine, active: false, onSelect }]} />);
    const choice = screen.getByRole('button', { name: 'Antigravity' });
    expect(choice.textContent).toBe('Antigravity');
    expect(choice.title).toBe('Antigravity');
    fireEvent.click(choice);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('renders and selects compatible host-routed plugin harnesses alongside built-in engines', () => {
    const onChange = vi.fn();
    const onSelectPlugin = vi.fn();
    const grokEngine = {
      key: '_root__grok-acp:grok',
      providerId: 'acp-plugin:_root__grok-acp:grok',
      ghostId: '_root__grok-acp',
      harnessId: 'grok',
      name: 'Grok',
      availability: { state: 'available' as const },
      models: [],
      permissionModes: [{ id: 'default' as const, displayName: 'Default' }],
      defaultPermissionMode: 'default' as const,
      hostModelRouting: { protocols: ['openai-responses' as const] },
    };
    render(
      <ModelHarnessPicker
        entry={entry()}
        value="pi"
        onChange={onChange}
        pluginHarnesses={[{
          engine: grokEngine,
          active: false,
          onSelect: onSelectPlugin,
        }]}
      />,
    );
    const grokBtn = screen.getByRole('button', { name: 'Grok' });
    fireEvent.click(grokBtn);
    expect(onSelectPlugin).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();

    const active = resolveActivePluginEngine([grokEngine], {
      providerId: 'acp-plugin:_root__grok-acp:grok@xai',
      modelId: 'grok-4.6',
      effort: 'high',
      permissionMode: 'default',
    });
    expect(active).not.toBeNull();
    expect(pluginEngineSessionCreateFields(active!)).toEqual({
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__grok-acp:grok@xai',
      model: 'grok-4.6',
      effort: 'high',
      fastMode: false,
    });
    expect(resolveActivePluginEngine([grokEngine], {
      providerId: 'acp-plugin:_root__grok-acp:grok@xai',
      modelId: 'default',
    })).toBeNull();

    const responsesCaps = { codex: { outboundApi: 'openai-responses', nativeApi: 'openai-responses' } };
    expect(
      matchingHostRoutedPluginHarnesses(
        [grokEngine],
        { providerId: 'openai', capabilities: responsesCaps },
        null,
        { source: 'builtin', auth: { native: 'openai' } },
      ),
    ).toEqual([]);
    expect(
      matchingHostRoutedPluginHarnesses(
        [grokEngine],
        { providerId: 'xd', capabilities: responsesCaps },
        null,
        { source: 'builtin', auth: { native: null } },
      ),
    ).toEqual([]);
    expect(
      matchingHostRoutedPluginHarnesses(
        [grokEngine],
        { providerId: 'xai~acc2', capabilities: responsesCaps },
        null,
        { source: 'builtin', auth: { native: 'xai' } },
      ),
    ).toEqual([grokEngine]);
    expect(
      matchingHostRoutedPluginHarnesses(
        [grokEngine],
        { providerId: 'my-openrouter', capabilities: responsesCaps },
        null,
        { source: 'user', auth: { native: null } },
      ),
    ).toEqual([grokEngine]);

    const takenOutAccountView = {
      ...grokEngine,
      key: '_root__grok-acp:grok~abcd1234',
      providerId: 'acp-plugin:_root__grok-acp:grok~abcd1234',
      accountProviderOf: '_root__grok-acp:grok',
    };
    expect(
      matchingHostRoutedPluginHarnesses(
        [grokEngine, takenOutAccountView],
        { providerId: 'xai', capabilities: responsesCaps },
        null,
        { source: 'builtin', auth: { native: 'xai' } },
      ),
    ).toEqual([grokEngine]);

    const anthropicHarness = {
      ...grokEngine,
      key: '_root__claude-acp:claude',
      providerId: 'acp-plugin:_root__claude-acp:claude',
      hostModelRouting: { protocols: ['anthropic-messages' as const] },
    };
    const chatHarness = {
      ...grokEngine,
      key: '_root__chat-acp:chat',
      providerId: 'acp-plugin:_root__chat-acp:chat',
      hostModelRouting: { protocols: ['openai-chat' as const] },
    };
    expect(
      matchingHostRoutedPluginHarnesses(
        [anthropicHarness, chatHarness],
        {
          providerId: 'my-chat-relay',
          capabilities: {
            pi: { outboundApi: 'openai-completions', nativeApi: 'anthropic-messages' },
          },
        },
        null,
        { source: 'user', auth: { native: null } },
      ),
    ).toEqual([chatHarness]);

    const approvedMessages = { ...anthropicHarness, byokModelRelay: true as const };
    expect(matchingHostRoutedPluginHarnesses(
      [anthropicHarness, { ...approvedMessages, hostModelRouting: undefined },
        { ...grokEngine, byokModelRelay: true as const }, approvedMessages],
      { providerId: 'byok-00000000-0000-4000-8000-000000000001', capabilities: { 'claude-code': { outboundApi: 'anthropic-messages' } } },
      null, { source: 'organization' },
    )).toEqual([approvedMessages]);

    const otherSupplier = { ...approvedMessages, hostModelRouting: { ...approvedMessages.hostModelRouting, providers: ['xai'] } };
    expect(matchingHostRoutedPluginHarnesses(
      [otherSupplier, approvedMessages],
      { providerId: 'byok-00000000-0000-4000-8000-000000000001', capabilities: { 'claude-code': { outboundApi: 'anthropic-messages' } } },
      null, { source: 'organization' },
    )).toEqual([approvedMessages]);

    expect(
      matchingHostRoutedPluginHarnesses(
        [grokEngine],
        { providerId: 'xai', capabilities: responsesCaps },
        'remote-device-1',
        { source: 'builtin', auth: { native: 'xai' } },
      ),
    ).toEqual([]);
    expect(
      matchingHostRoutedPluginHarnesses(
        [{ ...grokEngine, deviceId: 'remote-device-1' }],
        { providerId: 'xai', capabilities: responsesCaps },
        null,
        { source: 'builtin', auth: { native: 'xai' } },
      ),
    ).toEqual([]);

    const xaiOnlyHarness = {
      ...grokEngine,
      hostModelRouting: { protocols: ['openai-responses' as const], providers: ['xai'] },
    };
    expect(
      matchingHostRoutedPluginHarnesses(
        [xaiOnlyHarness],
        { providerId: 'xai-api', capabilities: responsesCaps },
        null,
        { source: 'user', auth: { native: null } },
      ),
    ).toEqual([]);
    expect(
      matchingHostRoutedPluginHarnesses(
        [xaiOnlyHarness],
        { providerId: 'xai~acc2', capabilities: responsesCaps },
        null,
        { source: 'builtin', auth: { native: 'xai' } },
      ),
    ).toEqual([xaiOnlyHarness]);

    expect(
      matchingHostRoutedPluginHarnesses(
        [grokEngine],
        { providerId: 'codex-account-2', capabilities: responsesCaps },
        null,
        { source: 'user', auth: { native: 'codex' } },
      ),
    ).toEqual([]);

    const multiRuntimeEntry = {
      modelId: 'gpt-x',
      capabilities: {
        codex: { outboundApi: 'openai-responses', wireModelId: 'gpt-x' },
        'claude-code': { outboundApi: 'anthropic-messages', wireModelId: 'chatgpt/gpt-x' },
      },
    };
    const messagesOnlyHarness: PluginEngineChoice = {
      ...grokEngine,
      hostModelRouting: { protocols: ['anthropic-messages'] },
    };
    expect(
      resolveHostRoutedPluginHarnessModelId(messagesOnlyHarness, multiRuntimeEntry, 'codex', 'gpt-x'),
    ).toBe('chatgpt/gpt-x');
    expect(
      resolveHostRoutedPluginHarnessModelId(grokEngine, multiRuntimeEntry, 'codex', 'gpt-x'),
    ).toBe('gpt-x');

    const hybridAntigravity = {
      ...grokEngine,
      key: '_root__cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Antigravity',
      standaloneProvider: true as const,
      accounts: { methods: [{ id: 'oauth-personal', label: 'Google account', kind: 'browser' as const }] },
      hostModelRouting: { protocols: ['google-generative-ai' as const] },
    };
    const geminiCaps = {
      pi: { outboundApi: 'google-generative-ai', nativeApi: 'google-generative-ai', wireModelId: 'gemini-4-neon' },
      codex: { outboundApi: 'google-generative-ai', nativeApi: 'google-generative-ai', wireModelId: 'gemini-4-neon' },
    };
    expect(
      matchingHostRoutedPluginHarnesses(
        [hybridAntigravity, grokEngine],
        { providerId: 'google-gemini-api', capabilities: geminiCaps },
        null,
        { source: 'user', auth: { native: null } },
      ),
    ).toEqual([hybridAntigravity]);
    expect(
      matchingHostRoutedPluginHarnesses(
        [hybridAntigravity],
        { providerId: 'my-openrouter', capabilities: responsesCaps },
        null,
        { source: 'user', auth: { native: null } },
      ),
    ).toEqual([]);
    expect(
      resolveHostRoutedPluginHarnessModelId(
        hybridAntigravity,
        { modelId: 'gemini-4-neon', capabilities: geminiCaps },
        'pi',
        'gemini-4-neon',
      ),
    ).toBe('gemini-4-neon');
  });
});
