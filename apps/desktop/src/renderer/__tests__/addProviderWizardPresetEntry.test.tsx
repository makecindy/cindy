// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { modelsAfterProviderEndpointEdit } from '../lib/customProviderEndpointEdit';
import { isAgentSelectableModel, mergeDiscoveredRuntimeModels, buildUserProvider, BUNDLED_CATALOG, loadCatalogWithSource, parseCatalog, parseModelRegistry, parseModelsListResponse, modelProtocolComparison, unifiedModelEntries, type AgentKind, type CustomProviderConfig, type ProviderView } from '@cindy/model-providers';


const testI18n = vi.hoisted(() => ({ language: 'zh-CN' }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, options?: { name?: string }) => key === 'settings.ghosts.detail.settingsTitle' ? options?.name ?? key : key, i18n: testI18n }),
}));

vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/AuthContext')>()),
  useAuth: () => ({ mode: 'local', dataOwnerId: null }),
}));

vi.mock('@/hooks/useCodexAuth', () => ({
  isChatGptConnectionConnected: () => false,
  useCodexAuth: () => ({
    state: { kind: 'unauthenticated' },
    triggerLogin: vi.fn(),
    cancelLogin: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/lib/customProviders', () => ({
  createCustomProvider: vi.fn(),
  updateCustomProvider: vi.fn(),
  readCustomProviderKey: vi.fn(async () => "fake-stored-key"),
  deleteCustomProvider: vi.fn(async () => undefined),
  providerViewToCustomProviderConfig: (p: ProviderView) => ({ id: p.id, name: p.name, auth: p.auth, runtimes: Object.fromEntries(p.agents.map(a => [a, { baseUrl: p.routing[a]!.upstream, wireProtocol: p.routing[a]!.wireProtocol, models: p.models[a] }])) }),
}));

vi.mock('@/lib/customProviderId', () => ({
  uniqueCustomProviderId: (name: string) => name,
}));

vi.mock('@/lib/providerModels', () => ({
  providerMonogram: () => 'X',
}));

vi.mock('@/components/icons/ProviderLogoMark', () => ({
  hasProviderLogo: () => false,
  ProviderLogoMark: () => null,
}));

import retainedDeepSeek from './fixtures/deepseek-retained-catalog.json';
import { toast } from '@/lib/toast';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { __resetPluginInstallProgressForTest } from '@/features/plugin/lib/pluginInstallProgress';
import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';
import { AddProviderWizard, OFFICIAL_API_PRESETS } from '@/components/settings/AddProviderWizard';
import { openFirstRunGuide, closeFirstRunGuide, parkFirstRunGuideForConnection, updateFirstRunGuideConnections, getFirstRunGuideState } from '@/features/first-run-guide/firstRunGuideStore';
import { AddSpeechModelsDialog } from '@/components/settings/AddSpeechModelsDialog';
import { UnifiedModelList } from '@/components/settings/UnifiedModelList';
import { speechModels } from '../../main/voice-conversation/models';
import { realtimeModels } from '../../main/voice-conversation/realtimeModels';
import { __resetForTest as resetVisibility, setModelVisibilityOwner } from '@/state/modelVisibilityPrefs';
import { createCustomProvider, updateCustomProvider, deleteCustomProvider, readCustomProviderKey } from '@/lib/customProviders';
import { fetchProviderModels as fetchModelsThroughMain } from '../../main/maker-host/provider-model-fetch';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => null,
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));

const anthropicProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  source: 'builtin',
  agents: ['claude-code'],
  auth: { method: 'oauth' },
  routing: {},
  models: { 'claude-code': [] },
  connected: false,
} as unknown as ProviderView;

const deepseekPreset = {
  id: 'deepseek',
  name: 'DeepSeek',
  runtimes: { 'claude-code': { baseUrl: 'https://api.deepseek.com/anthropic', models: [] } },
};
const liteLlmPreset = {
  id: 'litellm',
  name: 'LiteLLM Proxy',
  authMethod: 'none' as const,
  runtimes: {
    codex: {
      baseUrl: 'http://127.0.0.1:4000/v1',
      baseUrlEditable: true,
      requestPath: '/tenant/acme/infer',
      models: [],
    },
  },
};
const unsafeNoAuthDiscoveryPreset = {
  id: 'unsafe-no-auth-discovery',
  name: 'Unsafe no-auth discovery',
  authMethod: 'none' as const,
  runtimes: {
    codex: {
      baseUrl: 'http://127.0.0.1:4000/v1',
      modelsUrl: 'https://remote.example/v1/models',
      models: [],
    },
  },
};
const openCodePreset = {
  id: 'opencode-go',
  name: 'OpenCode Go',
  runtimes: {
    'claude-code': {
      baseUrl: 'https://opencode.ai/zen/go',
      modelsUrl: 'https://opencode.ai/zen/go/v1/models',
      models: [{ id: 'minimax-m3', name: 'MiniMax M3' }],
    },
    codex: {
      baseUrl: 'https://opencode.ai/zen/go/v1',
      wireProtocol: 'openai-chat' as const,
      modelsUrl: 'https://opencode.ai/zen/go/v1/models',
      models: [{ id: 'glm-5.2', name: 'GLM-5.2' }],
    },
  },
};

const dualDiscoveryPreset = {
  id: 'dual-endpoints',
  name: 'Dual Endpoints',
  runtimes: {
    'claude-code': {
      baseUrl: 'https://dual.example/anthropic',
      modelsUrl: 'https://dual.example/anthropic/v1/models',
      models: [],
    },
    codex: {
      baseUrl: 'https://dual.example/openai/v1',
      modelsUrl: 'https://dual.example/openai/v1/models',
      models: [],
    },
  },
};

const zhipuCodingPreset = {
  id: 'zhipu-coding-plan-cn',
  name: 'Zhipu GLM Coding Plan',
  runtimes: {
    codex: {
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      wireProtocol: 'openai-chat' as const,
      models: [{ id: 'glm-5.2', name: 'GLM-5.2' }],
      modelDiscovery: [
        {
          baseUrl: 'https://open.bigmodel.cn/api/v1',
          modelsUrl: 'https://open.bigmodel.cn/api/v1/models',
          wireProtocol: 'openai-responses' as const,
        },
      ],
    },
  },
};

const editableDiscoveryPreset = {
  id: 'editable-discovery',
  name: 'Editable Discovery',
  runtimes: {
    codex: {
      baseUrl: 'https://editable.example/api/v4',
      baseUrlEditable: true,
      wireProtocol: 'openai-chat' as const,
      models: [{ id: 'chat-model', name: 'Chat Model' }],
      modelDiscovery: [
        {
          baseUrl: 'https://editable.example/api/v1',
          modelsUrl: 'https://editable.example/api/v1/models',
          wireProtocol: 'openai-responses' as const,
        },
      ],
    },
  },
};

const piReasoningPreset = {
  id: 'pi-reasoning',
  name: 'Pi Reasoning',
  runtimes: {
    pi: {
      baseUrl: 'https://pi.example/v1',
      wireProtocol: 'openai-chat' as const,
      models: [
        {
          id: 'reasoning-model',
          name: 'Reasoning Model',
          reasoning: true,
          reasoningEfforts: ['low', 'high'] as const,
          reasoningDefaultEffort: 'high' as const,
        },
      ],
    },
  },
};

const explicitPiPreset = {
  id: 'explicit-pi',
  name: 'Explicit Pi',
  runtimes: {
    'claude-code': {
      baseUrl: 'https://explicit.example/anthropic',
      models: [{ id: 'claude-model', name: 'Claude Model' }],
    },
    pi: {
      baseUrl: 'https://explicit.example/pi',
      wireProtocol: 'openai-chat' as const,
      models: [{ id: 'pi-model', name: 'Pi Model' }],
    },
  },
};

const claudeRequestPathPreset = {
  id: 'claude-request-path',
  name: 'Claude Request Path',
  runtimes: {
    'claude-code': {
      baseUrl: 'https://path.example/anthropic',
      requestPath: '/tenant/acme/messages',
      models: [{ id: 'path-model', name: 'Path Model' }],
    },
  },
};

const claudeOnlyPreset = {
  id: 'claude-only',
  name: 'Claude Only',
  runtimes: {
    'claude-code': {
      baseUrl: 'https://claude-only.example/anthropic',
      models: [{ id: 'claude-only-model', name: 'Claude Only Model' }],
    },
  },
};

async function clickNext() {
  const next = await screen.findByRole('button', { name: 'settings.providers.wizard.next' });
  await waitFor(() => expect(next.hasAttribute('disabled')).toBe(false));
  fireEvent.click(next);
}

function renderWizard(presetId: string) {
  return render(
    React.createElement(AddProviderWizard, {
      providers: [anthropicProvider],
      entry: { kind: 'preset' as const, presetId },
      onOpenCustomForm: vi.fn(),
      onClose: vi.fn(),
      onDone: vi.fn(),
    }),
  );
}

it.each([
  ['zh-CN', '小米'],
  ['zh-TW', '小米'],
  ['en', 'Xiaomi'],
])('finds the displayed MiMo brand in %s', async (language, query) => {
  testI18n.language = language;
  const presets = BUNDLED_CATALOG.presets!.filter(p =>
    ['xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp'].includes(p.id),
  );
  expect(presets).toHaveLength(2);
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [...presets, deepseekPreset] });
  render(<AddProviderWizard providers={[]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
  await screen.findByText('DeepSeek');
  fireEvent.change(screen.getByPlaceholderText('settings.providers.wizard.searchPlaceholder'), { target: { value: query } });
  expect(screen.getAllByText('settings.providers.models.subscriptionProduct')).toHaveLength(2);
  expect(screen.queryByText('DeepSeek')).toBeNull();
});

it.each(['xiaomi-mimo-token-plan-cn', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp'])(
  'presents %s as a subscription with the dedicated key hint', async id => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === id)!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset, deepseekPreset] });
    render(<AddProviderWizard providers={[]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
    const hint = await screen.findByText('settings.providers.models.subscriptionProduct');
    fireEvent.click(hint.closest('button')!);
    expect(await screen.findByPlaceholderText('tp-…')).toBeTruthy();
    expect(screen.getByText('settings.providers.wizard.mimoTokenPlanNote')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'settings.providers.wizard.setupLink.apiKey' }).getAttribute('href')).toBe('https://platform.xiaomimimo.com/token-plan');
    expect(screen.queryByPlaceholderText('sk-…')).toBeNull();
  },
);

it.each(['openrouter', 'minimax-cn', 'minimax-global', 'moonshot-kimi-code', 'github-copilot', 'nous'])(
  'shows the same sign-in/API choice in the supplier list and connection page for %s', async id => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === id)!;
    expect(preset).toBeDefined();
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset, deepseekPreset] });
    render(<AddProviderWizard providers={[]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
    const hint = await screen.findByText('settings.providers.wizard.metaLoginOrApi');
    const row = hint.closest('button')!;
    expect(row).not.toBeNull();
    expect(within(row).queryByText('settings.providers.wizard.metaApiKey')).toBeNull();
    expect(within(screen.getByText('DeepSeek').closest('button')!).getByText('settings.providers.wizard.metaApiKey')).toBeTruthy();
    fireEvent.click(row);
    expect(await screen.findByRole('button', { name: id === 'openrouter' ? 'settings.providers.button.authorize' : 'settings.providers.wizard.authorizeWithDeviceCode' })).toBeTruthy();
    expect(screen.getByText('settings.providers.wizard.useApiKey')).toBeTruthy();
    expect(screen.queryByPlaceholderText('sk-…')).toBeNull();
  },
);

beforeEach(() => {
  testI18n.language = 'zh-CN';
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    subscriptionAccounts: { command: vi.fn(async () => ({
      providerId: 'anthropic', configured: false, strategy: 'expiring', accounts: [{
        id: 'default', status: 'signed-out', directory: '/default',
        running: 0, paused: false, limit: 4, weight: 1,
      }],
    })), onChanged: vi.fn(() => () => undefined) },
    maker: {
      listProviders: vi.fn(async () => ({ providers: [] })),
      llamaCppEnsure: vi.fn(async () => undefined),
      llamaCppStatus: vi.fn(async () => ({ installed: false, supported: true, running: false, models: [] })),
      llamaCppInstall: vi.fn(async () => undefined),
      llamaCppStart: vi.fn(async () => undefined),
      onProviderOAuthProgress: vi.fn(() => () => undefined),
      localModelList: vi.fn(async () => ({
        status: { runtime: 'ollama', kind: 'absent', appInstalled: false },
        models: [],
        memoryGb: 0,
      })),
      scanLocalCli: vi.fn(async () => ({ detections: [] })),
      listProviderPresets: vi.fn(async () => ({
        presets: [
          deepseekPreset,
          liteLlmPreset,
          unsafeNoAuthDiscoveryPreset,
          openCodePreset,
          dualDiscoveryPreset,
          zhipuCodingPreset,
          editableDiscoveryPreset,
          piReasoningPreset,
          explicitPiPreset,
          claudeRequestPathPreset,
          claudeOnlyPreset,
        ],
      })),
      fetchProviderModels: vi.fn(async () => ({ ok: false, code: 'NETWORK' })),
    },
  };
});

afterEach(() => {
  closeFirstRunGuide();
  cleanup();
  vi.clearAllMocks();
});

it('uses two real HTTP reads for the Token Rhythm wizard three-engine discovery', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'tokenrhythm')!;
  window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry }));
  const transport = vi.fn<typeof fetch>(async () => new Response('{"data":[{"id":"future-account-model"}]}'));
  window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
  renderWizard('tokenrhythm');
  fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fake-tokenrhythm-key' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  await screen.findByText('future-account-model');
  expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledTimes(3);
  expect(transport).toHaveBeenCalledTimes(2);
  for (const [url, init] of transport.mock.calls) {
    expect(String(url)).toBe('https://tokenrhythm.studio/v1/models');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-tokenrhythm-key');
  }
  fireEvent.click(screen.getByText('future-account-model'));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const [saved, keys] = vi.mocked(createCustomProvider).mock.calls[0];
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    expect(saved.runtimes[agent]!.models.map(model => model.id)).toEqual(['future-account-model']);
    expect(keys![agent]).toBe('fake-tokenrhythm-key');
  }
});

describe('Magpie sources through preset discovery', () => {
  const baseUrl = 'http://127.0.0.1:3425/v1';
  const source = (agent: AgentKind) => ({ kind: 'magpie' as const, providerId: `supplier-${agent}`, snapshotId: `receipt-${agent}` });

  it('saves the shipped Magpie preset with edited addresses and distinct complete route IDs', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'magpie')!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
    const ids = ['channel-a/foo', 'channel-b/foo'];
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(async ({ agent }) => ({
      ok: true, models: ids.map(id => ({ id, name: 'Foo', discoveredSource: source(agent),
        discoverySnapshotId: `receipt-${agent}`, opaqueModelId: true })),
    }));
    renderWizard('magpie');
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fake-magpie-key' } });
    const endpoints = document.querySelectorAll('input[type="url"]');
    expect(endpoints).toHaveLength(3);
    ['http://127.0.0.1:4425', 'http://127.0.0.1:4425/v1', 'http://127.0.0.1:4425/v1'].forEach((value, index) =>
      fireEvent.change(endpoints[index], { target: { value } }));
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    const rows = await screen.findAllByText('Foo');
    expect(rows).toHaveLength(2);
    rows.forEach(row => fireEvent.click(row));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const [saved, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(saved.runtimes[agent]).toMatchObject({ catalogPresetId: 'magpie',
        baseUrl: 'http://127.0.0.1:4425' + (agent === 'claude-code' ? '' : '/v1'),
        wireProtocol: preset.runtimes[agent]!.wireProtocol });
      expect(saved.runtimes[agent]!.models.map(model => model.id)).toEqual(ids);
      expect(keys![agent]).toBe('fake-magpie-key');
    }
    const entries = unifiedModelEntries({ providers: [{ ...buildUserProvider(saved), connected: true }] });
    expect(entries.map(entry => entry.modelId)).toEqual(ids);
    for (const entry of entries) for (const agent of entry.candidates) {
      expect(entry.capabilities[agent]!.wireModelId).toBe(entry.modelId);
    }
  });

  it('retains full IDs and engine-owned receipts through the editable vLLM entry', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'vllm')!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
    const ids = ['chatgpt/foo', 'foo', 'xai/foo'];
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(async ({ agent }) => ({ ok: true, models:
      ids.map(id => ({ id, name: id, discoveredSource: source(agent), discoverySnapshotId: `receipt-${agent}`, opaqueModelId: true })) }));
    renderWizard('vllm');
    const endpoint = (await screen.findAllByDisplayValue('http://127.0.0.1:8000/v1'))[0];
    fireEvent.change(endpoint, { target: { value: baseUrl } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    for (const id of ids) fireEvent.click(await screen.findByText(id));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
    for (const agent of ['codex', 'pi'] as const) {
      expect(saved.runtimes[agent]!.baseUrl).toBe(baseUrl);
      expect(saved.runtimes[agent]!.models).toEqual(ids.map(id => expect.objectContaining({ id,
        discoveredSource: source(agent), discoverySnapshotId: `receipt-${agent}`, opaqueModelId: true })));
    }
    const provider = { ...buildUserProvider(saved), connected: true };
    const entries = unifiedModelEntries({ providers: [provider] });
    expect(entries.map(entry => entry.modelId)).toEqual(ids);
    for (const entry of entries) for (const agent of entry.candidates) {
      expect(entry.capabilities[agent]!.wireModelId).toBe(entry.modelId);
      expect(entry.capabilities[agent]!.discoveredSource).toEqual(source(agent));
    }
  });

  it.each(['finish', 'return'] as const)('lets refreshed sources and pricing replace old draft fields on %s, including successful removal', async action => {
    const agents = ['codex', 'pi'] as const;
    const oldSource = { kind: 'magpie' as const, providerId: 'Old source', snapshotId: 'old-receipt' };
    const config: CustomProviderConfig = { id: 'draft', name: 'Gateway', auth: { method: 'none' }, runtimes: Object.fromEntries(
      agents.map(agent => [agent, { baseUrl, wireProtocol: 'openai-chat', models: [
        { id: 'foo', name: 'Foo', opaqueModelId: true, discoveredSource: oldSource,
          discoverySnapshotId: 'old-receipt', discoveredCost: { input: 2, output: 8 } },
      ] }]),
    ) };
    const preset = { id: 'vllm', name: 'vLLM', authMethod: 'none' as const, runtimes: Object.fromEntries(
      agents.map(agent => [agent, { baseUrl, wireProtocol: 'openai-chat' as const, baseUrlEditable: true, models: [] }]),
    ) };
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(async ({ agent }) => ({ ok: true, models: [
      { id: 'foo', name: 'Foo', discoverySnapshotId: `receipt-${agent}`,
        ...(agent === 'pi' ? { discoveredSource: source(agent), discoveredCost: { input: 3, output: 15 } } : {}) },
    ] }));
    const onReturnCustom = vi.fn();
    render(<AddProviderWizard providers={[]} detected={{ agent: 'pi', apiKey: '', keys: {}, config, preset }}
      onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    if (action === 'finish') {
      fireEvent.click(finish);
      await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    } else {
      fireEvent.click(screen.getByText('settings.providers.wizard.back'));
      fireEvent.click(screen.getByText('settings.providers.wizard.back'));
      expect(onReturnCustom).toHaveBeenCalledOnce();
    }
    const saved = action === 'finish' ? vi.mocked(createCustomProvider).mock.calls[0][0] : onReturnCustom.mock.calls[0][0].config as CustomProviderConfig;
    for (const agent of agents) {
      const model = saved.runtimes[agent]!.models[0];
      expect(model.id).toBe('foo');
      expect(model.opaqueModelId).toBe(true);
      expect(model.discoverySnapshotId).toBe(`receipt-${agent}`);
      expect(model.discoveredSource).toEqual(agent === 'pi' ? source(agent) : undefined);
      expect(model.discoveredCost).toEqual(agent === 'pi' ? { input: 3, output: 15 } : undefined);
    }
  });
});

it.each([
  ['bundled', 'offline'], ['bundled', 'shared-discovery'],
  ['historical-compact', 'offline'], ['historical-compact', 'shared-discovery'],
  ['split-compact-fixture', 'shared-discovery'],
] as const)(
  'reproduction: retains declared CC membership for DeepSeek Vision Exp (%s, %s)',
  async (catalogKind, discovery) => {
    const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'deepseek')!);
    const registry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
    const id = 'deepseek-v4-flash-vision-exp';
    if (catalogKind !== 'bundled') {
      for (const runtime of Object.values(preset.runtimes)) {
        runtime!.models = runtime!.models.filter(m => ['deepseek-flash', 'deepseek-v4-pro'].includes(m.id));
      }
    }
    if (catalogKind === 'split-compact-fixture') {
      preset.runtimes['claude-code']!.models = preset.runtimes['claude-code']!.models.slice(0, 1);
    }
    expect(preset.runtimes['claude-code']!.models.some(m => m.id === id)).toBe(catalogKind === 'bundled');
    const projected = buildUserProvider({ id: 'reproduction', name: 'Reproduction', runtimes: {
      'claude-code': { catalogPresetId: preset.id, baseUrl: preset.runtimes['claude-code']!.baseUrl,
        models: [{ id, name: id }] },
    } }, { presets: [preset], modelRegistry: registry });
    expect(projected.models['claude-code']![0]).toMatchObject({
      id, api: 'anthropic-messages', route: { baseUrl: 'https://api.deepseek.com/anthropic' },
    });
    const response = { presets: [preset], modelRegistry: registry };
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue(response);
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue(discovery === 'offline'
      ? { ok: false }
      : { ok: true, models: [{ id, name: 'DeepSeek V4 Flash Vision Exp' }] });
    renderWizard(preset.id);
    await screen.findByDisplayValue('DeepSeek');
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-reproduction-fake' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    const name = await screen.findByText('DeepSeek V4 Flash Vision Exp');
    await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
    const row = name.closest('label')!;
    expect.soft(within(row).queryByText('settings.providers.models.capabilityNote')).toBeNull();
    fireEvent.click(row);
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = JSON.parse(JSON.stringify(vi.mocked(createCustomProvider).mock.calls[0][0]));
    expect(saved.runtimes['claude-code']?.models.map((m: { id: string }) => m.id)).toContain(id);
    const reloaded = buildUserProvider(saved, { presets: [preset], modelRegistry: registry });
    expect(reloaded.models['claude-code']?.find(m => m.id === id)).toMatchObject({
      api: 'anthropic-messages', route: { baseUrl: 'https://api.deepseek.com/anthropic' },
    });
  },
);

it('keeps Registry engine exclusions through shared discovery and saving', async () => {
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'deepseek')!);
  const registry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
  const id = 'deepseek-v4-flash-vision-exp';
  for (const runtime of Object.values(preset.runtimes)) runtime!.models = runtime!.models.filter(m => m.id !== id);
  registry.models.push({ id: 'test/codex-only', name: 'Codex only', routes: [{
    providerId: preset.id, modelId: id, agents: ['codex'],
  }] });
  registry.models.push({ id: 'test/media', name: 'Media only', mode: 'image_generation', routes: [{
    providerId: preset.id, modelId: 'media-only', agents: [],
  }] });
  expect(parseModelRegistry(registry).ok).toBe(true);
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset], modelRegistry: registry });
  vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: [
    { id, name: 'Codex only' }, { id: 'media-only', name: 'Media only' },
  ] });
  renderWizard(preset.id);
  await screen.findByDisplayValue('DeepSeek');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'registry-membership-test-value' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  const row = (await screen.findByText('Codex only')).closest('label')!;
  await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
  fireEvent.click(row);
  fireEvent.click((await screen.findByText('Media only')).closest('label')!);
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const saved = JSON.parse(JSON.stringify(vi.mocked(createCustomProvider).mock.calls[0][0]));
  const idsFor = (agent: string) => saved.runtimes[agent]?.models.map((m: { id: string }) => m.id) ?? [];
  expect(idsFor('claude-code')).not.toContain(id);
  expect(idsFor('codex')).toContain(id);
  expect(idsFor('claude-code')).not.toContain('media-only');
  expect(idsFor('codex')).not.toContain('media-only');
  expect(idsFor('pi')).toEqual(expect.arrayContaining([id, 'media-only']));
});

it('retained remote catalog keeps Vision Exp CC membership after merging', async () => {
  const snapshot = JSON.stringify({ version: '2', providers: BUNDLED_CATALOG.providers,
    presets: [retainedDeepSeek.preset], modelRegistry: retainedDeepSeek.registry });
  parseCatalog(snapshot);
  const loaded = await loadCatalogWithSource({ url: 'https://retained-catalog.example/catalog' }, {
    fetchText: async () => snapshot,
  });
  expect(loaded.source).toBe('remote');
  expect(loaded.catalog.modelRegistry?.updatedAt).toBe(BUNDLED_CATALOG.modelRegistry?.updatedAt);
  const preset = loaded.catalog.presets!.find(p => p.id === 'deepseek')!;
  const id = 'deepseek-v4-flash-vision-exp';
  expect(BUNDLED_CATALOG.presets!.find(p => p.id === 'deepseek')!.runtimes['claude-code']!.models.some(m => m.id === id)).toBe(true);
  expect(preset.runtimes['claude-code']!.models.map(m => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  expect(preset.runtimes.pi!.baseUrl).toBe('https://api.deepseek.com/anthropic');
  const response = { presets: [preset], modelRegistry: loaded.catalog.modelRegistry };
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue(response);
  vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: false });
  renderWizard('deepseek');
  await screen.findByDisplayValue('DeepSeek');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-reproduction-fake' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  const row = (await screen.findByText('DeepSeek V4 Flash Vision Exp')).closest('label')!;
  expect(within(row).queryByText('settings.providers.models.capabilityNote')).toBeNull();
  fireEvent.click(row);
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
  expect(saved.runtimes.codex!.models.some(m => m.id === id)).toBe(true);
  expect(saved.runtimes.pi?.models.some(m => m.id === id) ?? false).toBe(true);
  expect(saved.runtimes['claude-code']!.models.some(m => m.id === id)).toBe(true);
});

it.each(['missing', 'v5'] as const)('keeps new shared-discovery models with %s Registry', async kind => {
  const preset = parseCatalog({ version: '2', providers: BUNDLED_CATALOG.providers,
    presets: [retainedDeepSeek.preset] }).presets![0];
  const modelRegistry = kind === 'missing' ? undefined : { schemaVersion: 5 as const,
    updatedAt: '2026-10-30T08:00:00.000Z', models: [] };
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset], modelRegistry });
  vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true,
    models: [{ id: 'deepseek-new-upstream', name: 'New upstream model' }] });
  renderWizard('deepseek');
  await screen.findByDisplayValue('DeepSeek');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test-legacy' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  fireEvent.click(await screen.findByText('New upstream model'));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    expect(saved.runtimes[agent]?.models.map(model => model.id)).toContain('deepseek-new-upstream');
  }
});

it('keeps LongCat discovery in its uncovered legacy Messages runtime', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'longcat')!;
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({
    presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true,
    models: [{ id: 'longcat-new-upstream', name: 'New LongCat model' }] });
  renderWizard(preset.id);
  await screen.findByDisplayValue('LongCat');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test-longcat' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  fireEvent.click(await screen.findByText('New LongCat model'));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const config = vi.mocked(createCustomProvider).mock.calls[0][0];
  const provider = buildUserProvider(config, { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const discovered = provider.models['claude-code']?.find(m => m.id === 'longcat-new-upstream');
  expect(discovered).toBeDefined();
  expect(discovered).not.toHaveProperty('interfaceId');
  expect(discovered).not.toHaveProperty('route');
  expect(provider.routing['claude-code']?.upstream).toBe('https://api.longcat.chat/anthropic');
});

it('keeps a supplemental interface pin when returning an identified draft to the custom form', async () => {
  const baseUrl = 'https://handoff.example/v1';
  const preset = { id: 'pin-handoff', name: 'Pin handoff', runtimes: {
    'claude-code': { baseUrl, models: [{ id: 'seed', name: 'Seed' }] },
  } };
  const registry = { schemaVersion: 6 as const, updatedAt: '2026-11-02T00:00:00Z',
    interfaceProfiles: [
      { id: 'handoff-messages', providerId: preset.id, api: 'anthropic-messages' as const,
        baseUrl, inputBaseUrls: [baseUrl], defaultFor: ['claude-code' as const] },
      { id: 'handoff-chat', providerId: preset.id, api: 'openai-completions' as const,
        baseUrl, inputBaseUrls: [baseUrl] },
    ], models: [{ id: 'test/supplemental', name: 'Supplemental', routes: [{
      providerId: preset.id, modelId: 'supplemental', agents: ['claude-code' as const],
      interfaces: [{ profileId: 'handoff-chat' }],
    }] }] };
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset], modelRegistry: registry });
  const onReturnCustom = vi.fn();
  render(<AddProviderWizard providers={[]} detected={{ preset, agent: 'claude-code', apiKey: 'fake-key',
    config: { id: 'draft', name: 'Pin handoff', runtimes: { 'claude-code': { baseUrl, models: preset.runtimes['claude-code'].models } } },
    catalog: { ok: true, models: [{ id: 'supplemental', name: 'Supplemental' }] },
  }} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
  await clickNext();
  fireEvent.click(await screen.findByText('Supplemental'));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
  const returned = JSON.parse(JSON.stringify(onReturnCustom.mock.calls[0][0].config));
  expect(returned.runtimes['claude-code']).toMatchObject({ catalogPresetId: preset.id,
    models: expect.arrayContaining([expect.objectContaining({ id: 'supplemental', interfaceId: 'handoff-chat' })]) });
  expect(buildUserProvider(returned, { presets: [preset], modelRegistry: registry }).models['claude-code']!
    .find(m => m.id === 'supplemental')).toMatchObject({ api: 'openai-completions', route: { wireProtocol: 'openai-chat' } });
});

it.each([
  ['finish', 'api'], ['return', 'api'], ['finish', 'piApi'], ['return', 'piApi'],
] as const)('preserves explicit %s handoff protocol selected with %s', async (path, field) => {
  const preset = parseCatalog({ version: '2', providers: BUNDLED_CATALOG.providers,
    presets: [retainedDeepSeek.preset] }).presets![0];
  const id = 'deepseek-v4-flash-vision-exp';
  const onReturnCustom = vi.fn();
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({
    presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const original = { id: 'explicit', name: 'Explicit API', runtimes: { pi: {
    baseUrl: preset.runtimes.pi!.baseUrl, catalogPresetId: preset.id,
    models: [{ id, name: 'Explicit vision', [field]: 'anthropic-messages' as const }],
  } } };
  render(<AddProviderWizard providers={[]} detected={{ preset, agent: 'pi', apiKey: 'fake-key',
    config: original, catalog: { ok: true, models: [{ id, name: 'Explicit vision' }] },
  }} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
  await clickNext();
  const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
  await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
  let config;
  if (path === 'finish') {
    fireEvent.click(finish);
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    config = vi.mocked(createCustomProvider).mock.calls[0][0];
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    config = onReturnCustom.mock.calls[0][0].config;
  }
  const registry = { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry };
  const expected = buildUserProvider(original, registry).models.pi!.find(m => m.id === id)!;
  const actual = buildUserProvider(config, registry).models.pi!.find(m => m.id === id)!;
  expect(expected.api).toBe('anthropic-messages');
  expect(actual).toMatchObject({ api: expected.api, route: expected.route });
});

it.each(['delayed', 'failed'] as const)('waits for a %s catalog before building an identified draft model list', async catalogState => {
  const preset = parseCatalog({ version: '2', providers: BUNDLED_CATALOG.providers,
    presets: [retainedDeepSeek.preset] }).presets![0];
  let completeCatalog!: (value: { presets: typeof preset[]; modelRegistry: typeof BUNDLED_CATALOG.modelRegistry }) => void;
  if (catalogState === 'delayed') {
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockReturnValue(new Promise(resolve => { completeCatalog = resolve; }));
  } else vi.mocked(window.electronAPI.maker.listProviderPresets).mockRejectedValue(new Error('Catalog unavailable'));
  vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: false });
  render(<AddProviderWizard providers={[]} detected={{ preset, agent: 'claude-code', apiKey: 'fake-key',
    config: { id: 'delayed', name: 'Delayed catalog', runtimes: {
      'claude-code': { baseUrl: preset.runtimes['claude-code']!.baseUrl, models: [] },
    } },
  }} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
  const next = screen.getByRole('button', { name: 'settings.providers.wizard.next' });
  expect(next.hasAttribute('disabled')).toBe(true);
  fireEvent.click(next);
  expect(window.electronAPI.maker.fetchProviderModels).not.toHaveBeenCalled();
  if (catalogState === 'delayed') completeCatalog({ presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  await waitFor(() => expect(next.hasAttribute('disabled')).toBe(false));
  fireEvent.click(next);
  const row = (await screen.findByText('DeepSeek V4 Flash Vision Exp')).closest('label')!;
  expect(within(row).queryByText('settings.providers.models.capabilityNote')).toBeNull();
  fireEvent.click(row);
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
  for (const agent of ['claude-code', 'pi'] as const) {
    expect(saved.runtimes[agent]?.models.map(m => m.id)).toContain('deepseek-v4-flash-vision-exp');
  }

});

describe('AddProviderWizard — preset 直达', () => {
  it.each(['not-installed', 'update-available'] as const)('opens the reviewed official engine release for %s', async installState => {
    __resetInstalledGhostsStoreForTest();
    const action = installState === 'not-installed' ? 'settings.providers.wizard.installAndConfigure' : 'settings.ghosts.market.update';
    const query = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: [], officialIds: ['tool'], totalOfficial: 2, nextCursor: 'next' }).mockResolvedValueOnce({
      items: [{ name: 'DeepSeek Harness', description: '', ghostId: 'dsh-acp', pluginId: 'official-engine' }], officialIds: ['official-engine'], totalOfficial: null, nextCursor: 'community-only',
    });
    Object.assign(window.electronAPI, { pluginMarket: { officialModelPlugins: query, cancelOfficialModelPlugins: vi.fn().mockResolvedValue(undefined) } });
    const detail = vi.fn().mockResolvedValue({ pluginId: 'official-engine', ghostId: 'dsh-acp', name: 'DeepSeek Harness', description: '', sourceType: 'server',
      scope: 'public', publisherKind: 'official', releaseId: 'r1', installState, manifest: { harnesses: [{ protocol: 'acp' }] } });
    const install = vi.fn().mockRejectedValue({ code: 'MUTATION_CANCELLED' });
    Object.assign(window.electronAPI.pluginMarket, { detail, install });
    const ghosts = installState === 'update-available' ? [{ manifest: { id: 'dsh-acp', version: '0.1.0' },
      dir: '/plugins/dsh-acp', enabled: true, approval: { state: 'approved', revision: 'previous' } }] : [];
    Object.assign(window.electronAPI, { ghosts: { listSync: () => ({ ghosts }), onChanged: () => () => {} } });
    render(<AddProviderWizard providers={[]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} showOfficialModelPlugins />);
    await screen.findByText('settings.ghosts.market.unavailable');
    expect(screen.getByText('DeepSeek')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.retryPlugin' }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.contribution.loadMore' }));
    await screen.findByRole('button', { name: /DeepSeek Harness/ });
    expect(screen.queryByText('settings.ghosts.market.unavailable')).toBeNull();
    const search = screen.getByRole('textbox', { name: 'settings.providers.wizard.searchPlaceholder' });
    fireEvent.change(search, { target: { value: 'litellm' } });
    expect(screen.queryByText('DeepSeek Harness')).toBeNull();
    fireEvent.change(search, { target: { value: 'harness' } });
    expect(screen.queryByText('Image tool')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /DeepSeek Harness/ }));
    await screen.findByRole('button', { name: action });
    expect(detail).toHaveBeenCalledWith('official-engine');
    fireEvent.click(screen.getByRole('button', { name: action }));
    await waitFor(() => expect(install).toHaveBeenCalledWith('official-engine', {
      ...(installState === 'update-available' ? { expectedInstalledApproval: 'approved:previous' } : {}),
      expectedReleaseId: 'r1', expectedManifest: { harnesses: [{ protocol: 'acp' }] }, allowSourceReplacement: false,
      installSource: 'official_model_setup',
    }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    expect(screen.getByRole('textbox', { name: 'settings.providers.wizard.searchPlaceholder' })).toHaveProperty('value', 'harness');
    expect(query.mock.calls).toEqual([[null], [null], ['next']]);
  });

  it.each(['Updated description', null])('shows reviewed plugin metadata with description %s', async description => {
    const cached = { name: 'Listed engine', description: 'Listed description', ghostId: 'engine', pluginId: 'official-engine' };
    const officialModelPlugins = vi.fn().mockResolvedValue({
      items: [cached], officialIds: [cached.pluginId], totalOfficial: 1, nextCursor: null,
    });
    const detail = vi.fn().mockResolvedValue({ ...cached, name: 'Renamed engine', description,
      scope: 'public', sourceType: 'server', publisherKind: 'official', installState: 'not-installed',
      manifest: { harnesses: [{ protocol: 'acp' }] } });
    Object.assign(window.electronAPI, { pluginMarket: { officialModelPlugins, detail,
      cancelOfficialModelPlugins: vi.fn().mockResolvedValue(undefined) } });
    render(<AddProviderWizard providers={[]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} showOfficialModelPlugins />);
    fireEvent.click(await screen.findByRole('button', { name: /Listed engine/ }));
    await screen.findByRole('button', { name: 'settings.providers.wizard.installAndConfigure' });
    expect(screen.getByRole('heading', { name: 'Renamed engine' })).toBeTruthy();
    if (description) expect(screen.getByText(description)).toBeTruthy();
    expect(screen.queryByText('Listed description')).toBeNull();
    expect(detail).toHaveBeenCalledTimes(1);
  });

  it('opens custom configuration from the header and leaves only cancel below the list', async () => {
    const onOpenCustomForm = vi.fn();
    const onClose = vi.fn();
    render(<AddProviderWizard providers={[]} onOpenCustomForm={onOpenCustomForm} onClose={onClose} onDone={vi.fn()} />);
    await screen.findByText('DeepSeek');

    const custom = screen.getByRole('button', { name: 'settings.providers.wizard.customAction' });
    const title = screen.getByRole('heading', { name: 'settings.providers.wizard.title' });
    expect(title.parentElement?.contains(custom)).toBe(true);
    expect(screen.queryByText('settings.providers.wizard.customTitle')).toBeNull();
    expect(screen.queryByText('settings.providers.wizard.customMeta')).toBeNull();
    expect(screen.queryByText('settings.providers.wizard.pickHint')).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.providers.wizard.cancel' })).toBeTruthy();

    fireEvent.click(custom);
    await waitFor(() => expect(onOpenCustomForm).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps search, supplier selection, back navigation and cancellation working', async () => {
    const onClose = vi.fn();
    render(<AddProviderWizard providers={[]} onOpenCustomForm={vi.fn()} onClose={onClose} onDone={vi.fn()} />);
    await screen.findByText('DeepSeek');
    const search = screen.getByRole('textbox', { name: 'settings.providers.wizard.searchPlaceholder' });
    await waitFor(() => expect(document.activeElement).toBe(search));
    fireEvent.change(search, { target: { value: 'DeepSeek' } });
    expect(screen.queryByText('LiteLLM')).toBeNull();
    fireEvent.click(screen.getByText('DeepSeek').closest('button')!);
    await screen.findByDisplayValue('DeepSeek');
    expect(screen.queryByRole('button', { name: 'settings.providers.wizard.customAction' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /settings.providers.wizard.back/ }));
    await screen.findByRole('textbox', { name: 'settings.providers.wizard.searchPlaceholder' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.cancel' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('adds llama.cpp immediately without checking, installing or starting the runtime', async () => {
    let finish!: () => void;
    vi.mocked(window.electronAPI.maker.llamaCppEnsure).mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const onDone = vi.fn();
    render(<AddProviderWizard providers={[]} onClose={vi.fn()} onDone={onDone} onOpenCustomForm={vi.fn()} />);
    const row = await screen.findByRole('button', { name: /settings.providers.llamacpp.title/ });
    fireEvent.click(row);
    expect(row.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(row);
    expect(window.electronAPI.maker.llamaCppEnsure).toHaveBeenCalledOnce();
    finish();
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('cindy-local-llamacpp'));
    expect(window.electronAPI.maker.llamaCppStatus).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.llamaCppInstall).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.llamaCppStart).not.toHaveBeenCalled();
  });
  it('keeps the Codex and Pi addresses of an existing llama.cpp server in sync until one is edited separately', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'llamacpp')!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: [{ id: 'qwen3-8b', name: 'qwen3-8b' }] });
    renderWizard('llamacpp');
    const [first] = await screen.findAllByDisplayValue('http://127.0.0.1:8080/v1');
    fireEvent.change(first!, { target: { value: 'http://127.0.0.1:8081/v1' } });
    expect(screen.getAllByDisplayValue('http://127.0.0.1:8081/v1').length).toBeGreaterThan(1);
    expect(screen.queryAllByDisplayValue('http://127.0.0.1:8080/v1')).toHaveLength(0);
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    fireEvent.click(await screen.findByText('qwen3-8b'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(Object.values(config.runtimes).map(rt => rt?.baseUrl)).toEqual(Object.keys(config.runtimes).map(() => 'http://127.0.0.1:8081/v1'));
    expect(config.runtimes.pi?.baseUrl).toBe('http://127.0.0.1:8081/v1');
  });
  it('connects an existing llama.cpp server from the preset deep link without touching the managed runtime', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'llamacpp')!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true,
      models: [{ id: 'qwen3-8b', name: 'qwen3-8b' }, { id: 'gemma-4', name: 'gemma-4' }, { id: 'glm-5-air', name: 'glm-5-air' }],
    });
    renderWizard('llamacpp');
    expect(await screen.findAllByDisplayValue('http://127.0.0.1:8080/v1')).not.toHaveLength(0);
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    fireEvent.click(await screen.findByText('qwen3-8b'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(config.id).not.toBe('cindy-local-llamacpp');
    expect(config.runtimes.pi?.baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(config.runtimes.pi?.models.map(m => m.id)).toContain('qwen3-8b');
    expect(window.electronAPI.maker.llamaCppEnsure).not.toHaveBeenCalled();
  });
  it.each([
    ['detected', ['llamacpp'], 'settings.providers.wizard.groupDetectedLocal'],
    ['not detected', [], 'settings.providers.wizard.moreLocal'],
  ])('lists the existing llama.cpp server entry when %s, even with the managed runtime added', async (_label, detectedLocalPresetIds, group) => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'llamacpp')!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
    vi.mocked(window.electronAPI.maker.localModelList).mockResolvedValue({
      status: { runtime: 'ollama', kind: 'absent', appInstalled: false },
      models: [],
      memoryGb: 0,
      detectedLocalPresetIds,
    } as unknown as Awaited<ReturnType<typeof window.electronAPI.maker.localModelList>>);
    const managed = { ...anthropicProvider, id: 'cindy-local-llamacpp', name: 'llama.cpp', source: 'user' } as ProviderView;
    render(<AddProviderWizard providers={[managed]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
    const label = await screen.findByText(group);
    const row = await screen.findByRole('button', { name: /llama\.cpp/ });
    expect(label.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('settings.providers.llamacpp.subtitle')).toBeNull();
    fireEvent.click(row);
    expect(await screen.findAllByDisplayValue('http://127.0.0.1:8080/v1')).not.toHaveLength(0);
    expect(window.electronAPI.maker.llamaCppEnsure).not.toHaveBeenCalled();
  });
  it('官方 API 入口逐一显式声明 Pi 协议，不依赖 Claude runtime 派生', () => {
    expect(OFFICIAL_API_PRESETS.anthropic?.runtimes.pi?.wireProtocol).toBe('anthropic-messages');
    expect(OFFICIAL_API_PRESETS.openai?.runtimes.pi?.wireProtocol).toBe('openai-responses');
    expect(OFFICIAL_API_PRESETS.xai?.runtimes.pi?.wireProtocol).toBe('openai-chat');
  });

  it('presets 载入后直达表单步:名称预填预设名,出现 API Key 输入', async () => {
    renderWizard('deepseek');

    await waitFor(() =>
      expect(screen.getByText('settings.providers.wizard.nameLabel')).not.toBeNull(),
    );
    expect(screen.getByDisplayValue('DeepSeek')).not.toBeNull();
    expect(screen.getByPlaceholderText('sk-…')).not.toBeNull();
    expect(screen.queryByPlaceholderText('settings.providers.wizard.searchPlaceholder')).toBeNull();
  });

  it('API Key 默认遮罩,eye 能切明文再切回(粘贴后核对)', async () => {
    renderWizard('deepseek');

    const keyInput = await screen.findByPlaceholderText('sk-…');
    expect(keyInput.getAttribute('type')).toBe('password');
    expect(keyInput.getAttribute('autocomplete')).toBe('off');
    expect(keyInput.getAttribute('spellcheck')).toBe('false');

    fireEvent.click(screen.getByLabelText('settings.apiKey.showKey'));
    expect(keyInput.getAttribute('type')).toBe('text');

    fireEvent.click(screen.getByLabelText('settings.apiKey.hideKey'));
    expect(keyInput.getAttribute('type')).toBe('password');
  });

  it('密钥框底色是 DESIGN.md §4 的 --surface-elevated,不是 settings 的 ivory', async () => {
    renderWizard('deepseek');

    const cls = (await screen.findByPlaceholderText('sk-…')).className;
    expect(cls).toContain('bg-[var(--surface-elevated)]');
    expect(cls).not.toContain('bg-[var(--settings-input-bg)]');
  });

  it('OAuth 授权步提供「改用 API Key 接入」→ 切到官方 API 预设表单', async () => {
    render(
      React.createElement(AddProviderWizard, {
        providers: [anthropicProvider],
        entry: { kind: 'builtin' as const, providerId: 'anthropic' },
        onOpenCustomForm: vi.fn(),
        onClose: vi.fn(),
        onDone: vi.fn(),
      }),
    );

    const useApiKey = await screen.findByText('settings.providers.wizard.useApiKey');
    fireEvent.click(useApiKey);

    await waitFor(() =>
      expect(screen.getByText('settings.providers.wizard.nameLabel')).not.toBeNull(),
    );
    expect(screen.getByDisplayValue('Anthropic API')).not.toBeNull();
    expect(screen.queryByText(/api\.anthropic\.com/)).toBeNull();
    expect(screen.getByRole('link', { name: 'settings.providers.wizard.setupLink.apiKey' }).getAttribute('href')).toBe('https://console.anthropic.com/settings/keys');
  });

  it('官方 API 预设:列模型失败 → 第三步仍有推荐模型预勾,可完成(Greptile P1 回归)', async () => {
    render(
      React.createElement(AddProviderWizard, {
        providers: [anthropicProvider],
        entry: { kind: 'builtin' as const, providerId: 'anthropic' },
        onOpenCustomForm: vi.fn(),
        onClose: vi.fn(),
        onDone: vi.fn(),
      }),
    );

    fireEvent.click(await screen.findByText('settings.providers.wizard.useApiKey'));
    await waitFor(() =>
      expect(screen.getByText('settings.providers.wizard.nameLabel')).not.toBeNull(),
    );
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    await clickNext();
    await waitFor(() =>
      expect(screen.getByText('settings.providers.wizard.fetchFailed')).not.toBeNull(),
    );
    expect(screen.getByText('Claude Opus 5')).not.toBeNull();
    expect(screen.getByText('Claude Sonnet 5')).not.toBeNull();
    expect(screen.getAllByText('Claude Haiku 4.5').length).toBeGreaterThan(0);
    expect(
      (screen.getByText('settings.providers.wizard.finish').closest('button') as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('官方 API 预设保存引用，解析后继承目录窗口', async () => {
    render(
      React.createElement(AddProviderWizard, {
        providers: [anthropicProvider],
        entry: { kind: 'builtin' as const, providerId: 'anthropic' },
        onOpenCustomForm: vi.fn(),
        onClose: vi.fn(),
        onDone: vi.fn(),
      }),
    );

    fireEvent.click(await screen.findByText('settings.providers.wizard.useApiKey'));
    await waitFor(() =>
      expect(screen.getByText('settings.providers.wizard.nameLabel')).not.toBeNull(),
    );
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    await clickNext();
    await waitFor(() => expect(screen.getByText('Claude Opus 5')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    const models = config.runtimes['claude-code']?.models ?? [];
    expect(models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'claude-opus-5', discoveredMetadata: {} }),
        expect.objectContaining({ id: 'claude-sonnet-5', discoveredMetadata: {} }),
        expect.objectContaining({ id: 'claude-haiku-4-5', discoveredMetadata: {} }),
      ]),
    );
    const codex = config.runtimes.codex;
    expect(codex?.wireProtocol).toBe('anthropic-messages');
    expect(codex?.baseUrl).toBe('https://api.anthropic.com');
    expect(codex?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'claude-opus-5', discoveredMetadata: {} }),
        expect.objectContaining({ id: 'claude-sonnet-5', discoveredMetadata: {} }),
        expect.objectContaining({ id: 'claude-haiku-4-5', discoveredMetadata: {} }),
      ]),
    );
    const keys = vi.mocked(createCustomProvider).mock.calls[0][1];
    expect(keys).toMatchObject({ 'claude-code': 'sk-test', codex: 'sk-test' });
    expect(config.runtimes.pi).toEqual({
      catalogPresetId: 'anthropic-api',
      baseUrl: 'https://api.anthropic.com',
      wireProtocol: 'anthropic-messages',
      models: expect.arrayContaining([
        expect.objectContaining({ id: 'claude-opus-5', discoveredMetadata: {} }),
        expect.objectContaining({ id: 'claude-sonnet-5', discoveredMetadata: {} }),
        expect.objectContaining({ id: 'claude-haiku-4-5', discoveredMetadata: {} }),
      ]),
    });
    expect(keys.pi).toBe('sk-test');
    const { presets } = await window.electronAPI.maker.listProviderPresets();
    const projected = buildUserProvider(config, {
      presets,
      modelRegistry: BUNDLED_CATALOG.modelRegistry,
    });
    expect(projected.models['claude-code']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'claude-opus-5', contextWindow: 1_000_000 }),
        expect.objectContaining({ id: 'claude-haiku-4-5', contextWindow: 200_000 }),
      ]),
    );
    expect(
      config.runtimes['claude-code']?.models.every((model) => model.contextWindow === undefined),
    ).toBe(true);
  });

  it('Pi 预设通过引用继承 reasoning 能力与支持档位', async () => {
    renderWizard('pi-reasoning');

    await waitFor(() => expect(screen.getByDisplayValue('Pi Reasoning')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.getByText('Reasoning Model')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.pi?.models).toEqual([
      expect.objectContaining({
        id: 'reasoning-model',
        discoveredMetadata: {},
      }),
    ]);
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    const { presets } = await window.electronAPI.maker.listProviderPresets();
    expect(config.runtimes.pi?.catalogPresetId).toBe('pi-reasoning');
    expect(buildUserProvider(config, { presets }).models.pi?.[0]).toMatchObject({
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    });
  });

  it('预设已有显式 Pi runtime 时不被 Claude 自动初始化覆盖', async () => {
    renderWizard('explicit-pi');

    await waitFor(() => expect(screen.getByDisplayValue('Explicit Pi')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.getByText('Pi Model')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    expect(config.runtimes.pi).toEqual({
      catalogPresetId: 'explicit-pi',
      baseUrl: 'https://explicit.example/pi',
      wireProtocol: 'openai-chat',
      models: [{ id: 'pi-model', name: 'Pi Model', discoveredMetadata: {} }],
    });
    expect(keys.pi).toBe('sk-test');
  });

  it('取消 Pi 模型保留目录但不开启，也不从 Claude 复制模型', async () => {
    renderWizard('explicit-pi');

    await waitFor(() => expect(screen.getByDisplayValue('Explicit Pi')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    const piModel = await screen.findByText('Pi Model');
    fireEvent.click(piModel.closest('label') as HTMLLabelElement);
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    expect(config.runtimes['claude-code']).toEqual({
      catalogPresetId: 'explicit-pi',
      baseUrl: 'https://explicit.example/anthropic',
      models: [{ id: 'claude-model', name: 'Claude Model', discoveredMetadata: {} }],
    });
    expect(config.runtimes.pi?.models).toEqual([{ id: 'pi-model', name: 'Pi Model', discoveredMetadata: {}, defaultEnabled: false }]);
    expect(keys.pi).toBe('sk-test');
  });

  it('Claude runtime 带自定义请求路径时不自动生成 Pi runtime', async () => {
    renderWizard('claude-request-path');

    await waitFor(() => expect(screen.getByDisplayValue('Claude Request Path')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.getByText('Path Model')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    expect(config.runtimes['claude-code']).toMatchObject({
      requestPath: '/tenant/acme/messages',
    });
    expect(config.runtimes.pi).toBeUndefined();
    expect(keys.pi).toBeUndefined();
  });

  it('缺少显式 Pi runtime 的预设不会从 Claude runtime 静默派生', async () => {
    renderWizard('claude-only');

    await waitFor(() => expect(screen.getByDisplayValue('Claude Only')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.getByText('Claude Only Model')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    expect(config.runtimes['claude-code']?.models).toEqual([
      { id: 'claude-only-model', name: 'Claude Only Model', discoveredMetadata: {} },
    ]);
    expect(config.runtimes.pi).toBeUndefined();
    expect(keys.pi).toBeUndefined();
  });

  it('editable preset saves the edited base URL and exact request path', async () => {
    const editablePreset = {
      id: 'local-gateway',
      name: 'Local Gateway',
      runtimes: {
        codex: {
          baseUrl: 'http://127.0.0.1:4000/v1',
          baseUrlEditable: true,
          requestPath: '/tenant/acme/infer',
          models: [{ id: 'local-model', name: 'Local model' }],
        },
      },
    };
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValueOnce({
      presets: [editablePreset],
    });
    renderWizard('local-gateway');

    const baseUrl = await screen.findByDisplayValue('http://127.0.0.1:4000/v1');
    fireEvent.change(baseUrl, { target: { value: 'http://localhost:11434/custom' } });
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'local-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));

    await waitFor(() => expect(screen.getByText('Local model')).not.toBeNull());
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'http://localhost:11434/custom' }),
    );
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex).toMatchObject({
      baseUrl: 'http://localhost:11434/custom',
      requestPath: '/tenant/acme/infer',
    });
  });

  it('copies a filled account slot across editable engines', async () => {
    const preset = {
      id: 'azure-slots',
      name: 'Azure Slots',
      runtimes: {
        pi: {
          baseUrl: 'https://{resource}.openai.azure.com/openai/v1',
          baseUrlEditable: true,
          wireProtocol: 'openai-chat' as const,
          models: [{ id: 'm', name: 'M' }],
        },
        codex: {
          baseUrl: 'https://{resource}.openai.azure.com/openai/v1',
          baseUrlEditable: true,
          wireProtocol: 'openai-responses' as const,
          models: [{ id: 'm', name: 'M' }],
        },
      },
    };
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValueOnce({ presets: [preset] });
    renderWizard('azure-slots');
    const inputs = await screen.findAllByDisplayValue('https://{resource}.openai.azure.com/openai/v1');
    expect(inputs).toHaveLength(2);
    fireEvent.change(inputs[0], { target: { value: 'https://myres.openai.azure.com/openai/v1' } });
    expect(screen.getAllByDisplayValue('https://myres.openai.azure.com/openai/v1')).toHaveLength(2);
  });

  it('accepts the official Vertex global host and rejects an unrelated host on the Vertex template', async () => {
    const preset = {
      id: 'google-vertex',
      name: 'Google Vertex AI',
      runtimes: {
        pi: {
          baseUrl: 'https://{location}-aiplatform.googleapis.com',
          baseUrlEditable: true,
          wireProtocol: 'google-generative-ai' as const,
          models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
        },
        codex: {
          baseUrl: 'https://{location}-aiplatform.googleapis.com',
          baseUrlEditable: true,
          wireProtocol: 'google-generative-ai' as const,
          models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
        },
      },
    };
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValueOnce({ presets: [preset] });
    renderWizard('google-vertex');
    const inputs = await screen.findAllByDisplayValue('https://{location}-aiplatform.googleapis.com');
    const next = screen.getByText('settings.providers.wizard.next').closest('button') as HTMLButtonElement;
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'vertex-key' } });
    expect(next.disabled).toBe(true);

    fireEvent.change(inputs[0], { target: { value: 'https://attacker.example' } });
    expect(next.disabled).toBe(true);

    fireEvent.change(inputs[0], { target: { value: 'https://aiplatform.googleapis.com' } });
    expect(screen.getAllByDisplayValue('https://aiplatform.googleapis.com')).toHaveLength(2);
    expect(next.disabled).toBe(false);
  });

  it('LiteLLM:模型发现失败时可手填模型 ID，并以 none 鉴权保存', async () => {
    renderWizard('litellm');

    await waitFor(() => expect(screen.getByDisplayValue('LiteLLM Proxy')).not.toBeNull());
    expect(screen.queryByPlaceholderText('sk-…')).toBeNull();
    expect(screen.getByText('settings.providers.wizard.noAuthNote')).not.toBeNull();

    const endpoint = screen.getByDisplayValue('http://127.0.0.1:4000/v1');
    fireEvent.change(endpoint, { target: { value: 'http://localhost:4100/v1' } });
    const next = screen
      .getByText('settings.providers.wizard.next')
      .closest('button') as HTMLButtonElement;
    expect(next.disabled).toBe(false);
    fireEvent.click(next);

    const manualModel = await screen.findByPlaceholderText(
      'settings.providers.wizard.manualModelPlaceholder',
    );
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codex',
        baseUrl: 'http://localhost:4100/v1',
        authMethod: 'none',
        apiKey: null,
      }),
    );
    fireEvent.change(manualModel, { target: { value: 'local-model' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    expect(screen.getByText('local-model')).not.toBeNull();
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCustomProvider).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        auth: { method: 'none' },
        runtimes: {
          codex: expect.objectContaining({
            baseUrl: 'http://localhost:4100/v1',
            requestPath: '/tenant/acme/infer',
            models: [{ id: 'local-model', name: 'local-model', discoveredMetadata: {} }],
          }),
        },
      }),
    );
    expect(vi.mocked(createCustomProvider).mock.calls[0][1]).toEqual({});
  });

  it('none 预设的远端 modelsUrl 会在第二步阻止继续', async () => {
    renderWizard('unsafe-no-auth-discovery');

    await waitFor(() =>
      expect(screen.getByDisplayValue('Unsafe no-auth discovery')).not.toBeNull(),
    );
    const next = screen
      .getByText('settings.providers.wizard.next')
      .closest('button') as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    expect(window.electronAPI.maker.fetchProviderModels).not.toHaveBeenCalled();
  });

  it('共享模型目录不会扩大 OpenCode 的逐协议模型归属', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true,
      models: [
        { id: 'minimax-m3', name: 'MiniMax M3' },
        { id: 'glm-5.2', name: 'GLM-5.2', discoveredMetadata: {} },
      ],
    });
    renderWizard('opencode-go');

    await waitFor(() => expect(screen.getByDisplayValue('OpenCode Go')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.getByText('MiniMax M3')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(config.runtimes['claude-code']?.models.filter(m => m.defaultEnabled !== false).map((model) => model.id)).toEqual(['minimax-m3']);
    expect(config.runtimes.codex?.models.filter(m => m.defaultEnabled !== false).map((model) => model.id)).toEqual(['glm-5.2']);
  });

  it('拉取新增模型带端点上报的 contextWindow 入库(Codex P1 回归)', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true,
      models: [{ id: 'deepseek-v4', name: 'DeepSeek V4', contextWindow: 262_144 }],
    });
    renderWizard('deepseek');

    await waitFor(() =>
      expect(screen.getByText('settings.providers.wizard.nameLabel')).not.toBeNull(),
    );
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    fireEvent.click(await screen.findByText('DeepSeek V4'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(config.runtimes['claude-code']?.models).toEqual([
      expect.objectContaining({
        id: 'deepseek-v4',
        discoveredMetadata: expect.objectContaining({ contextWindow: 262_144 }),
      }),
    ]);
  });

  it('双 runtime 各自端点发现同一模型不同窗口时按 runtime 分别入库(Codex P1 回归)', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(
      async ({ agent }: { agent: 'claude-code' | 'codex' | 'pi' }) => ({
        ok: true,
        models: [
          {
            id: 'shared-model',
            name: 'Shared Model',
            contextWindow: agent === 'claude-code' ? 1_000_000 : 272_000,
          },
        ],
      }),
    );
    renderWizard('dual-endpoints');

    await waitFor(() =>
      expect(screen.getByText('settings.providers.wizard.nameLabel')).not.toBeNull(),
    );
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    fireEvent.click(await screen.findByText('Shared Model'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(config.runtimes['claude-code']?.models).toEqual([
      expect.objectContaining({
        id: 'shared-model',
        discoveredMetadata: expect.objectContaining({ contextWindow: 1_000_000 }),
      }),
    ]);
    expect(config.runtimes.codex?.models).toEqual([
      expect.objectContaining({
        id: 'shared-model',
        discoveredMetadata: expect.objectContaining({ contextWindow: 272_000 }),
      }),
    ]);
  });

  it('智谱绑定合并 V4 与 V1 目录，并给 glm-5.3 保存 Responses 路由', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) =>
        baseUrl === 'https://open.bigmodel.cn/api/v1'
          ? { ok: true, models: [{ id: 'glm-5.3', name: 'GLM-5.3' }] }
          : { ok: true, models: [{ id: 'glm-5.2', name: 'GLM-5.2', discoveredMetadata: {} }] },
    );
    renderWizard('zhipu-coding-plan-cn');

    await waitFor(() => expect(screen.getByDisplayValue('Zhipu GLM Coding Plan')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'glm-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    fireEvent.click(await screen.findByText('GLM-5.3'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledTimes(2);
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codex',
        baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        wireProtocol: 'openai-chat',
      }),
    );
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codex',
        baseUrl: 'https://open.bigmodel.cn/api/v1',
        modelsUrl: 'https://open.bigmodel.cn/api/v1/models',
        wireProtocol: 'openai-responses',
      }),
    );
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    expect({ ...config.runtimes.codex, models: config.runtimes.codex?.models.filter(m => m.defaultEnabled !== false) }).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      wireProtocol: 'openai-chat',
      models: [
        { id: 'glm-5.2', name: 'GLM-5.2', discoveredMetadata: {} },
        {
          id: 'glm-5.3',
          name: 'GLM-5.3',
          route: {
            baseUrl: 'https://open.bigmodel.cn/api/v1',
            wireProtocol: 'openai-responses',
          },
        },
      ],
    });
    expect(keys.codex).toBe('glm-key');
  });

  it('智谱主目录失败时附加目录不会改写预设模型的 V4 路由', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) =>
        baseUrl === 'https://open.bigmodel.cn/api/v1'
          ? {
              ok: true,
              models: [
                { id: 'glm-5.2', name: 'GLM-5.2', discoveredMetadata: {} },
                { id: 'glm-5.3', name: 'GLM-5.3' },
              ],
            }
          : { ok: false },
    );
    renderWizard('zhipu-coding-plan-cn');

    await waitFor(() => expect(screen.getByDisplayValue('Zhipu GLM Coding Plan')).not.toBeNull());
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'glm-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await screen.findByText('GLM-5.3');
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const runtime = vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex;
    expect(runtime).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      wireProtocol: 'openai-chat',
    });
    expect(runtime?.models.filter(m => m.defaultEnabled !== false)).toEqual([{ id: 'glm-5.2', name: 'GLM-5.2', discoveredMetadata: {} }]);
  });

  it('可编辑预设改为同源 endpoint 后继续合并 Responses 目录', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(
      async ({ baseUrl }: { baseUrl: string }) =>
        baseUrl === 'https://editable.example/api/v1'
          ? { ok: true, models: [{ id: 'responses-model', name: 'Responses Model' }] }
          : {
              ok: true,
              models: [{ id: 'chat-model', name: 'Chat Model', discoveredMetadata: {} }],
            },
    );
    renderWizard('editable-discovery');

    const endpoint = await screen.findByDisplayValue('https://editable.example/api/v4');
    fireEvent.change(endpoint, { target: { value: 'https://editable.example/custom/v4' } });
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'edited-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    fireEvent.click(await screen.findByText('Responses Model'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledTimes(2);
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://editable.example/custom/v4',
        apiKey: 'edited-key',
      }),
    );
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://editable.example/api/v1',
        wireProtocol: 'openai-responses',
        apiKey: 'edited-key',
      }),
    );
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex?.models).toEqual([
      { id: 'chat-model', name: 'Chat Model', discoveredMetadata: {} },
      {
        discoveredMetadata: { name: 'Responses Model' },
        id: 'responses-model',
        name: 'Responses Model',
        route: {
          baseUrl: 'https://editable.example/api/v1',
          wireProtocol: 'openai-responses',
        },
      },
    ]);
  });

  it('可编辑预设改为异源 endpoint 后不向旧目录发送 API Key', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true,
      models: [{ id: 'self-hosted-model', name: 'Self-hosted Model' }],
    });
    renderWizard('editable-discovery');

    const endpoint = await screen.findByDisplayValue('https://editable.example/api/v4');
    fireEvent.change(endpoint, { target: { value: 'https://self-hosted.example/v4' } });
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'self-hosted-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    fireEvent.click(await screen.findByText('Self-hosted Model'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://self-hosted.example/v4',
        apiKey: 'self-hosted-key',
      }),
    );
    expect(window.electronAPI.maker.fetchProviderModels).not.toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://editable.example/api/v1' }),
    );
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex).toMatchObject({
      baseUrl: 'https://self-hosted.example/v4',
      models: [
        { id: 'chat-model', name: 'Chat Model', discoveredMetadata: {} },
        { id: 'self-hosted-model', name: 'Self-hosted Model' },
      ],
    });
  });

  it('LiteLLM:清空可编辑端点后不回退预设地址，也不能继续', async () => {
    renderWizard('litellm');

    const endpoint = await screen.findByDisplayValue('http://127.0.0.1:4000/v1');
    fireEvent.change(endpoint, { target: { value: '   ' } });

    const next = screen
      .getByText('settings.providers.wizard.next')
      .closest('button') as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    expect(window.electronAPI.maker.fetchProviderModels).not.toHaveBeenCalled();
    expect(createCustomProvider).not.toHaveBeenCalled();
  });

  it('presetId 不存在 → 回落目录第一步', async () => {
    renderWizard('nonexistent');

    await waitFor(() =>
      expect(
        screen.getByPlaceholderText('settings.providers.wizard.searchPlaceholder'),
      ).not.toBeNull(),
    );
    expect(screen.queryByText('settings.providers.wizard.nameLabel')).toBeNull();
  });
});

it.each(['apiKey', 'oauth'] as const)('keeps retained single-instance %s connections out of the add list across disconnect and delete', async (method) => {
  const provider = {
    ...anthropicProvider, id: 'gemini', name: 'Single Connection', agents: [], models: {},
    auth: { method, oauth: { kind: 'native' } },
    audioModels: [{ id: 'media', name: 'Media' }],
  } as unknown as ProviderView;
  const props = { onOpenCustomForm: vi.fn(), onClose: vi.fn(), onDone: vi.fn() };
  const view = render(<AddProviderWizard {...props} providers={[provider]} />);
  expect(await screen.findByText('Single Connection')).toBeTruthy();
  for (const state of [
    { connected: true, removed: false },
    { connected: false, removed: false },
    { connected: false, removed: true },
    { connected: true, removed: false },
  ]) {
    view.rerender(<AddProviderWizard {...props} providers={[{ ...provider, ...state }]} />);
    expect(screen.queryByText('Single Connection') !== null).toBe(state.removed);
  }
});

it.each(['audioModels', 'embeddingModels'] as const)('opens key setup for a disconnected media-only builtin with %s', async (field) => {
  const mediaProvider = {
    ...anthropicProvider, id: 'gemini', name: 'Media Only', agents: [], models: {},
    auth: { method: 'apiKey' as const }, [field]: [{ id: 'media', name: 'Media' }],
  } as ProviderView;
  const store = vi.fn(async () => undefined);
  window.electronAPI.builtinApiKeyStore = store;
  const onDone = vi.fn();
  render(<AddProviderWizard providers={[mediaProvider]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={onDone} />);
  fireEvent.click(await screen.findByText('Media Only'));
  expect(await screen.findByText('settings.providers.wizard.builtinApiKey.subtitle')).toBeTruthy();
  const keyInput = screen.getByRole('dialog').querySelector('input[type="password"]');
  expect(keyInput).not.toBeNull();
  fireEvent.change(keyInput!, { target: { value: 'test-media-key' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
  await waitFor(() => expect(store).toHaveBeenCalledWith('gemini', 'test-media-key'));
  await waitFor(() => expect(onDone).toHaveBeenCalledWith('gemini'));
});


it.each(['success', 'failure'] as const)('guards builtin key saving until %s', async outcome => {
  const provider = { ...anthropicProvider, id: 'gemini', name: 'Gemini', auth: { method: 'apiKey' } } as ProviderView;
  let succeed!: () => void;
  let fail!: (error: Error) => void;
  const store = vi.fn(() => new Promise<void>((resolve, reject) => { succeed = resolve; fail = reject; }));
  window.electronAPI.builtinApiKeyStore = store;
  const onClose = vi.fn();
  const onDone = vi.fn();
  render(<AddProviderWizard providers={[provider]} entry={{ kind: 'builtin', providerId: 'gemini' }} onOpenCustomForm={vi.fn()} onClose={onClose} onDone={onDone} />);
  await screen.findByText('settings.providers.wizard.builtinApiKey.subtitle');
  const input = screen.getByRole('dialog').querySelector('input[type="password"]')!;
  fireEvent.change(input, { target: { value: 'fixture-key' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.cancel' }));
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog').contains(input)).toBe(true);
  expect(store).toHaveBeenCalledExactlyOnceWith('gemini', 'fixture-key');
  if (outcome === 'success') {
    await act(async () => { succeed(); });
    await waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith('gemini'));
    expect(onClose).not.toHaveBeenCalled();
  } else {
    await act(async () => { fail(new Error('Fixture save failure')); });
    expect(onDone).not.toHaveBeenCalled();
    expect((input as HTMLInputElement).value).toBe('fixture-key');
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.cancel' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  }
});

it('preserves each runtime preset media type when discovery is unavailable', async () => {
  const image = { id: 'shared-media', name: 'Media', mode: 'image_generation' as const,
    modalities: { input: ['text'], output: ['image'] }, officialDocs: 'https://example.test/image' };
  const video = { ...image, mode: 'video_generation' as const,
    modalities: { input: ['image'], output: ['video'] }, officialDocs: 'https://example.test/video' };
  window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [{
    id: 'media-preset', name: 'Media Preset', runtimes: {
      'claude-code': { baseUrl: 'https://example.test/anthropic', models: [image] },
      codex: { baseUrl: 'https://example.test/v1', wireProtocol: 'openai-chat' as const, models: [video] },
    },
  }] }));
  renderWizard('media-preset');
  await screen.findByDisplayValue('Media Preset');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  await screen.findByText('Media');
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const config = vi.mocked(createCustomProvider).mock.calls[0][0];
  expect(config.runtimes['claude-code']?.models[0]).toMatchObject(image);
  expect(config.runtimes.codex?.models[0]).toMatchObject(video);
});

describe('OpenHubs complete account inventory', () => {
  const ids = ['kimi-k3.1-pro', 'deepseek-v4-flash', 'glm-5.3'];
  it.each(['empty', 'partial', 'full', 'failed', 'filtered', 'other-origin'] as const)
  ('reconciles %s discovery using the account inventory rather than a model whitelist', async kind => {
    const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openhubs')!);
    if (kind === 'filtered') for (const runtime of Object.values(preset.runtimes)) runtime!.modelsUrl += '?type=chat';
    if (kind === 'other-origin') {
      for (const runtime of Object.values(preset.runtimes)) {
        runtime!.baseUrl = 'https://relay.example/v1';
        runtime!.modelsUrl = 'https://relay.example/v1/models';
      }
    }
    window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry }));
    const discovered = kind === 'full'
      ? Array.from({ length: 104 }, (_, i) => ({
        id: `account-model-${String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26)}`,
        name: `Account Model ${i}`,
      }))
      : kind === 'partial' ? [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }, { id: 'new-model', name: 'New Account Model' }] : [];
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => kind === 'failed'
      ? { ok: false, code: 'UPSTREAM_UNREACHABLE' as const }
      : { ok: true, models: discovered });
    renderWizard('openhubs');
    await screen.findByDisplayValue('OpenHubs');
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'fake-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledTimes(3));
    const expected = ['empty', 'partial', 'full'].includes(kind) ? discovered.map(model => model.id) : ids;
    await waitFor(() => {
      for (const model of preset.runtimes.pi!.models) {
        expect(!!screen.queryByText(model.name!)).toBe(expected.includes(model.id));
      }
      for (const model of discovered) expect(screen.queryByText(model.name)).toBeTruthy();
      expect(finish.hasAttribute('disabled')).toBe(kind === 'empty' || kind === 'full');
    });
    if (kind === 'partial' || kind === 'full') fireEvent.click(screen.getByText(discovered.at(-1)!.name));
    const request = vi.mocked(window.electronAPI.maker.fetchProviderModels).mock.calls[0][0];
    expect(request.allowEmpty === true).toBe(!['filtered', 'other-origin'].includes(kind));
    if (expected.length) {
      fireEvent.click(finish);
      await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
      const config = vi.mocked(createCustomProvider).mock.calls[0][0];
      expect(Object.keys(config.runtimes)).toEqual(['claude-code', 'codex', 'pi']);
      for (const runtime of Object.values(config.runtimes)) expect(runtime!.models.map(model => model.id)).toEqual(expected);
      expect(config.runtimes.pi!.models.map(model => model.id)).toEqual(expected);
      expect(config.runtimes.pi).toMatchObject({ catalogPresetId: 'openhubs', wireProtocol: 'openai-chat' });
      if (kind === 'partial' || kind === 'full') {
        const provider = buildUserProvider(config, { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
        for (const agent of ['claude-code', 'codex', 'pi'] as const) {
          expect(provider.models[agent]!.find(model => model.id === discovered.at(-1)!.id))
            .toMatchObject({ api: agent === 'claude-code' ? 'anthropic-messages' : agent === 'codex' ? 'openai-responses' : 'openai-completions', defaultEnabled: true });
        }
      }
    }
  });
  it('preserves a hand-entered OpenHubs model when the complete inventory is empty', async () => {
    const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openhubs')!);
    const model = { id: 'private-alias', name: 'My OpenHubs model', contextWindow: 4096 };
    const runtime = { ...preset.runtimes.pi!, models: [model] };
    window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: [] }));
    render(<AddProviderWizard providers={[]} detected={{
      agent: 'pi', apiKey: 'fake-key', keys: { pi: 'fake-key' }, preset,
      config: { id: 'draft', name: 'OpenHubs', runtimes: { pi: runtime } }, catalog: { ok: true, models: [] },
    }} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    expect(screen.getByText(model.name)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('DeepSeek V4 Flash')).toBeNull());
    fireEvent.click(finish);
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.pi!.models).toEqual([expect.objectContaining(model)]);
  });
});

it('imports the same discovered OpenRouter identity, capabilities and prices into all three engines', async () => {
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openrouter')!);
  for (const runtime of Object.values(preset.runtimes)) {
    runtime!.models = [{ id: 'stale/model', name: 'Stale preset' }];
  }
  window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [preset] }));
  const models = parseModelsListResponse({ data: [{
    id: 'deepseek/deepseek-v4-pro', name: 'Discovered DeepSeek', context_length: 1048576,
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    pricing: { prompt: '0.00000075864', completion: '0.00000151728' },
  }] }, 'https://openrouter.ai/api/v1/models')!;
  window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models }));
  renderWizard('openrouter');
  expect(await screen.findByText('settings.providers.wizard.useApiKey')).toBeTruthy();
  expect(screen.queryByPlaceholderText('sk-…')).toBeNull();
  fireEvent.click(screen.getByText('settings.providers.wizard.useApiKey'));
  fireEvent.click(screen.getByText('settings.providers.wizard.back'));
  expect(screen.queryByPlaceholderText('sk-…')).toBeNull();
  fireEvent.click(screen.getByText('settings.providers.wizard.useApiKey'));
  expect(screen.queryByText('settings.providers.button.authorize')).toBeNull();
  await screen.findByDisplayValue('OpenRouter');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  await screen.findByText('Discovered DeepSeek');
  expect(screen.queryByText('Stale preset')).toBeNull();
  expect(screen.queryByText('settings.providers.wizard.recommended')).toBeNull();
  fireEvent.click(screen.getByText('Discovered DeepSeek'));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
  const provider = buildUserProvider(saved, { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    expect(saved.runtimes[agent]?.models.map(m => m.id)).toEqual(['deepseek/deepseek-v4-pro']);
    const model = provider.models[agent]![0];
    expect(model).toMatchObject({ contextWindow: 1048576, nativeApi: 'openai-completions',
      cost: { input: 0.75864, output: 1.51728 } });
    expect(modelProtocolComparison(provider, { [agent]: model }).forAgent(agent)?.mode).toBe('matching');
    expect(model.defaultEnabled).toBe(true);
  }
});

it.each(['offline', 'discovered', 'explicit'] as const)('preserves GLM-5.4 output and engine defaults when %s', async mode => {
  const id = 'z-ai/glm-5.4';
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openrouter')!);
  for (const runtime of Object.values(preset.runtimes)) {
    runtime!.models = runtime!.models.filter(model => model.id === id);
  }
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue(mode === 'offline'
    ? { ok: false }
    : { ok: true, models: [{ id, name: 'GLM-5.4' }] });
  renderWizard('openrouter');
  fireEvent.click(await screen.findByText('settings.providers.wizard.useApiKey'));
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'fixture-openrouter-key' } });
  await act(async () => { fireEvent.click(screen.getByText('settings.providers.wizard.next')); });
  if (mode === 'explicit') {
    fireEvent.click(screen.getByText('GLM-5.4'));
    fireEvent.click(screen.getByText('GLM-5.4'));
  }
  await act(async () => { fireEvent.click(screen.getByText('settings.providers.wizard.finish')); });
  expect(createCustomProvider).toHaveBeenCalledOnce();
  const config = vi.mocked(createCustomProvider).mock.calls[0][0];
  const provider = buildUserProvider(config, { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  expect(provider.models.pi?.find(model => model.id === id)).toMatchObject({
    defaultEnabled: true, maxOutput: 131_072,
  });
  for (const agent of ['claude-code', 'codex'] as const) {
    const model = provider.models[agent]?.find(candidate => candidate.id === id);
    if (mode === 'offline') expect(model).toBeUndefined();
    else expect(model?.defaultEnabled).toBe(mode === 'explicit');
  }
});

describe.each([true, false])('native defaults with discovery available=%s', discoveryAvailable => {
  it.each([
    ['openai/gpt-6-astra', 'openai-responses'],
    ['anthropic/claude-fable-5', 'anthropic-messages'],
    ['deepseek/deepseek-v4-pro', 'openai-completions'],
    ['google/gemini-3.8-flash', 'google-generative-ai'],
  ] as const)('enables every engine OpenRouter serves when selecting %s', async (id, nativeApi) => {
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openrouter')!);
    for (const agent of agents) {
      const model = preset.runtimes[agent]!.models.find(m => m.id === id)!;
      expect(model).toBeDefined();
      preset.runtimes[agent]!.models = [{ ...model, name: 'Selected model', defaultEnabled: false }];
    }
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue(discoveryAvailable
      ? { ok: true, models: [{ id, name: 'Selected model' }] }
      : { ok: false });
    renderWizard('openrouter');
    fireEvent.click(await screen.findByText('settings.providers.wizard.useApiKey'));
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
    fireEvent.click(await screen.findByText('Selected model'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
    const provider = buildUserProvider(saved, { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
    agents.forEach(agent => {
      expect(saved.runtimes[agent]!.models.find(m => m.id === id)).not.toHaveProperty('defaultEnabled');
      const model = provider.models[agent]!.find(m => m.id === id)!;
      expect(model).toMatchObject({ nativeApi, defaultEnabled: true });
      expect(modelProtocolComparison(provider, { [agent]: model }).forAgent(agent)?.mode).toBe('matching');
    });
  });
});

it('imports an OpenCode Go Responses model into all three engines', async () => {
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'opencode-go')!);
  for (const runtime of Object.values(preset.runtimes)) {
    for (const model of runtime!.models) model.defaultEnabled = false;
  }
  window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [preset] }));
  window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true,
    models: [{ id: 'gpt-5.6-luna', name: 'Go Luna' }] }));
  renderWizard('opencode-go');
  await screen.findByDisplayValue('OpenCode Go');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  fireEvent.click(await screen.findByText('Go Luna'));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
  expect(saved.runtimes.pi?.models.filter(m => m.defaultEnabled !== false).map(m => m.id)).toEqual(['gpt-5.6-luna']);
  expect(saved.runtimes['claude-code']?.models.find(m => m.id === 'gpt-5.6-luna')).not.toHaveProperty('api');
  expect(saved.runtimes.codex?.models.find(m => m.id === 'gpt-5.6-luna')).not.toHaveProperty('api');
  const model = buildUserProvider(saved, { presets: [preset] }).models.pi?.find(m => m.id === 'gpt-5.6-luna');
  expect(model).toMatchObject({ piApi: 'openai-responses', supportsImageInput: true });
  const projected = buildUserProvider(saved, { presets: [preset] });
  for (const agent of projected.agents) {
    expect(projected.models[agent]?.find(m => m.id === 'gpt-5.6-luna')).toMatchObject({ api: 'openai-responses', defaultEnabled: agent !== 'claude-code' });
    expect(saved.runtimes[agent]?.models.find(m => m.id === 'gpt-5.6-luna')).not.toHaveProperty('route');
  }
});


it.each(['finish', 'back', 'close'] as const)('logs in without a key and handles %s with the owned account', async action => {
  const preset = { id: 'openrouter', name: 'OpenRouter', runtimes: {
    pi: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat' as const,
      models: [{ id: 'test/model', name: 'Test model', api: 'openai-completions' as const }] },
  } };
  const maker = window.electronAPI.maker;
  vi.mocked(maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  let created!: Parameters<typeof createCustomProvider>[0];
  vi.mocked(createCustomProvider).mockImplementation(async config => { created = config; return { ok: true }; });
  Object.assign(maker, {
    providerOAuthLogin: vi.fn(async () => ({ ok: true })),
    providerOAuthCancel: vi.fn(async () => ({ ok: true })),
    onProviderOAuthProgress: vi.fn(() => () => undefined),
    listProviders: vi.fn(async () => ({ providers: [{ ...buildUserProvider(created), connected: true }] })),
  });
  openFirstRunGuide({ manual: false, migration: false, legacyMigrated: false });
  parkFirstRunGuideForConnection([]);
  const view = renderWizard('openrouter');
  fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.authorize' }));
  await screen.findByText('Test model');
  expect(screen.getByText('settings.providers.wizard.recommended')).toBeTruthy();
  act(() => updateFirstRunGuideConnections([created.id]));
  expect(getFirstRunGuideState().parked).toBe(true);
  expect(created.auth).toMatchObject({ method: 'oauth', oauth: { tokenUrl: 'https://openrouter.ai/api/v1/auth/keys' } });
  if (action !== 'finish') {
    if (action === 'back') fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    else view.unmount();
    await waitFor(() => expect(deleteCustomProvider).toHaveBeenCalledWith(created.id));
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(getFirstRunGuideState().parked).toBe(true);
    closeFirstRunGuide();
    return;
  }
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
  await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledWith(expect.objectContaining({ id: created.id, auth: created.auth }), {}));
  await waitFor(() => expect(getFirstRunGuideState().parked).toBe(false));
  closeFirstRunGuide();
  const deletedBefore = vi.mocked(deleteCustomProvider).mock.calls.length;
  view.unmount();
  expect(vi.mocked(deleteCustomProvider).mock.calls.length).toBe(deletedBefore);
});

it('offers browser sign-in for Fireworks Nexus and saves Pi Auto without an API key', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'fireworks-nexus')!;
  const maker = window.electronAPI.maker;
  vi.mocked(maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  let draft!: CustomProviderConfig;
  vi.mocked(createCustomProvider).mockImplementation(async config => { draft = config; return { ok: true }; });
  Object.assign(maker, {
    providerOAuthLogin: vi.fn(async () => ({ ok: true })),
    listProviders: vi.fn(async () => ({ providers: [{ ...buildUserProvider(draft, BUNDLED_CATALOG), connected: true }] })),
  });
  renderWizard(preset.id);
  const authorize = await screen.findByRole('button', { name: 'settings.providers.button.authorize' });
  await act(async () => { fireEvent.click(authorize); });
  expect(maker.providerOAuthLogin).toHaveBeenCalledWith(draft.id, expect.objectContaining({ ownerId: expect.any(String) }));
  expect(draft.auth).toMatchObject({ method: 'oauth', oauth: { clientId: 'nexus-cli' } });
  await screen.findByText('Nexus Auto');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' })); });
  expect(updateCustomProvider).toHaveBeenCalledOnce();
  const saved = vi.mocked(updateCustomProvider).mock.calls[0][0];
  expect(saved.auth).toEqual(draft.auth);
  expect(Object.keys(saved.runtimes)).toEqual(['pi']);
  expect(saved.runtimes.pi).toMatchObject({ catalogPresetId: preset.id, models: [{ id: 'auto' }] });
  expect(buildUserProvider(saved, BUNDLED_CATALOG).models.pi).toMatchObject([
    { id: 'auto', defaultEnabled: true, contextWindow: 1_048_575, maxOutput: 131_072 },
  ]);
});

it.each([false, true])('keeps OpenRouter OAuth engine defaults distinct from discovery (reselected: %s)', async reselected => {
  const id = 'z-ai/glm-5.4';
  const agents = ['claude-code', 'codex', 'pi'] as const;
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openrouter')!);
  for (const agent of agents) {
    preset.runtimes[agent]!.models = preset.runtimes[agent]!.models.filter(model => model.id === id);
  }
  const maker = window.electronAPI.maker;
  vi.mocked(maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  let created!: Parameters<typeof createCustomProvider>[0];
  vi.mocked(createCustomProvider).mockImplementation(async config => { created = config; return { ok: true }; });
  Object.assign(maker, {
    providerOAuthLogin: vi.fn(async () => ({ ok: true })),
    listProviders: vi.fn(async () => {
      for (const agent of agents) {
        if (agent !== 'pi') created.runtimes[agent]!.models = [{ id, name: 'GLM-5.4' }];
      }
      const provider = buildUserProvider(created, { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
      return { providers: [{ ...provider, connected: true }] };
    }),
  });

  renderWizard('openrouter');
  const authorize = await screen.findByRole('button', { name: 'settings.providers.button.authorize' });
  await act(async () => { fireEvent.click(authorize); });
  const row = await screen.findByText('GLM-5.4');
  if (reselected) {
    fireEvent.click(row);
    fireEvent.click(row);
  }
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
  });

  expect(updateCustomProvider).toHaveBeenCalledOnce();
  const saved = vi.mocked(updateCustomProvider).mock.calls[0][0];
  const provider = buildUserProvider(saved, { presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  expect(provider.models.pi?.find(model => model.id === id)).toMatchObject({
    defaultEnabled: true, maxOutput: 131_072,
  });
  for (const agent of ['claude-code', 'codex'] as const) {
    expect(provider.models[agent]?.find(model => model.id === id)?.defaultEnabled).toBe(reselected);
  }
});

it('does not discard the OAuth connection if the wizard closes while finish is saving', async () => {
  const preset = { id: 'openrouter', name: 'OpenRouter', runtimes: {
    pi: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat' as const,
      models: [{ id: 'test/model', name: 'Test model', defaultEnabled: true, api: 'openai-completions' as const }] },
  } };
  const maker = window.electronAPI.maker;
  vi.mocked(maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  let created!: Parameters<typeof createCustomProvider>[0];
  vi.mocked(createCustomProvider).mockImplementation(async config => { created = config; return { ok: true }; });
  let finishSaving!: (value: { ok: true }) => void;
  vi.mocked(updateCustomProvider).mockImplementation(() => new Promise(resolve => { finishSaving = resolve; }));
  Object.assign(maker, {
    providerOAuthLogin: vi.fn(async () => ({ ok: true })),
    providerOAuthCancel: vi.fn(async () => ({ ok: true })),
    onProviderOAuthProgress: vi.fn(() => () => undefined),
    listProviders: vi.fn(async () => ({ providers: [{ ...buildUserProvider(created), connected: true }] })),
  });
  const onClose = vi.fn();
  const onDone = vi.fn();
  const view = render(
    React.createElement(AddProviderWizard, {
      providers: [anthropicProvider],
      entry: { kind: 'preset' as const, presetId: 'openrouter' },
      onOpenCustomForm: vi.fn(),
      onClose,
      onDone,
    }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.button.authorize' }));
  await screen.findByText('Test model');
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
  await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.cancel' }));
  expect(onClose).not.toHaveBeenCalled();
  expect(deleteCustomProvider).not.toHaveBeenCalled();
  view.unmount();
  expect(deleteCustomProvider).not.toHaveBeenCalled();
  finishSaving({ ok: true });
  await waitFor(() => expect(onDone).toHaveBeenCalledWith(created.id));
  expect(deleteCustomProvider).not.toHaveBeenCalled();
});

it('preserves OAuth-discovered prices for every engine when finishing model selection', async () => {
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openrouter')!);
  const id = 'new-vendor/oauth-discovered-model';
  const maker = window.electronAPI.maker;
  vi.mocked(maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  let created!: Parameters<typeof createCustomProvider>[0];
  vi.mocked(createCustomProvider).mockImplementation(async config => { created = config; return { ok: true }; });
  const prices = {
    'claude-code': { input: 0.12, output: 0.34, cacheRead: 0 },
    codex: { input: 0.23, output: 0.45, cacheWrite: 0.56 },
    pi: { input: 0.34, output: 0.56 },
  };
  Object.assign(maker, {
    providerOAuthLogin: vi.fn(async () => ({ ok: true })),
    providerOAuthCancel: vi.fn(async () => ({ ok: true })),
    onProviderOAuthProgress: vi.fn(() => () => undefined),
    listProviders: vi.fn(async () => {
      for (const agent of ['claude-code', 'codex', 'pi'] as const) {
        created.runtimes[agent]!.models = [{ id, name: 'OAuth discovered model',
          discoveredMetadata: { contextWindow: 123456 }, discoveredCost: prices[agent] }];
      }
      const provider = buildUserProvider(created, { presets: [preset] });
      for (const agent of provider.agents) expect(provider.models[agent]![0].discoveredCost).toBeUndefined();
      return { providers: [{ ...provider, connected: true }] };
    }),
  });
  renderWizard('openrouter');
  fireEvent.click(await screen.findByRole(
    'button',
    { name: 'settings.providers.button.authorize' },
    { timeout: 5000 },
  ));
  fireEvent.click(await screen.findByText('OAuth discovered model'));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
  await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledOnce());
  const saved = vi.mocked(updateCustomProvider).mock.calls[0][0];
  const projected = buildUserProvider(saved, { presets: [preset] });
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    expect(saved.runtimes[agent]!.models[0].discoveredCost).toEqual(prices[agent]);
    expect(projected.models[agent]![0].cost).toEqual(prices[agent]);
    expect(projected.models[agent]![0].defaultEnabled).toBe(true);
  }
});


it('imports the full Hermes inventory immediately, enables selected Pi models and retains both optional harnesses', async () => {
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'nous')!);
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(async spec => spec.agent === 'claude-code'
    ? { ok: false }
    : { ok: true, models: [{ id: 'google/gemini-test', name: 'Hermes Gemini' }, { id: 'other', name: 'Other Hermes Model' }] });
  renderWizard('nous');
  fireEvent.click(await screen.findByText('settings.providers.wizard.useApiKey'));
  await screen.findByDisplayValue('Nous Research (Hermes)');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'test-key' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  fireEvent.click(await screen.findByText('Hermes Gemini'));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
  const provider = buildUserProvider(saved, { presets: [preset] });
  expect(provider.agents).toEqual(['claude-code', 'codex', 'pi']);
  for (const agent of provider.agents) {
    expect(provider.models[agent]?.map(m => m.id)).toEqual(['google/gemini-test', 'other']);
    expect(provider.models[agent]?.find(m => m.id === 'google/gemini-test')?.defaultEnabled).toBe(agent === 'pi');
    expect(provider.models[agent]?.find(m => m.id === 'other')?.defaultEnabled).toBe(false);
  }
});


it('keeps legacy curated recommendations selected and newly discovered models unchecked', async () => {
  const preset = { id: 'selection-fixture', name: 'Selection Fixture', runtimes: {
    pi: { baseUrl: 'https://selection.example/v1', wireProtocol: 'openai-chat' as const, models: [
      { id: 'recommended', name: 'Recommended' },
      { id: 'disabled', name: 'Disabled', defaultEnabled: false },
    ] },
  } };
  window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [preset] }));
  window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models: [
    { id: 'recommended', name: 'Recommended' }, { id: 'unspecified', name: 'Unspecified' },
  ] }));
  renderWizard(preset.id);
  await screen.findByDisplayValue('Selection Fixture');
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'fixture-key' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  await screen.findByText('Unspecified');
  expect(screen.getAllByText('settings.providers.wizard.recommended')).toHaveLength(1);
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const models = vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.pi!.models;
  expect(models.filter(model => model.defaultEnabled !== false).map(model => model.id)).toEqual(['recommended']);
});

it('sets up Sub2API from one site address and retains discovered capabilities in all engines', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'sub2api')!;
  window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [preset] }));
  const models = parseModelsListResponse({ models: [{ slug: 'private-sol', display_name: 'Private Sol',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], default_reasoning_level: 'high',
    context_window: 272000, max_context_window: 1050000,
    input_modalities: ['text', 'image'], service_tiers: [{ id: 'priority' }],
  }] })!;
  window.electronAPI.maker.fetchProviderModels = vi.fn(async () => ({ ok: true, models }));
  vi.mocked(createCustomProvider).mockResolvedValue({ ok: true });
  renderWizard('sub2api');
  await screen.findByDisplayValue('Sub2API');
  fireEvent.change(screen.getAllByDisplayValue('https://{endpoint}/v1')[0], { target: { value: 'https://relay.example/team' } });
  fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-test' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  fireEvent.click(await screen.findByText('Private Sol'));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const config = vi.mocked(createCustomProvider).mock.calls[0][0];
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    const rt = config.runtimes[agent]!;
    expect(rt.baseUrl).toBe('https://relay.example/team/v1');
    expect(rt.modelsUrl).toBeUndefined();
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({ agent, catalogPresetId: 'sub2api', baseUrl: rt.baseUrl }));
    expect(rt.catalogPresetId).toBe('sub2api');
    expect(rt.models[0].discoveredMetadata).toMatchObject({ efforts: ['low', 'high'],
      contextWindow: 272000, contextWindowMax: 1050000, supportsFastMode: true, supportsImageInput: true });
  }
});

describe('identified provider handoff', () => {
  const model = { id: 'private-alias', name: 'My model', contextWindow: 4096, route: { baseUrl: 'https://relay.example/team/v1', wireProtocol: 'openai-chat' as const } };
  const detected = {
    agent: 'pi' as const, apiKey: 'fake-key', keys: { pi: 'fake-key' },
    preset: { id: 'lmstudio', name: 'LM Studio', runtimes: { pi: {
      baseUrl: 'https://relay.example/team/v1', baseUrlEditable: true, wireProtocol: 'openai-chat' as const,
      headers: { 'X-Project': 'test' }, models: [],
    } } },
    config: { id: 'draft', name: 'My remote server', runtimes: { pi: { baseUrl: 'https://relay.example/team/v1', models: [model] } } },
    catalog: { ok: true, models: [{ id: 'private-alias', name: 'Upstream name' }, { id: 'unselected', name: 'Another' }] },
  };
  it.each([false, true])('saves an independent connection and retains overrides on its edited endpoint: %s', async edited => {
    const managed = { ...anthropicProvider, id: 'cindy-local-lmstudio', name: 'LM Studio', source: 'user' } as ProviderView;
    render(<AddProviderWizard providers={[managed]} detected={detected} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    const baseUrl = edited ? 'https://new-relay.example/team/v1' : detected.config.runtimes.pi.baseUrl;
    if (edited) vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue(detected.catalog);
    if (edited) fireEvent.change(await screen.findByDisplayValue(detected.config.runtimes.pi.baseUrl), { target: { value: baseUrl } });
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    if (!edited) expect(window.electronAPI.maker.fetchProviderModels).not.toHaveBeenCalled();
    fireEvent.click(finish);
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    expect(config.id).not.toBe('cindy-local-lmstudio');
    expect(config.runtimes.pi).toMatchObject({ baseUrl, wireProtocol: 'openai-chat', headers: { 'X-Project': 'test' } });
    expect(config.runtimes.pi!.models.find(m => m.id === 'private-alias')).toMatchObject({ ...model, route: { ...model.route, baseUrl } });
    expect(config.runtimes.pi!.models.find(m => m.id === 'unselected')?.defaultEnabled).toBe(false);
    expect(keys).toEqual({ pi: 'fake-key' });
  });
  it.each([true, false])('current checkbox overrides an old disabled draft: checked=%s', async checked => {
    const handoff = { ...detected, config: { ...detected.config, runtimes: { pi: {
      ...detected.config.runtimes.pi, models: [{ ...model, defaultEnabled: false }, { id: 'keep', name: 'Keep' }],
    } } } };
    render(<AddProviderWizard providers={[]} detected={handoff} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    if (!checked) fireEvent.click(screen.getByText('Upstream name'));
    fireEvent.click(finish);
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.pi!.models.find(m => m.id === model.id)!;
    expect(saved.defaultEnabled).toBe(checked ? undefined : false);
    expect(saved).toMatchObject({ contextWindow: model.contextWindow, route: model.route });
  });
  it.each([true, false])('returns the current selection without reviving disabled flags: %s', async checked => {
    const handoff = { ...detected, config: { ...detected.config, runtimes: { pi: {
      ...detected.config.runtimes.pi, models: [{ ...model, defaultEnabled: false }, { id: 'keep', name: 'Keep' }],
    } } } };
    const onReturnCustom = vi.fn();
    render(<AddProviderWizard providers={[]} detected={handoff} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    if (!checked) fireEvent.click(screen.getByText('Upstream name'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    const models = onReturnCustom.mock.calls[0][0].config.runtimes.pi.models;
    const returned = models.find((m: { id: string }) => m.id === model.id);
    if (checked) {
      expect(returned.defaultEnabled).toBeUndefined();
      expect(returned).toMatchObject({ contextWindow: model.contextWindow, route: model.route });
    } else expect(returned).toBeUndefined();
    expect(models.some((m: { id: string }) => m.id === 'keep')).toBe(true);
    expect(createCustomProvider).not.toHaveBeenCalled();
  });
  it('saves the explicit native image option carried by a Codex handoff', async () => {
    const runtime = { ...detected.preset.runtimes.pi, wireProtocol: 'openai-responses' as const, supportsImageGeneration: true };
    const handoff = { ...detected, agent: 'codex' as const, keys: { codex: 'fake-key' },
      preset: { ...detected.preset, runtimes: { codex: runtime } },
      config: { ...detected.config, runtimes: { codex: { ...runtime, models: [{ id: 'private-alias', name: 'Model' }] } } },
    };
    render(<AddProviderWizard providers={[]} detected={handoff} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    fireEvent.click(finish);
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex).toMatchObject({ supportsImageGeneration: true, wireProtocol: 'openai-responses' });
  });
  it('retains a hand-entered model when OpenRouter returns a complete public catalog', async () => {
    const baseUrl = 'https://openrouter.ai/api/v1';
    const handoff = { ...detected,
      preset: { ...detected.preset, id: 'openrouter', name: 'OpenRouter', runtimes: { pi: { ...detected.preset.runtimes.pi, baseUrl } } },
      config: { ...detected.config, runtimes: { pi: { baseUrl, models: [{ ...model, route: { ...model.route, baseUrl } }] } } },
      catalog: { ok: true, models: [{ id: 'public-only', name: 'Public' }] },
    };
    render(<AddProviderWizard providers={[]} detected={handoff} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    expect(screen.getByText('My model')).toBeTruthy();
    fireEvent.click(finish);
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.pi!.models.find(m => m.id === model.id)).toMatchObject({ id: model.id, contextWindow: 4096 });
  });
  it('preserves hand-entered models for every inherited engine and never fetches an independent draft', async () => {
    const runtime = detected.preset.runtimes.pi;
    const own = { baseUrl: 'https://independent.example/anthropic', models: [{ id: 'own-only', name: 'Own' }] };
    const handoff = { ...detected,
      preset: { ...detected.preset, runtimes: { pi: runtime, codex: { ...runtime } } },
      keys: { pi: 'fake-key', codex: 'fake-key', 'claude-code': 'own-key' },
      config: { ...detected.config, runtimes: { pi: detected.config.runtimes.pi, codex: { ...detected.config.runtimes.pi }, 'claude-code': own } },
    };
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: [{ id: 'directory-only', name: 'Directory' }] });
    render(<AddProviderWizard providers={[]} detected={handoff} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
    await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
    fireEvent.click(finish);
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    expect(config.runtimes.codex!.models.some(m => m.id === 'private-alias')).toBe(true);
    expect(config.runtimes['claude-code']).toEqual(own);
    expect(keys['claude-code']).toBe('own-key');
    expect(vi.mocked(window.electronAPI.maker.fetchProviderModels).mock.calls.every(([request]) => request.baseUrl !== own.baseUrl)).toBe(true);
  });
  it('returns selected models only to their own engine with its discovery metadata', async () => {
    const onReturnCustom = vi.fn();
    const runtime = detected.preset.runtimes.pi;
    const handoff = { ...detected, preset: { ...detected.preset, runtimes: { pi: runtime, codex: { ...runtime } } },
      config: { ...detected.config, runtimes: { pi: detected.config.runtimes.pi, codex: { ...detected.config.runtimes.pi } } },
    };
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: [
      { id: 'codex-exclusive', name: 'Only Codex', discoveredMetadata: { contextWindow: 50000 } },
    ] });
    render(<AddProviderWizard providers={[]} detected={handoff} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    fireEvent.click(await screen.findByText('Only Codex'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    const runtimes = onReturnCustom.mock.calls[0][0].config.runtimes;
    expect(runtimes.pi.models.some((m: { id: string }) => m.id === 'codex-exclusive')).toBe(false);
    expect(runtimes.codex.models.find((m: { id: string }) => m.id === 'codex-exclusive')).toMatchObject({ discoveredMetadata: { contextWindow: 50000 } });
  });
  it('retains a non-active engine URL edited inside the identified wizard when returning', async () => {
    const onReturnCustom = vi.fn();
    const codexUrl = 'https://relay.example/codex/v1';
    const handoff = { ...detected, preset: { ...detected.preset, runtimes: { ...detected.preset.runtimes,
      codex: { ...detected.preset.runtimes.pi, baseUrl: codexUrl },
    } }, config: { ...detected.config, runtimes: { ...detected.config.runtimes, codex: { ...detected.config.runtimes.pi } } } };
    render(<AddProviderWizard providers={[]} detected={handoff} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    fireEvent.change(await screen.findByDisplayValue(codexUrl), { target: { value: 'https://edited.example/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    expect(onReturnCustom.mock.calls[0][0].config.runtimes.codex.baseUrl).toBe('https://edited.example/v1');
    expect(onReturnCustom.mock.calls[0][0].config.runtimes.pi.baseUrl).toBe(detected.config.runtimes.pi.baseUrl);
  });
  it('returns shared URL/key edits without replacing an independent engine draft', async () => {
    const onReturnCustom = vi.fn();
    const shared = detected.config.runtimes.pi;
    const handoff = { ...detected, preset: { ...detected.preset, runtimes: { ...detected.preset.runtimes, codex: { ...detected.preset.runtimes.pi, baseUrl: 'https://relay.example/codex/v1' } } }, keys: { pi: 'fake-key', codex: 'fake-key', 'claude-code': 'independent-key' },
      config: { ...detected.config, runtimes: { pi: shared, codex: { ...shared },
        'claude-code': { baseUrl: 'https://independent.example/anthropic', models: [{ id: 'own-model', name: 'Own' }] },
      } },
    };
    render(<AddProviderWizard providers={[]} detected={handoff} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'edited-fake-key' } });
    fireEvent.change(screen.getByDisplayValue(shared.baseUrl), { target: { value: 'https://new-relay.example/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    const returned = onReturnCustom.mock.calls[0][0];
    expect(returned.keys).toEqual({ pi: 'edited-fake-key', codex: 'edited-fake-key', 'claude-code': 'independent-key' });
    expect(returned.config.runtimes.codex.baseUrl).toBe('https://new-relay.example/v1');
    expect(returned.config.runtimes['claude-code']).toEqual(handoff.config.runtimes['claude-code']);
    expect(returned.catalog).toBeUndefined();
  });
  it.each([true, false])('keeps an excluded runtime unchanged even when its key and address overlap: %s', async sameAddress => {
    const own = { ...detected.config.runtimes.pi,
      baseUrl: sameAddress ? detected.config.runtimes.pi.baseUrl : 'https://independent.example/v1',
      requestPath: '/independent/messages',
    };
    const handoff = { ...detected, keys: { pi: 'fake-key', 'claude-code': 'fake-key' },
      config: { ...detected.config, runtimes: { ...detected.config.runtimes, 'claude-code': own } } };
    const onReturnCustom = vi.fn();
    render(<AddProviderWizard providers={[]} detected={handoff} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'new-shared-key' } });
    fireEvent.change(screen.getByDisplayValue(detected.config.runtimes.pi.baseUrl), { target: { value: 'https://new.example/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    expect(onReturnCustom.mock.calls[0][0].keys['claude-code']).toBe('fake-key');
    expect(onReturnCustom.mock.calls[0][0].config.runtimes['claude-code']).toEqual(own);
  });
  it('returns the draft instead of navigating to the provider gallery, keeping edited credentials', async () => {
    const onReturnCustom = vi.fn();
    render(<AddProviderWizard providers={[]} detected={detected} onReturnCustom={onReturnCustom} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'edited-fake-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    expect(onReturnCustom).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'edited-fake-key', config: expect.objectContaining({ name: 'My remote server' }) }));
    expect(createCustomProvider).not.toHaveBeenCalled();
  });
});
describe('speech models in the existing provider wizard', () => {
  it('puts Aliyun speech choices before the discovered general catalog and keeps the recommendation selected', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models:
      Array.from({ length: 100 }, (_, index) => ({ id: `chat-${index}`, name: `Chat ${index}`, mode: 'chat' })),
    });
    await enter('aliyun-bailian-api-cn');
    const speech = await screen.findByRole('checkbox', { name: /qwen3-tts-flash/ });
    const firstChat = screen.getByText('Chat 0');
    expect(speech.compareDocumentPosition(firstChat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((speech as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole('checkbox', { name: /cosyvoice/ })).toBeNull();
  });
  it('reuses server API presets instead of duplicating the same speech service entry', async () => {
    window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [{
      id: 'aliyun-model-studio-global', name: 'Server Model Studio', runtimes: {
        codex: { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', models: [] },
      },
    }] }));
    render(<AddProviderWizard providers={[]} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    const serverPreset = await screen.findByRole('button', { name: /Server Model Studio/ });
    expect(screen.queryByText('阿里云百炼 API')).toBeNull();
    expect(screen.getByText('阿里云百炼 API（中国大陆）')).toBeTruthy();
    fireEvent.click(serverPreset);
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fake-test-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    expect(((await screen.findByRole('checkbox', { name: /qwen3-tts-flash/ })) as HTMLInputElement).checked).toBe(true);
  });
  async function enter(presetId: string, speechOnly = false) {
    render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId, speechOnly }} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fake-test-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
  }
  it('groups and saves OpenAI file transcription separately from dedicated realtime and search', async () => {
    const ids = ['gpt-transcribe', 'gpt-live-transcribe', 'gpt-realtime-translate', 'gpt-5-search-api'];
    const data = [...ids.map(id => ({ id })), { id: 'declared-model', mode: 'audio_speech', nativeApi: 'openai-audio-speech' }];
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true, models: parseModelsListResponse({ data }, 'https://API.OpenAI.com:443/v1/models')!,
    });
    await enter('openai-api');
    const group = await screen.findByText('newChat.modelSelector.category.stt');
    const choices = within(group.nextElementSibling as HTMLElement);
    fireEvent.click(choices.getByRole('checkbox', { name: 'gpt-transcribe' }));
    expect(choices.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByText('settings.providers.models.advanced.searchModelUnavailable')).toBeTruthy();
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
    const config: CustomProviderConfig = JSON.parse(JSON.stringify(saved));
    const pi = config.runtimes.pi!;
    const relay = 'https://relay.example/v1';
    pi.models = modelsAfterProviderEndpointEdit(pi.models, pi.baseUrl, relay);
    pi.baseUrl = relay;
    pi.models = mergeDiscoveredRuntimeModels(pi.models, parseModelsListResponse({
      data: data.map(({ id }) => ({ id })),
    }, relay + '/models')!);
    const view = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    for (const agent of ['codex', 'pi'] as const) {
      const entry = config.runtimes[agent]!.models.find(m => m.id === 'gpt-transcribe')!;
      expect(entry.discoveredMetadata?.mode).toBeUndefined();
      expect(entry.discoveredMetadata?.nativeApi).toBeUndefined();
      expect(entry.defaultEnabled).not.toBe(false);
      const rows = view.models[agent]!;
      expect(rows.find(m => m.id === 'declared-model')).toMatchObject({ mode: 'audio_speech', nativeApi: 'openai-audio-speech' });
      for (const id of ids) {
        const row = rows.find(m => m.id === id)!;
        expect(isAgentSelectableModel(row, { userProvider: true })).toBe(agent === 'pi');
        if (agent === 'pi') expect(row.nativeApi).not.toBe('openai-audio-transcriptions');
      }
    }
  });
  it('defaults to one recommended speech model, allows speech-only and does not save unchecked references', async () => {
    await enter('openai-api', true);
    const recommended = await screen.findByRole('checkbox', { name: /gpt-4o-mini-tts/i });
    expect((recommended as HTMLInputElement).checked).toBe(true);
    const tts1 = screen.getByRole('checkbox', { name: /tts-1(?!-hd)/i }) as HTMLInputElement;
    expect(tts1.checked).toBe(false);
    expect(
      within(recommended.closest('label')!).getByText('settings.providers.speechSetup.openAiSpeechRetirementNotice'),
    ).toBeTruthy();
    expect(
      within(tts1.closest('label')!).getByText('settings.providers.speechSetup.openAiSpeechRetirementNotice'),
    ).toBeTruthy();
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalled());
    const config = vi.mocked(createCustomProvider).mock.calls[0][0];
    const enabled = Object.values(config.runtimes).flatMap(rt => rt?.models.filter(model => model.defaultEnabled !== false) ?? []);
    expect(enabled.map(model => model.id)).toEqual(['gpt-4o-mini-tts']);
    expect(config.runtimes.codex?.models.some(model => model.id === 'tts-1')).toBe(false);
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });
  it('shows the retirement notice for dated gpt-4o-mini-tts snapshots and omits it for non-OpenAI speech presets', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true,
      models: [
        { id: 'gpt-4o-mini-tts', name: 'GPT-4o Mini TTS' },
        { id: 'gpt-4o-mini-tts-2025-12-15', name: 'GPT-4o Mini TTS (2025-12-15)' },
        { id: 'tts-1', name: 'TTS-1' },
      ],
    });
    await enter('openai-api', true);
    const speechRegion = screen.getByRole('region', { name: 'settings.providers.speechSetup.title' });
    fireEvent.click(within(speechRegion).getByText('settings.providers.speechSetup.more'));
    const dated = within(speechRegion).getByRole('checkbox', { name: /gpt-4o-mini-tts-2025-12-15/i });
    expect(
      within(dated.closest('label')!).getByText('settings.providers.speechSetup.openAiSpeechRetirementNotice'),
    ).toBeTruthy();
    for (const keptId of ['tts-1', 'tts-1-hd']) {
      const keptRow = within(speechRegion).getByTitle(keptId).closest('label')!;
      expect(
        within(keptRow).getByText('settings.providers.speechSetup.openAiSpeechRetirementNotice'),
      ).toBeTruthy();
    }

    cleanup();
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: false });
    await enter('elevenlabs-api');
    expect(screen.queryByText('settings.providers.speechSetup.openAiSpeechRetirementNotice')).toBeNull();
  });
  it('does not attach OpenAI notices to the same IDs discovered from another service', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true,
      models: [
        { id: 'gpt-4o-mini-tts', name: 'Shared voice', discoveredMetadata: { mode: 'audio_speech' } },
        { id: 'tts-1', name: 'Another voice', discoveredMetadata: { mode: 'audio_speech' } },
      ],
    });
    await enter('elevenlabs-api');
    const region = screen.getByRole('region', { name: 'settings.providers.speechSetup.title' });
    fireEvent.click(within(region).getByText('settings.providers.speechSetup.more'));
    expect(within(region).getByTitle('gpt-4o-mini-tts')).toBeTruthy();
    expect(within(region).getByTitle('tts-1')).toBeTruthy();
    expect(within(region).queryByText('settings.providers.speechSetup.openAiSpeechRetirementNotice')).toBeNull();
  });

  it('supports ElevenLabs discovery and explicit false revokes a recommended offline TTS model', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: parseModelsListResponse([
      { model_id: 'eleven_flash_v2_5', can_do_text_to_speech: false },
      { model_id: 'new-voice-model', name: 'New speech model', can_do_text_to_speech: true },
    ])! });
    await enter('elevenlabs-api');
    expect(within(screen.getByRole('region', { name: 'settings.providers.speechSetup.title' })).queryByRole('checkbox', { name: /eleven_flash_v2_5/ })).toBeNull();
    fireEvent.click(screen.getByText('settings.providers.speechSetup.more'));
    const discovered = screen.getByRole('checkbox', { name: /New speech model/ });
    fireEvent.click(discovered);
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalled());
    const models = vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex!.models;
    expect(models.find(model => model.id === 'new-voice-model')?.discoveredMetadata?.mode).toBe('audio_speech');
    expect(models.find(model => model.id === 'eleven_flash_v2_5')?.defaultEnabled).toBe(false);
  });
  it('retains a user deselection and manual speech ID in the saved connection', async () => {
    await enter('elevenlabs-api');
    fireEvent.click(screen.getByRole('checkbox', { name: /eleven_flash_v2_5/i }));
    fireEvent.click(screen.getByText('settings.providers.speechSetup.manual'));
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.providers.speechSetup.modelId' }), { target: { value: 'my-private-speech-model' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalled());
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex?.models).toEqual([
      expect.objectContaining({ id: 'my-private-speech-model', mode: 'audio_speech' }),
    ]);
  });
  it('can show a previously unchecked discovered speech model through model management', async () => {
    const syncVisibility = vi.fn<(owner: string, generation: number, overrides: Record<string, boolean>) => Promise<void>>(async () => undefined);
    Object.assign(window.electronAPI.maker, {
      claimLegacyModelVisibilityOwner: () => ({ dataOwnerId: 'speech-review', ownerGeneration: 1,
        canWriteOwnerScoped: true, claimed: true, claimedByOtherOwner: false,
        canInitialize: true, profileOrigin: 'new' }),
      syncModelVisibility: syncVisibility,
    });
    await setModelVisibilityOwner('speech-review', 1, 'cloud');
    try {
      vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: [
        { id: 'my-later-tts', name: 'Later speech', discoveredMetadata: { mode: 'audio_speech' } },
      ] });
      await enter('elevenlabs-api');
      fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
      await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
      const config = vi.mocked(createCustomProvider).mock.calls[0][0];
      expect(config.runtimes.codex?.models.find(model => model.id === 'my-later-tts')?.defaultEnabled).toBe(false);
      const provider = buildUserProvider(config);
      const other = buildUserProvider({ ...config, id: 'another-connection' });
      const deps = {
        catalog: { ...BUNDLED_CATALOG, providers: [provider, other] },
        gatewayAllowed: false, disabled: () => false, readKey: () => 'fake-key',
        gatewayConnection: () => ({ baseUrl: '', apiKey: '' }),
        visibilityOverride: (agent: string, providerId: string, modelId: string) =>
          (syncVisibility.mock.lastCall?.[2] as Record<string, boolean> | undefined)?.[`${agent}:${providerId}:${modelId}`],
      };
      cleanup();
      const view = { ...provider, connected: true,
        availableMediaModelIds: speechModels(deps).filter(model => model.providerId === provider.id).map(model => model.id) };
      render(<UnifiedModelList provider={view} focusModelId="my-later-tts" />);
      const toggle = await screen.findByRole('switch', { name: 'Later speech' });
      expect((toggle as HTMLButtonElement).disabled).toBe(false);
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(toggle);
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Later speech' }).getAttribute('aria-checked')).toBe('true'));
      expect(speechModels(deps).filter(model => model.id === 'my-later-tts' && model.pickerVisible !== false).map(model => model.providerId)).toEqual([provider.id]);
      cleanup();
      render(<UnifiedModelList provider={view} focusModelId="my-later-tts" />);
      expect((await screen.findByRole('switch', { name: 'Later speech' })).getAttribute('aria-checked')).toBe('true');
      expect(config.runtimes.codex?.models.find(model => model.id === 'my-later-tts')?.defaultEnabled).toBe(false);
    } finally {
      cleanup();
      resetVisibility();
    }
  });
});

it.each(['gpt-realtime-2.1-mini', 'gpt-realtime-2.1'])(
  'offers and saves only the realtime ID returned by OpenAI (%s)',
  async (id) => {
    const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'openai-api')!);
    preset.runtimes.codex!.models.push({ id: 'gpt-realtime-mini', name: 'Offline Realtime Mini' });
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({
      presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry,
    });
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true, models: [{ id, name: id }, { id: 'gpt-4o-mini-tts', name: 'TTS' }],
    });
    renderWizard(preset.id);
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fixture-api-key' } });
    await clickNext();
    const section = await screen.findByRole('region', { name: 'bots.voiceMode.realtime.title' });
    const choice = await within(section).findByRole('checkbox', { name: new RegExp(id) });
    expect(within(section).getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(choice);
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
    for (const runtime of Object.values(config.runtimes)) {
      expect(runtime!.models.filter(m => m.id.startsWith('gpt-realtime')).map(m => m.id)).toEqual([id]);
    }
    const view = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
    expect(view.audioModels?.filter(m => m.mode === 'realtime').map(m => m.id)).toEqual([id]);
    const options = realtimeModels({
      catalog: { ...BUNDLED_CATALOG, providers: [view] },
      gatewayAllowed: false, gatewayConnection: () => { throw new Error('unexpected gateway'); },
      readKey: (_, agent) => keys[agent] ?? null, disabled: () => false,
    });
    expect(options).toMatchObject([{ id, protocol: 'openai-realtime', pickerVisible: true }]);
  },
);

it.each([true, false])('discovers mainland GLM realtime in the normal preset wizard (confirmed: %s)', async confirmed => {
  const id = 'glm-realtime-flash';
  const preset = structuredClone(BUNDLED_CATALOG.presets!.find(p => p.id === 'zhipu-glm-cn')!);
  for (const [agent, runtime] of Object.entries(preset.runtimes)) {
    runtime.baseUrl = agent === 'codex' ? 'https://open.bigmodel.cn/api/coding/paas/v4' : 'https://open.bigmodel.cn/api/anthropic';
  }
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset], modelRegistry: BUNDLED_CATALOG.modelRegistry });
  const fetch = vi.mocked(window.electronAPI.maker.fetchProviderModels).mockImplementation(async input => ({
    ok: true, models: [{ id: 'glm-5', name: 'GLM-5' }, ...(confirmed && input.catalogPresetId === preset.id ? [{
      id, name: id, discoverySnapshotId: 'proof-' + input.agent,
      discoveredMetadata: { mode: 'realtime' as const, modalities: { input: ['audio' as const], output: ['audio' as const] } },
    }] : [])],
  }));
  renderWizard(preset.id);
  fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fixture-key' } });
  await clickNext();
  await screen.findByText('settings.providers.wizard.finish');
  const queries = fetch.mock.calls.map(([input]) => input).filter(input => input.catalogPresetId === preset.id);
  expect(queries.map(input => input.agent).sort()).toEqual(Object.keys(preset.runtimes).sort());
  expect(new Set(queries.map(input => input.refreshBatch)).size).toBe(1);
  expect(queries[0].refreshBatch).toBeTruthy();
  if (!confirmed) {
    expect(screen.queryByRole('region', { name: 'bots.voiceMode.realtime.title' })).toBeNull();
    return;
  }
  const section = await screen.findByRole('region', { name: 'bots.voiceMode.realtime.title' });
  expect(within(section).getByText('settings.providers.speechSetup.realtimeConfirmed')).toBeTruthy();
  expect(within(section).queryByText('settings.providers.speechSetup.discoveryHint')).toBeNull();
  expect(within(section).queryByText('bots.voiceMode.realtime.add')).toBeNull();
  fireEvent.click(within(section).getByRole('checkbox', { name: new RegExp(id) }));
  fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
  await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
  const [config, keys] = vi.mocked(createCustomProvider).mock.calls[0];
  for (const [agent, runtime] of Object.entries(config.runtimes)) {
    expect(runtime.models.find(model => model.id === id)).toMatchObject({ discoverySnapshotId: 'proof-' + agent, discoveredMetadata: { mode: 'realtime' } });
  }
  const routes = realtimeModels({ catalog: { ...BUNDLED_CATALOG, providers: [buildUserProvider(config)] },
    gatewayAllowed: false, gatewayConnection: () => { throw Error(); },
    readKey: (_, agent) => keys[agent] ?? null, disabled: () => false,
  });
  expect(routes.map(route => route.agent).sort()).toEqual(Object.keys(config.runtimes).sort());
  for (const route of routes) expect(route).toMatchObject({ id, protocol: 'glm-realtime', pickerVisible: true });
});

describe('Alibaba speech recommendations follow the actual endpoint', () => {
  const endpoints = [
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-tts-flash'],
    ['https://dashscope-intl.aliyuncs.com/api/v1/', 'qwen3-tts-flash'],
    ['https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1', 'cosyvoice-v3-flash'],
    ['https://work-unit.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'cosyvoice-v3-flash'],
    ['https://ws-test.ap-southeast-1.maas.aliyuncs.com/api/v1', 'qwen-audio-3.0-tts-flash'],
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'qwen-audio-3.0-tts-plus'],
    ['https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', null],
    ['https://dashscope-us.aliyuncs.com/compatible-mode/v1', null],
  ] as const;
  const publicUrl = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
  async function openWizard(baseUrl: string) {
    renderWizard('aliyun-bailian-api-global');
    fireEvent.change(await screen.findByDisplayValue(publicUrl), { target: { value: baseUrl } });
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'fake-test-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
  }
  function expectRecommendation(id: string | null) {
    const section = screen.getByRole('region', { name: 'settings.providers.speechSetup.title' });
    const checked = within(section).queryAllByRole('checkbox').filter(box => (box as HTMLInputElement).checked).map(box => box.closest('label')!);
    expect(checked).toHaveLength(id ? 1 : 0);
    if (id) {
      expect(checked[0].textContent).toContain(id);
      expect(within(checked[0]).getByText('settings.providers.wizard.recommended')).toBeTruthy();
    } else {
      expect(within(section).queryByText('settings.providers.wizard.recommended')).toBeNull();
    }
  }
  it.each(endpoints)('new provider uses %s instead of the preset region', async (baseUrl, expected) => {
    await openWizard(baseUrl);
    expectRecommendation(expected);
    if (!expected) return;
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const runtime = vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex!;
    expect(runtime.baseUrl).toBe(baseUrl);
    const speech = runtime.models.filter(model => /tts|cosyvoice/.test(model.id));
    expect(speech.map(model => model.id)).toEqual([expected]);
    expect(speech[0].defaultEnabled).not.toBe(false);
  });
  it.each(endpoints)('existing provider uses the same recommendation for %s', async (baseUrl, expected) => {
    const provider = { ...buildUserProvider({ id: 'my-ali', name: 'Alibaba connection', runtimes: {
      codex: { baseUrl, wireProtocol: 'openai-chat', models: [{ id: 'qwen-plus', name: 'My chat', defaultEnabled: false }] },
    } }), connected: true } as ProviderView;
    vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
    render(<AddSpeechModelsDialog provider={provider} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
    expectRecommendation(expected);
    if (!expected) return;
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(1));
    expect(updateCustomProvider).toHaveBeenCalledWith(expect.objectContaining({
      runtimes: { codex: expect.objectContaining({ baseUrl, models: [expect.objectContaining({ id: expected, defaultEnabled: true })] }) },
    }), {}, { appendSpeechModelsOnly: true });
  });
  it('recomputes recommendations after going back and editing the endpoint', async () => {
    await openWizard(publicUrl);
    expectRecommendation('qwen3-tts-flash');
    fireEvent.click(screen.getByText('settings.providers.wizard.back'));
    const workspace = 'https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1';
    fireEvent.change(await screen.findByDisplayValue(publicUrl), { target: { value: workspace } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
    expectRecommendation('cosyvoice-v3-flash');
    expect(screen.queryByRole('checkbox', { name: /qwen3-tts-flash/ })).toBeNull();
  });
  it('keeps US catalog models unselected and lets the user explicitly add one', async () => {
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: [
      { id: 'cosyvoice-v3-flash', name: 'CosyVoice', discoveredMetadata: { mode: 'audio_speech' } },
      { id: 'qwen3-tts-flash', name: 'Qwen3', discoveredMetadata: { mode: 'audio_speech' } },
    ] });
    await openWizard('https://dashscope-us.aliyuncs.com/compatible-mode/v1');
    expectRecommendation(null);
    fireEvent.click(screen.getByRole('checkbox', { name: /cosyvoice-v3-flash/ }));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const models = vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex!.models;
    expect(models.find(model => model.id === 'cosyvoice-v3-flash')).toBeDefined();
    expect(models.find(model => model.id === 'cosyvoice-v3-flash')?.defaultEnabled).not.toBe(false);
    expect(models.find(model => model.id === 'qwen3-tts-flash')?.defaultEnabled).toBe(false);
  });
  it('keeps a previously saved CosyVoice choice when recommending Qwen3 for an existing public connection', async () => {
    const provider = { ...buildUserProvider({ id: 'my-ali', name: 'Alibaba connection', runtimes: {
      codex: { baseUrl: publicUrl, wireProtocol: 'openai-chat', models: [
        { id: 'cosyvoice-v3-flash', name: 'My saved voice', mode: 'audio_speech', defaultEnabled: false },
      ] },
    } }), connected: true } as ProviderView;
    vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
    render(<AddSpeechModelsDialog provider={provider} onClose={vi.fn()} onSaved={vi.fn()} />);
    const saved = await screen.findByRole('checkbox', { name: /My saved voice/ });
    expect((saved as HTMLInputElement).disabled).toBe(true);
    expect(within(saved.closest('label')!).getByText('settings.providers.speechSetup.saved')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: /qwen3-tts-flash/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateCustomProvider).mock.calls[0][0].runtimes.codex?.models).toEqual([
      expect.objectContaining({ id: 'qwen3-tts-flash', defaultEnabled: true }),
    ]);
    expect(provider.models.codex).toEqual([
      expect.objectContaining({ id: 'cosyvoice-v3-flash', name: 'My saved voice', defaultEnabled: false }),
    ]);
  });
});

describe('existing connection speech additions', () => {
  const provider = { ...buildUserProvider({ id: 'my-minimax', name: 'My connection', runtimes: {
    codex: { baseUrl: 'https://api.minimax.io/v1', wireProtocol: 'openai-chat', models: [
      { id: 'MiniMax-M3', name: 'My chat', defaultEnabled: false },
      { id: 'speech-2.8-hd', name: 'My saved voice', mode: 'audio_speech', defaultEnabled: false },
    ] },
  } }), connected: true } as ProviderView;
  it('uses the saved key and submits only selected additions, leaving existing model switches alone', async () => {
    vi.mocked(updateCustomProvider).mockResolvedValue({ ok: true });
    const saved = vi.fn();
    render(<AddSpeechModelsDialog provider={provider} onClose={vi.fn()} onSaved={saved} />);
    const recommended = await screen.findByRole('checkbox', { name: /speech-2.8-turbo/ });
    expect((recommended as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /speech-2.8-hd/ }) as HTMLInputElement).disabled).toBe(true);
    expect(readCustomProviderKey).toHaveBeenCalledWith('my-minimax', 'codex');
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({ savedProviderId: 'my-minimax', apiKey: 'fake-stored-key' }));
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(updateCustomProvider).toHaveBeenCalledWith(expect.objectContaining({
      id: 'my-minimax', runtimes: { codex: expect.objectContaining({ models: [expect.objectContaining({ id: 'speech-2.8-turbo', defaultEnabled: true })] }) },
    }), {}, { appendSpeechModelsOnly: true });
    expect(createCustomProvider).not.toHaveBeenCalled();
  });
  it('does not write on cancel and ignores discovery after the dialog unmounts', async () => {
    let resolve!: (value: { ok: true; models: [] }) => void;
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockReturnValue(new Promise(done => { resolve = done; }));
    const closed = vi.fn();
    const result = render(<AddSpeechModelsDialog provider={provider} onClose={closed} onSaved={vi.fn()} />);
    await waitFor(() => expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalled());
    fireEvent.click(screen.getByText('settings.providers.wizard.cancel'));
    result.unmount();
    resolve({ ok: true, models: [] });
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(createCustomProvider).not.toHaveBeenCalled();
  });
  it('omits the retirement notice for a non-OpenAI upstream that discovers gpt-4o-mini-tts', async () => {
    const elevenProvider = {
      ...buildUserProvider({
        id: 'my-eleven',
        name: 'Eleven connection',
        runtimes: {
          codex: { baseUrl: 'https://api.elevenlabs.io/v1', wireProtocol: 'openai-chat', models: [] },
        },
      }),
      connected: true,
    } as ProviderView;
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true,
      models: [{ id: 'gpt-4o-mini-tts', name: 'GPT-4o Mini TTS', discoveredMetadata: { mode: 'audio_speech' } }],
    });

    render(<AddSpeechModelsDialog provider={elevenProvider} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByText('settings.providers.speechSetup.more'));
    const choice = await screen.findByRole('checkbox', { name: /gpt-4o-mini-tts/i });

    expect(
      within(choice.closest('label')!).queryByText('settings.providers.speechSetup.openAiSpeechRetirementNotice'),
    ).toBeNull();
  });

  it('warns on retiring OpenAI speech choices without changing checked models', async () => {
    const openaiProvider = { ...buildUserProvider({ id: 'my-openai', name: 'OpenAI connection', runtimes: {
      codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses', models: [
        { id: 'gpt-5.4', name: 'GPT-5.4', defaultEnabled: true },
      ] },
    } }), connected: true } as ProviderView;
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: false });
    render(<AddSpeechModelsDialog provider={openaiProvider} onClose={vi.fn()} onSaved={vi.fn()} />);
    const recommended = await screen.findByRole('checkbox', { name: /gpt-4o-mini-tts/i });
    expect((recommended as HTMLInputElement).checked).toBe(true);
    expect(
      within(recommended.closest('label')!).getByText('settings.providers.speechSetup.openAiSpeechRetirementNotice'),
    ).toBeTruthy();
    const tts1 = screen.getByRole('checkbox', { name: /tts-1(?!-hd)/i }) as HTMLInputElement;
    expect(tts1.checked).toBe(false);
    expect(
      within(tts1.closest('label')!).getByText('settings.providers.speechSetup.openAiSpeechRetirementNotice'),
    ).toBeTruthy();

    cleanup();
    render(<AddSpeechModelsDialog provider={provider} onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByRole('checkbox', { name: /speech-2.8-turbo/ });
    expect(screen.queryByText('settings.providers.speechSetup.openAiSpeechRetirementNotice')).toBeNull();
  });
});

describe('general manual fallback beside speech suggestions', () => {
  it.each([
    ['OpenAI', 'https://api.openai.com/v1'],
    ['MiniMax', 'https://api.minimax.io/v1'],
    ['Bailian', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
  ].flatMap(([name, baseUrl]) => [true, false].map(failed => ({ name, baseUrl, failed }))))(
    'keeps manual chat entry for $name with failed=$failed directory', async ({ name, baseUrl, failed }) => {
      window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [{
        id: 'empty-mixed-api', name, runtimes: { codex: { baseUrl, models: [] } },
      }] }));
      if (!failed) vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({ ok: true, models: [] });
      renderWizard('empty-mixed-api');
      fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fake-test-key' } });
      fireEvent.click(screen.getByText('settings.providers.wizard.next'));
      const input = await screen.findByPlaceholderText('settings.providers.wizard.manualModelPlaceholder');
      expect(screen.getByText('settings.providers.speechSetup.manual')).toBeTruthy();
      fireEvent.change(input, { target: { value: 'my-new-chat-model' } });
      fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
      fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
      await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
      const saved = vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex!.models;
      expect(saved.find(model => model.id === 'my-new-chat-model')).toMatchObject({ name: 'my-new-chat-model' });
      expect(saved.find(model => model.id === 'my-new-chat-model')?.mode).toBeUndefined();
    },
  );
  it('adds a typed model only after the input method has committed its text', async () => {
    window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [{
      id: 'empty-mixed-api', name: 'Relay', runtimes: { codex: { baseUrl: 'https://relay.example/v1', models: [] } },
    }] }));
    renderWizard('empty-mixed-api');
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fake-test-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    const input = await screen.findByPlaceholderText('settings.providers.wizard.manualModelPlaceholder') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'qwen ma x' } });
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(input.value).toBe('qwen ma x');
    fireEvent.change(input, { target: { value: 'qwen-max' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    expect(input.value).toBe('');
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex!.models.map(model => model.id)).toEqual(['qwen-max']);
  });
  it.each(['elevenlabs', 'speech-only'] as const)('does not offer a chat fallback in %s setup', async (kind) => {
    window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [{
      id: 'empty-api', name: 'Empty API', runtimes: { codex: {
        baseUrl: kind === 'elevenlabs' ? 'https://api.elevenlabs.io/v1' : 'https://api.openai.com/v1', models: [],
      } },
    }] }));
    render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'empty-api', speechOnly: kind === 'speech-only' }} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('sk-…'), { target: { value: 'fake-test-key' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.next'));
    await screen.findByText('settings.providers.speechSetup.manual');
    await waitFor(() => expect(screen.queryByText('settings.providers.wizard.fetching')).toBeNull());
    expect(screen.queryByPlaceholderText('settings.providers.wizard.manualModelPlaceholder')).toBeNull();
  });
  it('offers an optional context limit for a manually added fallback model and saves it as explicit', async () => {
    renderWizard('litellm');
    await waitFor(() => expect(screen.getByDisplayValue('LiteLLM Proxy')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.next').closest('button') as HTMLButtonElement);
    const modelInput = await screen.findByPlaceholderText('settings.providers.wizard.manualModelPlaceholder');
    const contextInput = screen.getByLabelText('settings.providers.connection.manualContextWindow') as HTMLInputElement;
    expect(screen.getByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeTruthy();
    fireEvent.change(modelInput, { target: { value: 'manual-chat' } });
    fireEvent.change(contextInput, { target: { value: '500' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    expect(contextInput.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('settings.providers.models.advanced.contextInvalid')).toBeTruthy();
    expect(screen.queryByText('manual-chat')).toBeNull();
    fireEvent.change(contextInput, { target: { value: '128K' } });
    expect(contextInput.getAttribute('aria-invalid')).not.toBe('true');
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    expect(screen.getByText('manual-chat')).not.toBeNull();
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(saved.runtimes.codex!.models).toEqual([expect.objectContaining({ id: 'manual-chat', name: 'manual-chat', contextWindow: 128_000 })]);
    const projected = buildUserProvider(saved, { modelRegistry: BUNDLED_CATALOG.modelRegistry, presets: BUNDLED_CATALOG.presets })
      .models.codex?.find(model => model.id === 'manual-chat');
    expect(projected).toMatchObject({ contextWindow: 128_000, contextWindowVerified: true, contextWindowExplicit: true });
  });
  it('clears the previous manual context limit and error when switching presets', async () => {
    const presetA = {
      id: 'empty-a', name: 'Empty A', authMethod: 'none' as const,
      runtimes: { codex: { baseUrl: 'http://127.0.0.1:4101/v1', models: [] } },
    };
    const presetB = {
      id: 'empty-b', name: 'Empty B', authMethod: 'none' as const,
      runtimes: { codex: { baseUrl: 'http://127.0.0.1:4102/v1', models: [] } },
    };
    window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [presetA, presetB] }));
    renderWizard('empty-a');
    await waitFor(() => expect(screen.getByDisplayValue('Empty A')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.next').closest('button') as HTMLButtonElement);
    const modelInput = await screen.findByPlaceholderText('settings.providers.wizard.manualModelPlaceholder');
    let contextInput = screen.getByLabelText('settings.providers.connection.manualContextWindow') as HTMLInputElement;
    fireEvent.change(modelInput, { target: { value: 'manual-chat' } });
    fireEvent.change(contextInput, { target: { value: '500' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    expect(screen.getByText('settings.providers.models.advanced.contextInvalid')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    fireEvent.click((await screen.findByText('Empty B')).closest('button')!);
    await waitFor(() => expect(screen.getByDisplayValue('Empty B')).not.toBeNull());
    fireEvent.click(screen.getByText('settings.providers.wizard.next').closest('button') as HTMLButtonElement);
    const modelInputB = await screen.findByPlaceholderText('settings.providers.wizard.manualModelPlaceholder');
    contextInput = screen.getByLabelText('settings.providers.connection.manualContextWindow') as HTMLInputElement;
    expect(contextInput.value).toBe('');
    expect(screen.queryByText('settings.providers.models.advanced.contextInvalid')).toBeNull();
    fireEvent.change(modelInputB, { target: { value: 'manual-chat-b' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(saved.runtimes.codex!.models).toEqual([expect.objectContaining({ id: 'manual-chat-b' })]);
    expect(saved.runtimes.codex!.models[0].contextWindow).toBeUndefined();
  });
  it('saves a new manual context limit over a detected draft value on finish', async () => {
    const preset = {
      id: 'detected-empty', name: 'Detected Empty', authMethod: 'none' as const,
      runtimes: { codex: { baseUrl: 'http://127.0.0.1:4200/v1', models: [] } },
    };
    const detected = {
      agent: 'codex' as const, apiKey: '', keys: {}, preset,
      config: {
        id: 'draft', name: 'Detected Empty', auth: { method: 'none' as const },
        runtimes: { codex: { baseUrl: 'http://127.0.0.1:4200/v1', models: [
          { id: 'manual-chat', name: 'manual-chat', contextWindow: 64000 },
        ] } },
      },
    };
    render(<AddProviderWizard providers={[]} detected={detected} onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await clickNext();
    const modelInput = await screen.findByPlaceholderText('settings.providers.wizard.manualModelPlaceholder');
    const contextInput = screen.getByLabelText('settings.providers.connection.manualContextWindow') as HTMLInputElement;
    fireEvent.change(modelInput, { target: { value: 'manual-chat' } });
    fireEvent.change(contextInput, { target: { value: '128K' } });
    fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
    fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
    const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
    expect(saved.runtimes.codex!.models.find(model => model.id === 'manual-chat')).toMatchObject({ contextWindow: 128_000 });
  });
  it.each(['text-embedding-3-small', 'dall-e-3', 'eleven_v3', 'qwen-audio-3.0-realtime-plus'])(
    'excludes non-chat manual fallback model %s from the context limit hint and saved value',
    async (modelId) => {
      renderWizard('litellm');
      await waitFor(() => expect(screen.getByDisplayValue('LiteLLM Proxy')).not.toBeNull());
      fireEvent.click(screen.getByText('settings.providers.wizard.next').closest('button') as HTMLButtonElement);
      const modelInput = await screen.findByPlaceholderText('settings.providers.wizard.manualModelPlaceholder');
      const contextInput = screen.getByLabelText('settings.providers.connection.manualContextWindow') as HTMLInputElement;
      fireEvent.change(modelInput, { target: { value: 'manual-chat' } });
      fireEvent.change(contextInput, { target: { value: '128K' } });
      fireEvent.change(modelInput, { target: { value: modelId } });
      expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeNull();
      expect(screen.queryByLabelText('settings.providers.connection.manualContextWindow')).toBeNull();
      fireEvent.click(screen.getByText('settings.providers.wizard.addManualModel'));
      fireEvent.click(screen.getByText('settings.providers.wizard.finish'));
      await waitFor(() => expect(createCustomProvider).toHaveBeenCalledOnce());
      const saved = vi.mocked(createCustomProvider).mock.calls[0][0];
      const savedModel = saved.runtimes.codex!.models.find(model => model.id === modelId);
      expect(savedModel).toBeDefined();
      expect(savedModel?.contextWindow).toBeUndefined();
    },
  );
});


it('focuses a search target and reports a missing or empty-directory target to its caller', async () => {
  const onUnavailable = vi.fn();
  const { unmount } = render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'deepseek' }} onEntryUnavailable={onUnavailable} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
  await waitFor(() => expect((document.activeElement as HTMLInputElement)?.value).toBe('DeepSeek'));
  expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  unmount();
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [] });
  render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'gone' }} onEntryUnavailable={onUnavailable} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
  await waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(1));
});

it.each([
  ['port-conflict', 'settings.providers.local.conflict'],
  ['stopped', 'settings.providers.local.status.stopped'],
  ['ollama-error', 'settings.providers.local.connectFailed'],
  ['llamacpp-error', 'settings.providers.llamacpp.failed'],
] as const)('returns a connection-failed reason for %s', async (failure, message) => {
  const onUnavailable = vi.fn();
  const onDone = vi.fn();
  const connector = vi.fn(async () => {
    if (failure.endsWith('-error')) throw new Error('connector failed');
    return { runtime: 'ollama' as const, kind: failure, appInstalled: false };
  });
  Object.assign(window.electronAPI.maker, failure === 'llamacpp-error'
    ? { llamaCppEnsure: connector } : { localModelStatus: connector });
  render(<AddProviderWizard providers={[]} entry={{ kind: failure === 'llamacpp-error' ? 'llamacpp' : 'ollama' }}
    onEntryUnavailable={onUnavailable} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={onDone} />);
  await waitFor(() => expect(onUnavailable).toHaveBeenCalledWith('connection-failed'));
  expect(onUnavailable).toHaveBeenCalledOnce();
  expect(connector).toHaveBeenCalledOnce();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
  expect(onDone).not.toHaveBeenCalled();
});


it('keeps the Ollama search handoff open while connecting so Escape cannot restore a soon-to-be-discarded draft', async () => {
  let ready!: (value: { kind: 'ready' }) => void;
  const localModelStatus = vi.fn(() => new Promise(resolve => { ready = resolve; }));
  const localModelEnsure = vi.fn(async () => ({ ok: true }));
  Object.assign(window.electronAPI.maker, { localModelStatus, localModelEnsure });
  const onClose = vi.fn();
  const onDone = vi.fn();
  render(<AddProviderWizard providers={[]} entry={{ kind: 'ollama' }} onOpenCustomForm={vi.fn()} onClose={onClose} onDone={onDone} />);
  await waitFor(() => expect(localModelStatus).toHaveBeenCalledOnce());
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
  ready({ kind: 'ready' });
  await waitFor(() => expect(onDone).toHaveBeenCalledWith('cindy-local-ollama'));
  expect(localModelEnsure).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
});

it('blocks supplier switches and custom-form navigation until the Ollama search connection settles', async () => {
  let ready!: (value: { kind: 'ready' }) => void;
  const status = vi.fn(() => new Promise(resolve => { ready = resolve; }));
  Object.assign(window.electronAPI.maker, { localModelStatus: status, localModelEnsure: vi.fn(async () => ({ ok: true })) });
  const onOpenCustomForm = vi.fn();
  const onDone = vi.fn();
  render(<AddProviderWizard providers={[anthropicProvider]} entry={{ kind: 'ollama' }} onOpenCustomForm={onOpenCustomForm} onClose={vi.fn()} onDone={onDone} />);
  await screen.findByRole('button', { name: /DeepSeek/ });
  fireEvent.click(screen.getByRole('button', { name: /DeepSeek/ }));
  expect(screen.queryByPlaceholderText('sk-…')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Anthropic/ }));
  expect(screen.getByRole('button', { name: /settings.providers.wizard.customAction/ })).toBeTruthy();
  expect(screen.queryByText('settings.providers.localAccount.useClaude')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /settings.providers.wizard.customAction/ }));
  expect(onOpenCustomForm).not.toHaveBeenCalled();
  ready({ kind: 'ready' });
  await waitFor(() => expect(onDone).toHaveBeenCalledWith('cindy-local-ollama'));
});

it.each(['oauth', 'oauth-api', 'builtin-key', 'ollama', 'failed-directory'] as const)(
  'keeps the newer %s choice after the search directory settles', async choice => {
    let resolve!: (value: { presets: typeof deepseekPreset[] }) => void;
    let reject!: (error: Error) => void;
    window.electronAPI.maker.listProviderPresets = vi.fn(() => new Promise<{ presets: typeof deepseekPreset[] }>((ok, fail) => { resolve = ok; reject = fail; }));
    window.electronAPI.maker.localModelStatus = vi.fn(async () => ({ runtime: 'ollama' as const, kind: 'absent' as const, appInstalled: false, canInstallRuntime: false }));
    if (choice === 'ollama') Object.assign(window.electronAPI.maker, {
      onLocalModelInstallProgress: vi.fn(() => () => undefined),
      onLocalModelStatus: vi.fn(() => () => undefined),
    });
    const mediaProvider = { ...anthropicProvider, id: 'gemini', name: 'Media Only', agents: [], models: {},
      auth: { method: 'apiKey' }, embeddingModels: [{ id: 'embedding', name: 'Embedding' }] } as ProviderView;
    const onUnavailable = vi.fn();
    render(<AddProviderWizard providers={[anthropicProvider, mediaProvider]} entry={{ kind: 'preset', presetId: 'deepseek' }}
      onEntryUnavailable={onUnavailable} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
    await screen.findByRole('button', { name: /Anthropic/ });
    if (choice === 'ollama') {
      fireEvent.change(screen.getByPlaceholderText('settings.providers.wizard.searchPlaceholder'), { target: { value: 'ollama' } });
      fireEvent.click(await screen.findByRole('button', { name: /settings.providers.local.title/ }));
      await screen.findByText('settings.providers.local.onboardingTitle');
    } else if (choice === 'builtin-key') {
      fireEvent.click(screen.getByRole('button', { name: /Media Only/ }));
      fireEvent.change(screen.getByRole('dialog').querySelector('input[type="password"]')!, { target: { value: 'unsaved-key' } });
    } else {
      fireEvent.click(screen.getByRole('button', { name: /Anthropic/ }));
      if (choice === 'oauth-api') {
        fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.useApiKey' }));
        fireEvent.change(screen.getByDisplayValue('Anthropic API'), { target: { value: 'My latest provider' } });
      }
    }
    await act(async () => {
      if (choice === 'failed-directory') reject(new Error('directory unavailable'));
      else resolve({ presets: [deepseekPreset] });
    });
    if (choice === 'ollama') expect(screen.getByText('settings.providers.local.onboardingTitle')).toBeTruthy();
    else if (choice === 'builtin-key') expect(screen.getByDisplayValue('unsaved-key')).toBeTruthy();
    else if (choice === 'oauth-api') expect(screen.getByDisplayValue('My latest provider')).toBeTruthy();
    else expect(screen.getByRole('button', { name: 'settings.providers.localAccount.useClaude' })).toBeTruthy();
    expect(onUnavailable).not.toHaveBeenCalled();
  },
);

it('returns the untouched search draft once when its directory fails', async () => {
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockRejectedValueOnce(new Error('directory unavailable'));
  const onUnavailable = vi.fn();
  render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'missing-remote-only' }}
    onEntryUnavailable={onUnavailable} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
  await waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce());
});

it.each([
  { presetId: 'elevenlabs-api', name: 'ElevenLabs', search: true },
  { presetId: 'elevenlabs-api', name: 'ElevenLabs', search: false },
  { presetId: 'anthropic-api', name: 'Anthropic API', search: true },
  { presetId: 'anthropic-api', name: 'Anthropic API', search: false },
])('opens fallback $presetId after catalog failure (search=$search)', async ({ presetId, name, search }) => {
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockRejectedValueOnce(new Error('directory unavailable'));
  const unavailable = vi.fn();
  render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId }}
    onEntryUnavailable={search ? unavailable : undefined} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
  expect(await screen.findByDisplayValue(name)).toBeTruthy();
  expect(screen.getByPlaceholderText('sk-…')).toBeTruthy();
  expect(unavailable).not.toHaveBeenCalled();
});

it.each([true, false])('opens bundled DeepSeek when directory IPC fails (search=%s)', async search => {
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockRejectedValueOnce(new Error('directory unavailable'));
  const unavailable = vi.fn();
  render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'deepseek' }}
    onEntryUnavailable={search ? unavailable : undefined} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
  expect(await screen.findByDisplayValue('DeepSeek')).toBeTruthy();
  expect(screen.getByPlaceholderText('sk-…')).toBeTruthy();
  expect(unavailable).not.toHaveBeenCalled();
});
it('respects an explicitly empty live directory for a bundled search target', async () => {
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValueOnce({ presets: [] });
  const unavailable = vi.fn();
  render(<AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'deepseek' }}
    onEntryUnavailable={unavailable} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={vi.fn()} />);
  await waitFor(() => expect(unavailable).toHaveBeenCalledOnce());
  expect(screen.queryByDisplayValue('DeepSeek')).toBeNull();
});

it('offers one Google Gemini API setup and saves a shared key with all chat models unchecked', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-gemini-api')!;
  const legacy = { ...anthropicProvider, id: 'gemini', name: 'Google Gemini',
    auth: { method: 'apiKey' }, imageModels: [{ id: 'fixture', name: 'Fixture' }] } as ProviderView;
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  vi.mocked(createCustomProvider).mockResolvedValueOnce({ ok: true });
  const onDone = vi.fn();
  render(<AddProviderWizard providers={[legacy]} onOpenCustomForm={vi.fn()} onDone={onDone} onClose={vi.fn()} />);
  const row = await screen.findByRole('button', { name: /Google Gemini API/ });
  expect(screen.queryByText('Google Gemini', { exact: true })).toBeNull();
  fireEvent.click(row);
  expect(await screen.findByText('settings.providers.wizard.geminiImageKeyNote')).toBeTruthy();
  fireEvent.change(await screen.findByPlaceholderText('AIza…'), { target: { value: 'fake-gemini-key' } });
  fireEvent.click(screen.getByText('settings.providers.wizard.next'));
  const finish = await screen.findByRole('button', { name: 'settings.providers.wizard.finish' });
  await waitFor(() => expect(finish.hasAttribute('disabled')).toBe(false));
  for (const model of preset.runtimes.codex!.models.filter(model => model.defaultEnabled !== false)) {
    fireEvent.click(screen.getByText(model.name));
  }
  fireEvent.click(finish);
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  const [config, keys, options] = vi.mocked(createCustomProvider).mock.calls[0];
  expect(config.name).toBe('Google Gemini API');
  expect(options).toEqual({ bindGeminiImages: true });
  expect(config.runtimes.codex!.models.every(model => model.defaultEnabled === false)).toBe(true);
  expect(keys).toEqual(Object.fromEntries(Object.keys(preset.runtimes).map(agent => [agent, 'fake-gemini-key'])));
});

describe('AddProviderWizard — Google Gemini subscription', () => {
  const ANTIGRAVITY_ENGINE_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const makeInstalledAntigravity = (enabled = true) => ({
    manifest: {
      id: 'cindy-antigravity-acp',
      name: 'Antigravity',
      version: '0.7.2',
      settingsHtml: 'settings.html',
      harnesses: [{ id: 'agy', name: 'Antigravity', protocol: 'acp' as const, entry: 'agy-acp.js' }],
    },
    dir: '/plugins/_ns/_root/cindy-antigravity-acp',
    namespace: null,
    enabled,
    approval: { state: 'approved' as const, revision: 'rev-1' },
  });
  const makeEngineView = (state: 'available' | 'unavailable', withAccounts = true) => ({
    key: '_root__cindy-antigravity-acp:agy',
    providerId: ANTIGRAVITY_ENGINE_PROVIDER,
    ghostId: '_root__cindy-antigravity-acp',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state, ...(state === 'unavailable' ? { reason: 'not-installed' as const } : {}) },
    models: [],
    permissionModes: [],
    defaultPermissionMode: 'ask' as const,
    ...(state === 'available' && withAccounts
      ? { accounts: { methods: [{ id: 'oauth-personal', label: 'Google 账号', kind: 'browser' as const }] } }
      : {}),
  });

  beforeEach(() => {
    __resetInstalledGhostsStoreForTest();
    __resetPluginInstallProgressForTest();
    resetPluginEnginesStoreForTests();
  });

  afterEach(() => {
    __resetInstalledGhostsStoreForTest();
    __resetPluginInstallProgressForTest();
    resetPluginEnginesStoreForTests();
  });

  it.each(['browser', 'local'] as const)('starts the %s Pi Google AI Ultra sign-in from the provider wizard', async method => {
    const login = vi.fn().mockResolvedValue({ ok: true });
    Object.assign(window.electronAPI.maker, {
      providerOAuthLogin: login,
      scanLocalCli: vi.fn().mockResolvedValue({ detections: method === 'local'
        ? [{ cli: 'pi-cli', providerId: 'google-ai-ultra', installed: true, loggedIn: true, sharedWithCindy: false }]
        : [] }),
    });
    const onDone = vi.fn();
    render(<AddProviderWizard providers={[{
      id: 'google-ai-ultra',
      name: 'Google AI Ultra (Pi)',
      source: 'builtin',
      agents: ['pi'],
      auth: { method: 'oauth' },
      routing: {},
      models: { pi: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 1_048_576, efforts: [], defaultEffort: null }] },
      connected: false,
    }]} onOpenCustomForm={vi.fn()} onClose={vi.fn()} onDone={onDone} />);

    const search = screen.getByRole('textbox', { name: 'settings.providers.wizard.searchPlaceholder' });
    fireEvent.change(search, { target: { value: 'gemini' } });
    fireEvent.click(await screen.findByRole('button', { name: /Google AI Ultra \(Pi\)/ }));
    const browserLogin = screen.getByRole('button', { name: 'settings.providers.button.authorize' });
    if (method === 'browser') {
      expect(screen.queryByRole('button', { name: 'settings.providers.localAccount.usePi' })).toBeNull();
    }
    fireEvent.click(method === 'local'
      ? await screen.findByRole('button', { name: 'settings.providers.localAccount.usePi' })
      : browserLogin);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('google-ai-ultra'));
    expect(login).toHaveBeenCalledExactlyOnceWith('google-ai-ultra', {
      ownerId: expect.any(String), ...(method === 'local' ? { method } : {}),
    });
  });

  it('lists Google Gemini under subscriptions, deduplicates Antigravity, auto-installs on click, and signs in natively', async () => {
    let pushEngines: ((engines: unknown[]) => void) | null = null;
    const listPluginEngines = vi.fn().mockResolvedValue([]);
    const refreshPluginEngines = vi.fn().mockResolvedValue(undefined);
    const onPluginEnginesChanged = vi.fn((cb: (engines: unknown[]) => void) => {
      pushEngines = cb;
      return () => { pushEngines = null; };
    });
    const officialListing = {
      pluginId: 'market-agy-1',
      ghostId: 'cindy-antigravity-acp',
      namespace: null,
      name: 'Antigravity',
      description: 'Run Cindy tasks with agy',
      scope: 'public' as const,
      sourceType: 'server' as const,
      publisherKind: 'official' as const,
      installState: 'not-installed' as const,
    };
    const lookup = vi.fn().mockResolvedValue({ items: [officialListing], unavailableReason: null });
    const detail = vi.fn().mockResolvedValue({
      ...officialListing,
      releaseId: 'rel-0.7.2',
      manifest: {
        id: 'cindy-antigravity-acp',
        name: 'Antigravity',
        version: '0.7.2',
        harnesses: [{ id: 'agy', name: 'Antigravity', protocol: 'acp', entry: 'agy-acp.js' }],
      },
    });
    const installedGhost = makeInstalledAntigravity(true);
    const install = vi.fn()
      .mockRejectedValueOnce(new Error('[MUTATION_CANCELLED] cancelled'))
      .mockResolvedValueOnce({ ghost: installedGhost });
    const subCommand = vi.fn(async (cmd: { action: string }) => {
      if (cmd.action === 'read') {
        return { providerId: ANTIGRAVITY_ENGINE_PROVIDER, configured: true, strategy: 'expiring', accounts: [] };
      }
      if (cmd.action === 'add') {
        return {
          providerId: ANTIGRAVITY_ENGINE_PROVIDER,
          configured: true,
          strategy: 'expiring',
          accounts: [{ id: 'acc-1', identity: 'dash@example.com', status: 'ready', paused: false, limit: 0, weight: 1, directory: '/tmp/a', running: 0 }],
        };
      }
      return { providerId: ANTIGRAVITY_ENGINE_PROVIDER, configured: true, strategy: 'expiring', accounts: [] };
    });
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [] }), onChanged: () => () => {} },
      pluginMarket: {
        officialModelPlugins: vi.fn().mockResolvedValue({
          items: [{ pluginId: 'market-agy-1', ghostId: 'cindy-antigravity-acp', namespace: null, name: 'Antigravity', description: 'agy' }],
          officialIds: ['market-agy-1'],
          totalOfficial: 1,
          nextCursor: null,
        }),
        cancelOfficialModelPlugins: vi.fn().mockResolvedValue(undefined),
        lookup,
        detail,
        install,
      },
      subscriptionAccounts: { command: subCommand, onChanged: () => () => {} },
    });
    Object.assign(window.electronAPI.maker, {
      listPluginEngines,
      refreshPluginEngines,
      onPluginEnginesChanged,
    });

    const onDone = vi.fn();
    render(
      <AddProviderWizard
        providers={[anthropicProvider]}
        onOpenCustomForm={vi.fn()}
        onClose={vi.fn()}
        onDone={onDone}
        showOfficialModelPlugins
      />,
    );

    const geminiRow = await screen.findByRole('button', { name: /Google Gemini.*settings\.providers\.wizard\.metaOAuth/ });
    expect(screen.queryByText('settings.providers.wizard.officialModelPlugins')).toBeNull();

    const search = screen.getByRole('textbox', { name: 'settings.providers.wizard.searchPlaceholder' });
    fireEvent.change(search, { target: { value: 'antigravity' } });
    expect(screen.getByRole('button', { name: /Google Gemini/ })).toBeTruthy();

    fireEvent.click(geminiRow);
    expect(install).not.toHaveBeenCalled();

    const initialInstallBtn = await screen.findByRole('button', {
      name: 'settings.providers.wizard.googleGeminiSubscription.installAction',
    });
    fireEvent.click(initialInstallBtn);
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    expect(install).toHaveBeenCalledWith('market-agy-1', {
      expectedReleaseId: 'rel-0.7.2',
      installSource: 'gemini_subscription_setup',
      expectedManifest: expect.objectContaining({ id: 'cindy-antigravity-acp' }),
      allowSourceReplacement: false,
    });

    const installBtn = await screen.findByRole('button', {
      name: 'settings.providers.wizard.googleGeminiSubscription.installAction',
    });
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(installBtn);
    await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    await screen.findByText('settings.providers.wizard.googleGeminiSubscription.detecting');

    act(() => {
      pushEngines?.([makeEngineView('unavailable')]);
    });
    await screen.findByText('settings.providers.wizard.googleGeminiSubscription.cliSetupHint');

    act(() => {
      pushEngines?.([makeEngineView('available')]);
    });
    const signInBtn = await screen.findByRole('button', {
      name: 'settings.providers.wizard.googleGeminiSubscription.signInWithGoogle',
    });
    fireEvent.click(signInBtn);

    await waitFor(() => expect(onDone).toHaveBeenCalledWith(ANTIGRAVITY_ENGINE_PROVIDER));
    expect(subCommand).toHaveBeenCalledWith(expect.objectContaining({
      action: 'add',
      providerId: ANTIGRAVITY_ENGINE_PROVIDER,
      methodId: 'oauth-personal',
    }));
  });

  it('finishes legacy plugin setup only when its CLI is available, without reading native accounts', async () => {
    let publish: ((engines: unknown[]) => void) | undefined;
    const command = vi.fn();
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [makeInstalledAntigravity()] }), onChanged: () => () => {} },
      subscriptionAccounts: { command, onChanged: () => () => {} },
    });
    Object.assign(window.electronAPI.maker, {
      listPluginEngines: vi.fn().mockResolvedValue([makeEngineView('unavailable', false)]),
      refreshPluginEngines: vi.fn().mockResolvedValue(undefined),
      onPluginEnginesChanged: vi.fn((handler: typeof publish) => { publish = handler; return () => {}; }),
    });
    const onDone = vi.fn();
    render(<AddProviderWizard
      providers={[]}
      entry={{ kind: 'google-gemini-subscription' }}
      onOpenCustomForm={vi.fn()}
      onClose={vi.fn()}
      onDone={onDone}
      showOfficialModelPlugins
    />);

    await screen.findByText('settings.providers.wizard.googleGeminiSubscription.cliSetupHint');
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.getByRole('dialog').querySelector('webview')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.providers.wizard.finish' })).toBeNull();
    act(() => { publish?.([makeEngineView('available', false)]); });
    fireEvent.click(await screen.findByRole('button', { name: 'settings.providers.wizard.finish' }));

    await waitFor(() => expect(onDone).toHaveBeenCalledWith(ANTIGRAVITY_ENGINE_PROVIDER));
    expect(command).not.toHaveBeenCalled();
  });

  it('only enables Antigravity on request and lets users retry before showing existing accounts', async () => {
    const geminiPreset = BUNDLED_CATALOG.presets!.find((preset) => preset.id === 'google-gemini-api')!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [geminiPreset] });
    const disabledGhost = makeInstalledAntigravity(false);
    const setEnabled = vi.fn().mockRejectedValueOnce(new Error('Enable failed')).mockResolvedValue(undefined);
    const listPluginEngines = vi.fn().mockResolvedValue([makeEngineView('available')]);
    const subCommand = vi.fn().mockResolvedValue({
      providerId: ANTIGRAVITY_ENGINE_PROVIDER,
      configured: true,
      strategy: 'expiring',
      accounts: [{
        id: 'default',
        identity: 'dash@google.com',
        planDisplayName: 'Google AI Ultra',
        status: 'ready',
        paused: false,
        limit: 0,
        weight: 1,
        directory: '/tmp/default',
        running: 0,
      }],
    });
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [disabledGhost] }), onChanged: () => () => {}, setEnabled },
      pluginMarket: {
        officialModelPlugins: vi.fn().mockResolvedValue({ items: [], officialIds: [], totalOfficial: 0, nextCursor: null }),
        cancelOfficialModelPlugins: vi.fn().mockResolvedValue(undefined),
        install: vi.fn(),
      },
      subscriptionAccounts: { command: subCommand, onChanged: () => () => {} },
    });
    Object.assign(window.electronAPI.maker, {
      listPluginEngines,
      refreshPluginEngines: vi.fn().mockResolvedValue(undefined),
      onPluginEnginesChanged: vi.fn(() => () => {}),
    });

    const onDone = vi.fn();
    render(
      <AddProviderWizard
        providers={[]}
        entry={{ kind: 'google-gemini-subscription' }}
        onOpenCustomForm={vi.fn()}
        onClose={vi.fn()}
        onDone={onDone}
        showOfficialModelPlugins
      />,
    );

    await screen.findByRole('button', { name: 'settings.ghosts.detail.enable' });
    expect(setEnabled).not.toHaveBeenCalled();
    expect(screen.queryByText('settings.providers.wizard.googleGeminiSubscription.enabling')).toBeNull();
    fireEvent.click(await screen.findByTestId('google-gemini-path-api-credits'));
    expect(screen.getByTestId('google-ai-monthly-credits-panel')).toBeTruthy();
    fireEvent.click(screen.getByTestId('google-gemini-path-antigravity'));
    expect(setEnabled).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.enable' }));
    const retry = await screen.findByRole('button', { name: 'settings.providers.wizard.retryPlugin' });
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith('_root__cindy-antigravity-acp', true, 'approved:rev-1');
    fireEvent.click(retry);
    expect(setEnabled).toHaveBeenLastCalledWith('_root__cindy-antigravity-acp', true, 'approved:rev-1');
    expect(window.electronAPI.pluginMarket.install).not.toHaveBeenCalled();
    expect(await screen.findByText('dash@google.com')).toBeTruthy();
    expect(screen.getByText('Google AI Ultra')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(ANTIGRAVITY_ENGINE_PROVIDER));
  });

  it('cancels an in-flight Google sign-in when returning to the provider list and allows switching to API key', async () => {
    const geminiPreset = BUNDLED_CATALOG.presets!.find((p) => p.id === 'google-gemini-api')!;
    vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [geminiPreset] });
    const installedGhost = makeInstalledAntigravity(true);
    let resolveLogin!: (value: unknown) => void;
    const subCommand = vi.fn((cmd: { action: string }) => {
      if (cmd.action === 'read') {
        return Promise.resolve({ providerId: ANTIGRAVITY_ENGINE_PROVIDER, configured: true, strategy: 'expiring', accounts: [] });
      }
      if (cmd.action === 'add') {
        return new Promise((resolve) => { resolveLogin = resolve; });
      }
      return Promise.resolve({ providerId: ANTIGRAVITY_ENGINE_PROVIDER, configured: true, strategy: 'expiring', accounts: [] });
    });
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [installedGhost] }), onChanged: () => () => {} },
      pluginMarket: {
        officialModelPlugins: vi.fn().mockResolvedValue({ items: [], officialIds: [], totalOfficial: 0, nextCursor: null }),
        cancelOfficialModelPlugins: vi.fn().mockResolvedValue(undefined),
      },
      subscriptionAccounts: { command: subCommand, onChanged: () => () => {} },
    });
    Object.assign(window.electronAPI.maker, {
      listPluginEngines: vi.fn().mockResolvedValue([makeEngineView('available')]),
      refreshPluginEngines: vi.fn().mockResolvedValue(undefined),
      onPluginEnginesChanged: vi.fn(() => () => {}),
    });

    render(
      <AddProviderWizard
        providers={[]}
        entry={{ kind: 'google-gemini-subscription' }}
        onOpenCustomForm={vi.fn()}
        onClose={vi.fn()}
        onDone={vi.fn()}
        showOfficialModelPlugins
      />,
    );

    const signInBtn = await screen.findByRole('button', {
      name: 'settings.providers.wizard.googleGeminiSubscription.signInWithGoogle',
    });
    fireEvent.click(signInBtn);
    await screen.findByText('settings.providers.wizard.googleGeminiSubscription.signingInHint');

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    await waitFor(() =>
      expect(subCommand).toHaveBeenCalledWith(expect.objectContaining({
        action: 'cancel',
        providerId: ANTIGRAVITY_ENGINE_PROVIDER,
      })),
    );
    resolveLogin({ providerId: ANTIGRAVITY_ENGINE_PROVIDER, configured: true, strategy: 'expiring', accounts: [] });

    fireEvent.click(await screen.findByRole('button', { name: /Google Gemini.*settings\.providers\.wizard\.metaOAuth/ }));
    const openExternal = vi.fn().mockResolvedValue({ success: true });
    Object.assign(window.electronAPI, { openExternal });

    const creditsRadio = await screen.findByTestId('google-gemini-path-api-credits');
    fireEvent.click(creditsRadio);
    const creditsPanel = await screen.findByTestId('google-ai-monthly-credits-panel');
    expect(within(creditsPanel).getByText('$10')).toBeTruthy();
    expect(within(creditsPanel).getByText('$40')).toBeTruthy();
    expect(within(creditsPanel).getByText('$100')).toBeTruthy();

    fireEvent.click(
      within(creditsPanel).getByRole('button', {
        name: 'settings.providers.wizard.googleGeminiSubscription.claimCreditsAction',
      }),
    );
    expect(openExternal).toHaveBeenCalledWith(
      'https://aistudio.google.com/docs/google-ai-plans#claim-api-credits',
    );

    fireEvent.click(
      within(creditsPanel).getByRole('button', {
        name: 'settings.providers.wizard.googleGeminiSubscription.continueApiKey',
      }),
    );
    expect(await screen.findByText('settings.providers.wizard.geminiImageKeyNote')).toBeTruthy();
    expect(screen.getByTestId('google-gemini-api-plan-hint')).toBeTruthy();
    expect(screen.getByPlaceholderText('AIza…')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    expect(await screen.findByTestId('google-ai-monthly-credits-panel')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.providers.wizard.googleGeminiSubscription.continueApiKey',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.providers.wizard.googleGeminiApi.switchToAntigravity',
      }),
    );
    expect(await screen.findByTestId('google-gemini-antigravity-panel')).toBeTruthy();
  });

  it.each(['ready', 'signed-out'] as const)('defaults to a standalone provider when the existing Google account is %s', async (status) => {
    const installedGhost = makeInstalledAntigravity(true);
    const createdProviderId = `${ANTIGRAVITY_ENGINE_PROVIDER}~ab12cd34`;
    const subCommand = vi.fn((cmd: { action: string; providerId: string; methodId?: string }) => {
      if (cmd.action === 'read') {
        return Promise.resolve({
          providerId: ANTIGRAVITY_ENGINE_PROVIDER,
          configured: true,
          strategy: 'expiring',
          accounts: [{ id: 'default', status, identity: 'dash@google.com', running: 0, limit: null, weight: 1, paused: false }],
        });
      }
      if (cmd.action === 'create') {
        return Promise.resolve({
          providerId: createdProviderId,
          configured: true,
          strategy: 'expiring',
          accounts: [{ id: 'acct-2', status: 'ready', identity: 'work@google.com', running: 0, limit: null, weight: 1, paused: false }],
        });
      }
      return Promise.resolve({
        providerId: cmd.providerId,
        configured: true,
        strategy: 'expiring',
        accounts: [],
      });
    });
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [installedGhost] }), onChanged: () => () => {} },
      pluginMarket: {
        officialModelPlugins: vi.fn().mockResolvedValue({ items: [], officialIds: [], totalOfficial: 0, nextCursor: null }),
        cancelOfficialModelPlugins: vi.fn().mockResolvedValue(undefined),
      },
      subscriptionAccounts: { command: subCommand, onChanged: () => () => {} },
    });
    Object.assign(window.electronAPI.maker, {
      listPluginEngines: vi.fn().mockResolvedValue([makeEngineView('available')]),
      refreshPluginEngines: vi.fn().mockResolvedValue(undefined),
      onPluginEnginesChanged: vi.fn(() => () => {}),
    });

    const onDone = vi.fn();
    render(
      <AddProviderWizard
        providers={[]}
        entry={{ kind: 'google-gemini-subscription' }}
        onOpenCustomForm={vi.fn()}
        onClose={vi.fn()}
        onDone={onDone}
        showOfficialModelPlugins
      />,
    );

    if (status === 'ready') expect(await screen.findByText('dash@google.com')).toBeTruthy();
    fireEvent.click(
      await screen.findByRole('button', {
        name: status === 'ready'
          ? 'settings.providers.wizard.googleGeminiSubscription.addAnotherAccount'
          : 'settings.providers.wizard.googleGeminiSubscription.signInWithGoogle',
      }),
    );

    const placement = await screen.findByTestId('subscription-sign-in-placement');
    expect(within(placement).getByText('subscriptionAccounts.placement.signInSeparate')).toBeTruthy();
    expect(within(placement).getByText('subscriptionAccounts.placement.signInInto')).toBeTruthy();

    fireEvent.click(
      within(placement).getByRole('button', { name: 'subscriptionAccounts.placement.signInContinue' }),
    );
    await waitFor(() =>
      expect(subCommand).toHaveBeenCalledWith(expect.objectContaining({
        action: 'create',
        providerId: ANTIGRAVITY_ENGINE_PROVIDER,
        methodId: 'oauth-personal',
      })),
    );
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(createdProviderId));
  });

  it('finishes only on a connected standalone Google provider', async () => {
    const base = makeEngineView('available');
    const standalone = (suffix: string, name: string) => ({
      ...base, key: base.key + '~' + suffix, providerId: base.providerId + '~' + suffix, name, accountProviderOf: base.key,
    });
    const unavailable = standalone('ab12cd34', 'Personal Gemini');
    const work = standalone('ef56ab78', 'Work Gemini');
    let workStatus = 'unavailable';
    let publish: ((event: { providerId: string }) => void) | undefined;
    const command = vi.fn(async ({ providerId }: { providerId: string }) => ({
      providerId,
      accounts: providerId === base.providerId ? [] : [{
        id: 'account-2', status: providerId === work.providerId ? workStatus : 'signed-out',
      }],
    }));
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: [makeInstalledAntigravity()] }), onChanged: () => () => {} },
      subscriptionAccounts: { command, onChanged: (handler: typeof publish) => { publish = handler; return () => {}; } },
    });
    Object.assign(window.electronAPI.maker, {
      listPluginEngines: vi.fn().mockResolvedValue([base, unavailable, work]),
      refreshPluginEngines: vi.fn().mockResolvedValue(undefined),
      onPluginEnginesChanged: vi.fn(() => () => {}),
    });
    const onDone = vi.fn();
    render(<AddProviderWizard
      providers={[]}
      entry={{ kind: 'google-gemini-subscription' }}
      onOpenCustomForm={vi.fn()}
      onClose={vi.fn()}
      onDone={onDone}
      showOfficialModelPlugins
    />);
    expect(await screen.findByRole('button', {
      name: 'settings.providers.wizard.googleGeminiSubscription.signInWithGoogle',
    })).toBeTruthy();
    expect(screen.queryByTestId('google-gemini-connected-accounts')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.providers.wizard.finish' })).toBeNull();
    workStatus = 'ready';
    expect(publish).toBeDefined();
    publish?.({ providerId: work.providerId });
    const connected = await screen.findByTestId('google-gemini-connected-accounts');
    expect(within(connected).getByText('Work Gemini')).toBeTruthy();
    expect(within(connected).queryByText('Personal Gemini')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.finish' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(work.providerId));
  });
});
