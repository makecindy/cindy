// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, resolvePiModelRoute, unifiedModelEntries, type CustomProviderConfig, type ProviderPreset, type ModelRegistry } from '@cindy/model-providers';
import { customProviderModelConfigFromCatalogModel, providerViewToCustomProviderConfig } from '@/lib/customProviders';
import { toast } from '@/lib/toast';

import codexPackage from '../../../../../../../tools/codex-package/latest.json';
import { ProviderConnectionDialog } from '../ProviderConnectionDialog';
import { AddProviderWizard } from '../AddProviderWizard';
import { fetchProviderModels as fetchModelsThroughMain } from '../../../../main/maker-host/provider-model-fetch';
import { buildPiNativeProvidersFromConfigs } from '../../../../main/maker-host/pi-native-catalog';

const customProviderMocks = vi.hoisted(() => ({
  readCustomProviderKey: vi.fn(),
  createCustomProvider: vi.fn(),
  updateCustomProvider: vi.fn(),
}));

vi.mock('@/lib/customProviders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/customProviders')>()),
  readCustomProviderKey: customProviderMocks.readCustomProviderKey,
  createCustomProvider: customProviderMocks.createCustomProvider,
  updateCustomProvider: customProviderMocks.updateCustomProvider,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { count?: number; model?: string }) => {
      if (key === 'settings.providers.custom.fetch.selectedCount' || key === 'settings.providers.custom.fetch.availableCount') {
        return `${key}:${values?.count}`;
      }
      if (key === 'settings.providers.custom.test.model') return `${key}:${(values as { model?: string } | undefined)?.model}`;
      if (key === 'settings.providers.custom.imageGenerationReload.interrupt') {
        return '保存并停止';
      }
      if (key === 'settings.providers.custom.imageGenerationReload.cancel') return '取消';
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

beforeEach(() => {
  customProviderMocks.readCustomProviderKey.mockReset();
  customProviderMocks.createCustomProvider.mockReset().mockResolvedValue({ ok: true });
  customProviderMocks.updateCustomProvider.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        listProviderPresets: vi.fn(async () => ({ presets: [] })),
        testProviderConnection: vi.fn(async () => ({ ok: true, latencyMs: 1 })),
      },
    },
  });
});

afterEach(cleanup);

it.each([
  ['claude-code', undefined, 'https://new.example.test/v1'],
  ['pi', 'https://old.example.test/v1/models?client_version=0.147.0', 'https://old.example.test/team/v1'],
  ['codex', 'https://old.example.test/v1/models?client_version=0.147.0', 'https://new.example.test/v1'],
] as const)('discovers the Sub2API manifest after editing the %s endpoint', async (agent, modelsUrl, newBase) => {
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'sub2api')!;
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  customProviderMocks.readCustomProviderKey.mockResolvedValue('old-test-key');
  const transport = vi.fn<typeof fetch>(async url => {
    const current = String(url) === `${newBase}/models?client_version=${codexPackage.version}`;
    return new Response(JSON.stringify({ data: [{ id: current ? 'new-model' : 'old-model' }] }));
  });
  window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
  render(<ProviderConnectionDialog initial={{ id: 'edited-sub2api', name: 'Sub2API', runtimes: {
    [agent]: { ...preset.runtimes[agent]!, modelsUrl, catalogPresetId: preset.id, baseUrl: 'https://old.example.test/v1' },
  } }} focusAgent={agent} onClose={vi.fn()} onSaved={vi.fn()} />);
  await waitForInitialDialogFocus();
  fireEvent.change(screen.getByDisplayValue('https://old.example.test/v1'), { target: { value: newBase } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
  await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
  expect(screen.getAllByText('new-model').length).toBeGreaterThan(0);
  expect(transport).toHaveBeenCalledOnce();
  expect(new Headers(transport.mock.calls[0][1]?.headers).has('authorization')).toBe(false);
  expect(vi.mocked(window.electronAPI.maker.fetchProviderModels).mock.calls[0][0].savedProviderId).toBeUndefined();
  for (const box of screen.getAllByRole('checkbox')) {
    if (!(box as HTMLInputElement).checked) fireEvent.click(box);
  }
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes[agent];
  expect(saved.baseUrl).toBe(newBase);
  expect(saved.catalogPresetId).toBe('sub2api');
  expect(saved.modelsUrl).toBeUndefined();
});

it.each([false, true])('preserves the saved Messages opt-in only on the original route (replace endpoint: %s)', async replaceEndpoint => {
  const provider = buildUserProvider({ id: 'messages', name: 'Messages', auth: { method: 'none' },
    runtimes: { 'claude-code': { baseUrl: 'http://127.0.0.1:4000', models: [{ id: 'chat', name: 'Chat' }], supportsDeferredTools: true } },
  });
  const initial = providerViewToCustomProviderConfig({ ...provider, connected: true });
  render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  fireEvent.change(screen.getByDisplayValue('Messages'), { target: { value: 'Renamed' } });
  if (replaceEndpoint) fireEvent.change(screen.getByDisplayValue('http://127.0.0.1:4000'), { target: { value: 'http://127.0.0.1:4001' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  const [saved] = customProviderMocks.updateCustomProvider.mock.calls[0]!;
  expect(saved.name).toBe('Renamed');
  expect(saved.runtimes['claude-code'].baseUrl).toBe(replaceEndpoint ? 'http://127.0.0.1:4001' : 'http://127.0.0.1:4000');
  expect(buildUserProvider(saved).routing['claude-code']?.supportsDeferredTools).toBe(replaceEndpoint ? undefined : true);
});

it('offers manual entry when the Vertex publisher list rejects the saved key', async () => {
  const baseUrl = 'https://aiplatform.eu.rep.googleapis.com';
  const modelsUrl = baseUrl + '/v1beta1/publishers/google/models';
  const initial: CustomProviderConfig = { id: 'vertex', name: 'Vertex', runtimes: {
    pi: { baseUrl, modelsUrl, wireProtocol: 'google-generative-ai', models: [{ id: 'gemini-pro', name: 'Gemini' }] },
  } };
  customProviderMocks.readCustomProviderKey.mockResolvedValue('test-key');
  const transport = vi.fn<typeof fetch>(async () => new Response('Unauthorized', { status: 401 }));
  window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
  const shown = vi.spyOn(toast, 'error');
  try {
    render(<ProviderConnectionDialog initial={initial} focusAgent="pi" onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitForInitialDialogFocus();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' })); });
    expect(transport.mock.calls[0][0]).toBe(modelsUrl);
    expect(shown).toHaveBeenCalledWith('settings.providers.models.vertexCatalogUnavailable');
  } finally {
    shown.mockRestore();
  }
});

it('keeps explicit Pi APIs while refreshing an existing Vertex connection', async () => {
  const baseUrl = 'https://aiplatform.eu.rep.googleapis.com';
  const initial: CustomProviderConfig = { id: 'vertex-refresh', name: 'Vertex', runtimes: { pi: {
    baseUrl, wireProtocol: 'google-generative-ai', models: [
      { id: 'gemini-explicit', name: 'Explicit', piApi: 'google-generative-ai' },
    ],
  } } };
  customProviderMocks.readCustomProviderKey.mockResolvedValue('fixture');
  const transport = vi.fn<typeof fetch>(async () => Response.json({ publisherModels: [
    { name: 'publishers/google/models/gemini-explicit' },
    { name: 'publishers/google/models/gemini-new' },
  ] }));
  window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
  render(<ProviderConnectionDialog initial={initial} focusAgent="pi" onClose={vi.fn()} onSaved={vi.fn()} />);
  await waitForInitialDialogFocus();
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
  const picker = await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
  for (const checkbox of within(picker).getAllByRole('checkbox')) {
    if (!(checkbox as HTMLInputElement).checked) fireEvent.click(checkbox);
  }
  fireEvent.click(within(picker).getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  const saved = JSON.parse(JSON.stringify(customProviderMocks.updateCustomProvider.mock.calls[0][0])) as CustomProviderConfig;
  const provider = buildPiNativeProvidersFromConfigs([saved], () => 'fixture').providers[0];
  const effectiveApi = (id: string) => provider.models.find(model => model.id === id)?.api ?? provider.api;
  expect(effectiveApi('gemini-explicit')).toBe('google-generative-ai');
  expect(effectiveApi('gemini-new')).toBe('google-vertex');
});

it('refreshes only the selected Token Rhythm runtime using that runtime stored key', async () => {
  const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'tokenrhythm')!;
  const initial: CustomProviderConfig = { id: 'tokenrhythm-saved-test', name: 'Token Rhythm', runtimes: structuredClone(preset.runtimes) };
  customProviderMocks.readCustomProviderKey.mockImplementation(async (_id, agent) => `fake-${agent}-key`);
  const transport = vi.fn<typeof fetch>(async () => new Response('{"data":[{"id":"future-account-model"}]}'));
  window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
  render(<ProviderConnectionDialog initial={initial} onClose={vi.fn()} onSaved={vi.fn()} />);
  await waitForInitialDialogFocus();
  fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
  await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
  expect(transport).toHaveBeenCalledOnce();
  expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex', apiKey: 'fake-codex-key', savedProviderId: initial.id }));
  expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer fake-codex-key');
});

async function selectDiscoveredModels() {
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
  await act(async () => {});
  for (const checkbox of screen.getAllByRole('checkbox')) {
    if (!(checkbox as HTMLInputElement).checked) fireEvent.click(checkbox);
  }
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
  await act(async () => {});
}


describe('BYOK speech catalog settings', () => {
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterAll(() => { HTMLElement.prototype.scrollIntoView = originalScrollIntoView; });
  function speechConnection(models: NonNullable<CustomProviderConfig['runtimes']['codex']>['models']): CustomProviderConfig {
    return { id: 'speech-only', name: 'Speech account', runtimes: {
      codex: { baseUrl: 'https://speech.example.test/v1', wireProtocol: 'openai-chat', models },
    } };
  }
  const activeSpeechRegistry: ModelRegistry = { schemaVersion: 5, updatedAt: '2026-10-12T06:00:00.000Z',
    baseModels: [{ id: 'new-server-voice', aliases: [], defaults: { mode: 'audio_speech' } }], models: [],
  };

  it.each([false, true])('keeps active-only speech models out of chat tests with edited key: %s', async (editKey) => {
    const provider = buildUserProvider(speechConnection([{ id: 'new-server-voice', name: 'Voice' }]), { modelRegistry: activeSpeechRegistry });
    const initial = speechConnection(provider.models.codex!.map(model => customProviderModelConfigFromCatalogModel(model, 'codex')));
    customProviderMocks.readCustomProviderKey.mockResolvedValue('old-secret');
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} catalogModels={provider.models} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    if (editKey) {
      const key = screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyEditPlaceholder');
      await user.clear(key);
      await user.type(key, 'new-secret');
    }
    expect(screen.queryByRole('button', { name: 'settings.providers.custom.test.button' })).toBeNull();
    expect(screen.getByText('settings.providers.connection.mediaOnlyTestHint')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes.codex.models).toEqual(initial.runtimes.codex!.models);
    expect(window.electronAPI.maker.testProviderConnection).not.toHaveBeenCalled();
  });

  it.each(['saved', 'adhoc'] as const)('uses the chat member in a mixed active catalog for %s probes', async (kind) => {
    const initial = speechConnection([{ id: 'new-server-voice', name: 'Voice' }, { id: 'private-chat', name: 'Chat' }]);
    const provider = buildUserProvider(initial, { modelRegistry: activeSpeechRegistry });
    customProviderMocks.readCustomProviderKey.mockResolvedValue('old-secret');
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} catalogModels={provider.models} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    if (kind === 'adhoc') {
      const key = screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyEditPlaceholder');
      await user.clear(key);
      await user.type(key, 'new-secret');
    }
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledWith(kind === 'saved'
      ? { kind: 'saved', providerId: initial.id, agent: 'codex' }
      : { kind: 'adhoc', spec: expect.objectContaining({ modelId: 'private-chat', apiKey: 'new-secret' }) });
  });

  it('discards an in-flight chat result when the active catalog identifies its model as speech', async () => {
    const initial = speechConnection([{ id: 'new-server-voice', name: 'Voice' }]);
    const provider = buildUserProvider(initial, { modelRegistry: activeSpeechRegistry });
    let finish!: (result: { ok: true; latencyMs: number }) => void;
    window.electronAPI.maker.testProviderConnection = vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    customProviderMocks.readCustomProviderKey.mockResolvedValue('old-secret');
    const user = userEvent.setup();
    const props = { initial, onSaved: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<ProviderConnectionDialog {...props} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await act(async () => { rerender(<ProviderConnectionDialog {...props} catalogModels={provider.models} />); });
    await act(async () => { finish({ ok: true, latencyMs: 1 }); });
    expect(screen.queryByRole('button', { name: 'settings.providers.custom.test.button' })).toBeNull();
    await act(async () => { rerender(<ProviderConnectionDialog {...props} />); });
    expect(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }).hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText('settings.providers.custom.test.ok')).toBeNull();
  });

  it('manually marks an unknown model as speech and preserves that choice and its protocol through refresh and save', async () => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    window.electronAPI.maker.fetchProviderModels = vi.fn().mockResolvedValue({ ok: true, models: [
      { id: 'private-voice', name: 'Upstream name', discoveredMetadata: { mode: 'chat', nativeApi: 'openai-responses' } },
    ] });
    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={speechConnection([
      { id: 'private-voice', name: 'My Voice', nativeApi: 'openai-audio-speech', defaultEnabled: false },
    ])} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    await user.type(screen.getByLabelText('settings.providers.connection.manualModel'), 'private-voice');
    screen.getByRole('combobox', { name: 'settings.providers.custom.fields.modelType' }).focus();
    await user.keyboard('{ArrowDown}');
    await user.click(screen.getByRole('option', { name: 'newChat.modelSelector.category.tts' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.queryByRole('button', { name: 'settings.providers.custom.test.button' })).toBeNull();
    expect(screen.getByText('settings.providers.connection.mediaOnlyTestHint')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' });
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes.codex.models).toEqual([
      expect.objectContaining({ id: 'private-voice', name: 'My Voice', mode: 'audio_speech',
        nativeApi: 'openai-audio-speech', defaultEnabled: false,
        discoveredMetadata: { mode: 'chat', nativeApi: 'openai-responses' } }),
    ]);
    expect(window.electronAPI.maker.testProviderConnection).not.toHaveBeenCalled();
  });

  it('imports speech metadata into a connection with no chat models, without claiming an inference test', async () => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    window.electronAPI.maker.fetchProviderModels = vi.fn().mockResolvedValue({ ok: true, models: [
      { id: 'gpt-4o-mini-tts', name: 'Speech', discoveredMetadata: { mode: 'audio_speech', nativeApi: 'openai-audio-speech' } },
    ] });
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={speechConnection([
      { id: 'gpt-4o-mini-tts', name: 'Speech' },
    ])} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'settings.providers.custom.test.button' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' });
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const model = customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes.codex.models[0];
    expect(model.mode).toBeUndefined();
    expect(model.discoveredMetadata).toMatchObject({ mode: 'audio_speech', nativeApi: 'openai-audio-speech' });
    expect(window.electronAPI.maker.testProviderConnection).not.toHaveBeenCalled();
    expect(screen.queryByText('settings.providers.custom.test.ok')).toBeNull();
  });

  it('restores inherited model type without dropping other user settings', async () => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={speechConnection([
      { id: 'private-model', name: 'My model', mode: 'audio_speech', defaultEnabled: false,
        discoveredMetadata: { mode: 'chat' } },
    ])} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    await user.type(screen.getByLabelText('settings.providers.connection.manualModel'), 'private-model');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.getByRole('button', { name: 'settings.providers.custom.test.button' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const model = customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes.codex.models[0];
    expect(model.mode).toBeUndefined();
    expect(model).toMatchObject({ name: 'My model', defaultEnabled: false, discoveredMetadata: { mode: 'chat' } });
  });

  it('explicitly marks a manually added model as a System One decision model', async () => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    const user = userEvent.setup();
    const initial: CustomProviderConfig = { id: 'decision-connection', name: 'Decision connection', auth: { method: 'none' },
      runtimes: { codex: { baseUrl: 'http://127.0.0.1:18743/v1', wireProtocol: 'openai-responses', models: [] } } };
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    await user.type(screen.getByLabelText('settings.providers.connection.manualModel'), 'system-one-local');
    screen.getByRole('combobox', { name: 'settings.providers.custom.fields.modelType' }).focus();
    await user.keyboard('{ArrowDown}');
    await user.click(screen.getByRole('option', { name: 'newChat.modelSelector.category.decision' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.codex!.models).toEqual([
      expect.objectContaining({ id: 'system-one-local', mode: 'evaluation', nativeApi: 'typesafe-system-one' }),
    ]);
  });
});

it('retains standalone Images on edit and saves only the selected runtime when toggled off', async () => {
  const initial: CustomProviderConfig = {
    id: 'images', name: 'Images', auth: { method: 'apiKey' },
    runtimes: { pi: {
      baseUrl: 'https://images.example.test/v1', wireProtocol: 'openai-chat',
      imageApi: 'openai-images',
      models: [{ id: 'gpt-image-2', name: 'Image', mode: 'image_generation' }],
    } },
  };
  customProviderMocks.readCustomProviderKey.mockResolvedValue('invalid-test-key');
  const user = userEvent.setup();
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  const checkbox = screen.getByLabelText('settings.providers.custom.fields.openaiImages');
  expect((checkbox as HTMLInputElement).checked).toBe(true);
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(customProviderMocks.updateCustomProvider.mock.calls[0]?.[0].runtimes.pi).toMatchObject({
    imageApi: 'openai-images',
  });
  cleanup();
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  await user.click(screen.getByLabelText('settings.providers.custom.fields.openaiImages'));
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(2));
  expect(customProviderMocks.updateCustomProvider.mock.calls[1]?.[0].runtimes.pi.imageApi).toBeUndefined();
  expect(initial.runtimes.pi?.imageApi).toBe('openai-images');
});
it('retains standalone Videos on edit and saves only the selected runtime when toggled off', async () => {
  const initial: CustomProviderConfig = {
    id: 'images', name: 'Images', auth: { method: 'apiKey' },
    runtimes: { pi: {
      baseUrl: 'https://images.example.test/v1', wireProtocol: 'openai-chat',
      videoApi: 'xai-videos',
      models: [{ id: 'private-video', name: 'Video', mode: 'video_generation' }],
    } },
  };
  customProviderMocks.readCustomProviderKey.mockResolvedValue('invalid-test-key');
  const user = userEvent.setup();
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  const checkbox = screen.getByLabelText('settings.providers.custom.fields.xaiVideos');
  expect((checkbox as HTMLInputElement).checked).toBe(true);
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(customProviderMocks.updateCustomProvider.mock.calls[0]?.[0].runtimes.pi).toMatchObject({
    videoApi: 'xai-videos',
  });
  cleanup();
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  await user.click(screen.getByLabelText('settings.providers.custom.fields.xaiVideos'));
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(2));
  expect(customProviderMocks.updateCustomProvider.mock.calls[1]?.[0].runtimes.pi.videoApi).toBeUndefined();
  expect(initial.runtimes.pi?.videoApi).toBe('xai-videos');
});

async function waitForInitialDialogFocus(): Promise<void> {
  const nameInput = screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder');
  await waitFor(() => expect(document.activeElement).toBe(nameInput));
}

it('selects one Images owner while preserving other runtime endpoints, models and credentials', async () => {
  const initial: CustomProviderConfig = {
    id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://pi.example.test/v1', models: [{ id: 'image', name: 'Image' }] },
      codex: { baseUrl: 'https://codex.example.test/v1', imageApi: 'openai-images', models: [{ id: 'image', name: 'Image' }] },
    },
  };
  customProviderMocks.readCustomProviderKey.mockResolvedValue('invalid-test-key');
  const user = userEvent.setup();
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  await user.click(screen.getByLabelText('settings.providers.custom.fields.openaiImages'));
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  const [config, keys] = customProviderMocks.updateCustomProvider.mock.calls[0]!;
  expect(config.runtimes.pi.imageApi).toBe('openai-images');
  expect(config.runtimes.codex.imageApi).toBeUndefined();
  expect(config.runtimes.codex.baseUrl).toBe(initial.runtimes.codex!.baseUrl);
  expect(config.runtimes.codex.models).toEqual(initial.runtimes.codex!.models);
  expect(keys).toEqual({});
  expect(initial.runtimes.codex!.imageApi).toBe('openai-images');
});

function modelRoutedCodexProvider(): CustomProviderConfig {
  return {
    id: 'glm-coding-plan',
    name: 'GLM Coding Plan',
    auth: { method: 'apiKey' },
    runtimes: {
      codex: {
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        wireProtocol: 'openai-chat',
        requestPath: '/chat/completions',
        models: [
          {
            id: 'glm-5.3',
            name: 'GLM-5.3',
            route: {
              baseUrl: 'https://open.bigmodel.cn/api/v1',
              wireProtocol: 'openai-responses',
              requestPath: '/responses',
            },
          },
        ],
      },
    },
  };
}

function imageGenerationFromModelRouteProvider(): CustomProviderConfig {
  return {
    id: 'model-route-images',
    name: 'Model route images',
    auth: { method: 'apiKey' },
    runtimes: {
      codex: {
        baseUrl: 'https://chat.example.test/v1',
        wireProtocol: 'openai-chat',
        requestPath: '/chat/completions',
        supportsImageGeneration: true,
        models: [
          {
            id: 'routed-model',
            name: 'Routed Model',
            route: {
              baseUrl: 'https://responses.example.test/v1',
              wireProtocol: 'openai-responses',
              requestPath: '/responses',
            },
          },
        ],
      },
    },
  };
}

async function renderImageGenerationHelp() {
  const initial: CustomProviderConfig = {
    id: 'image-help-provider',
    name: 'Image help provider',
    auth: { method: 'apiKey' },
    runtimes: {
      codex: {
        baseUrl: 'https://images.example.test/v1',
        models: [{ id: 'responses-model', name: 'Responses Model' }],
        supportsImageGeneration: true,
      },
    },
  };
  customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
  const user = userEvent.setup();
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
  await waitForInitialDialogFocus();
  const advanced = screen.getByRole('button', {
    name: 'settings.providers.custom.fields.runtimeAdvanced',
  });
  await user.click(advanced);
  const help = screen.getByRole('button', {
    name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
  });
  return { advanced, help, user };
}

async function renderImageGenerationReloadConfirmation(onSaved = vi.fn(), onClose = vi.fn()) {
  const initial: CustomProviderConfig = {
    id: 'reload-image-provider',
    name: 'Reload image provider',
    auth: { method: 'apiKey' },
    runtimes: {
      codex: {
        baseUrl: 'https://images.example.test/v1',
        models: [{ id: 'responses-model', name: 'Responses model' }],
      },
    },
  };
  customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
  customProviderMocks.updateCustomProvider.mockResolvedValueOnce({
    ok: false,
    confirmationRequired: 'codex-image-generation-reload',
    busyCount: 3,
  });
  const user = userEvent.setup();
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={onSaved} onClose={onClose} />);
  await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
  await user.click(
    screen.getByRole('button', { name: 'settings.providers.custom.fields.runtimeAdvanced' }),
  );
  await user.click(
    screen.getByRole('checkbox', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGeneration',
    }),
  );
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  const confirmation = await screen.findByRole('dialog', {
    name: 'settings.providers.custom.imageGenerationReload.title',
  });
  return { confirmation, onClose, onSaved, user };
}

async function renderNewImageGenerationReloadConfirmation(onSaved = vi.fn(), onClose = vi.fn()) {
  customProviderMocks.createCustomProvider.mockResolvedValueOnce({
    ok: false,
    confirmationRequired: 'codex-image-generation-reload',
    busyCount: 3,
  });
  const user = userEvent.setup();
  renderExpandedConnection(<ProviderConnectionDialog onSaved={onSaved} onClose={onClose} />);
  fireEvent.change(
    screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'),
    { target: { value: 'New image provider' } },
  );
  await user.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
  fireEvent.change(
    screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'),
    { target: { value: 'https://images.example.test/v1' } },
  );
  fireEvent.change(screen.getByLabelText('settings.providers.connection.manualModel'), {
    target: { value: 'responses-model' },
  });
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
  await user.click(
    screen.getByRole('button', { name: 'settings.providers.custom.fields.runtimeAdvanced' }),
  );
  await user.click(
    screen.getByRole('checkbox', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGeneration',
    }),
  );
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  const confirmation = await screen.findByRole('dialog', {
    name: 'settings.providers.custom.imageGenerationReload.title',
  });
  return { confirmation, onClose, onSaved, user };
}

describe('ProviderConnectionDialog accessibility', () => {
  it.each(['pi', 'codex', 'claude-code'] as const)(
    'preserves unspecified %s reasoning levels when refreshing an OpenAI-compatible connection', async agent => {
      const id = 'gpt-6.3-astra';
      const initial: CustomProviderConfig = {
        id: 'reasoning-relay', name: 'Reasoning relay', auth: { method: 'none' },
        runtimes: { [agent]: {
          baseUrl: 'http://127.0.0.1:4000/v1', wireProtocol: 'openai-chat',
          models: [
            { id, name: 'Astra', reasoning: true },
            { id: 'relay-chat', name: 'Relay', reasoning: true },
            { id: 'explicit-empty', name: 'Fixed', reasoning: true, reasoningEfforts: [] },
            { id: 'disabled', name: 'Disabled', reasoning: false },
          ],
        } },
      };
      const project = (config: CustomProviderConfig) => buildUserProvider(config, BUNDLED_CATALOG).models[agent]!;
      const baseline = project(initial).find(model => model.id === id)!;
      expect(baseline.efforts).toContain('high');
      const transport = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [
        { id }, { id: 'relay-chat', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      ] })));
      window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
      render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
      await waitForInitialDialogFocus();
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
      await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
      const [saved] = customProviderMocks.updateCustomProvider.mock.calls[0] as [CustomProviderConfig];
      const models = project(saved);
      expect(models.find(model => model.id === id)).toMatchObject({
        efforts: baseline.efforts, defaultEffort: baseline.defaultEffort,
      });
      expect(models.find(model => model.id === 'relay-chat')?.efforts).toEqual(['low', 'high']);
      for (const model of initial.runtimes[agent]!.models) {
        const persisted = saved.runtimes[agent]!.models.find(row => row.id === model.id)!;
        expect(persisted.reasoning).toBe(model.reasoning);
        expect(persisted.reasoningEfforts).toEqual(model.reasoningEfforts);
      }
    },
  );

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'preserves existing %s configuration when saving unchanged or renaming', async agent => {
      const initial: CustomProviderConfig = {
        id: 'existing-connection', name: 'Existing connection',
        runtimes: { [agent]: {
          baseUrl: 'https://existing.example.test/v1', wireProtocol: 'openai-chat',
          modelsUrl: 'https://existing.example.test/catalog',
          headers: { 'x-custom-option': 'existing-option' },
          ...(agent === 'pi' ? { piCatalogProviderId: 'openai' } : {}),
          ...(agent === 'codex' ? { supportsImageGeneration: true } : {}),
          models: [{ id: 'custom-chat', name: 'User chosen name', contextWindow: 64000,
            api: 'openai-responses', mode: 'chat',
            modalities: { input: ['text', 'image'], output: ['text'] },
            officialDocs: 'https://existing.example.test/docs',
            discoveredMetadata: { contextWindow: 128000, supportsImageInput: true },
            discoveredCost: { input: 2, output: 8, cacheRead: 0.2 },
            defaultEnabled: false, supportsImageInput: false, reasoning: true,
            reasoningEfforts: ['low', 'high'], reasoningDefaultEffort: 'high', nameExplicit: true,
            ...(agent === 'pi' ? { piApi: 'openai-responses' } : {}),
            route: { baseUrl: 'https://existing.example.test/independent?version=1',
              wireProtocol: 'openai-responses', requestPath: '/responses' } },
          { id: 'inherited-model', name: 'Inherited model' },
          { id: 'inherited-reasoning', name: 'Inherited levels', reasoning: true }],
        } },
      };
      const before = structuredClone(initial);
      customProviderMocks.readCustomProviderKey.mockResolvedValue('qa-invalid-saved-key');
      customProviderMocks.updateCustomProvider.mockRejectedValueOnce(new Error('Save failed'));
      const user = userEvent.setup();
      render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
      await waitForInitialDialogFocus();
      await screen.findByText('settings.providers.custom.fields.apiKeySaved');
      await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
      await waitFor(() => expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledWith({
        kind: 'saved', providerId: initial.id, agent,
      }));
      await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
      const nameInput = screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder');
      await user.clear(nameInput);
      await user.type(nameInput, 'Renamed connection');
      await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(2));
      for (const [config, keys] of customProviderMocks.updateCustomProvider.mock.calls) {
        expect(config.runtimes).toEqual(initial.runtimes);
        expect(keys).toEqual({});
        expect(JSON.stringify(config)).not.toContain('modelRouteBaseUrl');
      }
      expect(customProviderMocks.updateCustomProvider.mock.calls[1][0].name).toBe('Renamed connection');
      expect(initial).toEqual(before);
    },
  );

  it.each(['claude', 'codex'] as const)('preserves existing native %s configuration when renaming', async native => {
    const initial: CustomProviderConfig = {
      id: 'existing-native', name: 'Existing native', auth: { method: 'oauth', native },
      runtimes: native === 'claude'
        ? { 'claude-code': { baseUrl: 'https://api.anthropic.com', models: [] } }
        : { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [] } },
    };
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    const nameInput = screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder');
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed native');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledWith(
      { ...initial, name: 'Renamed native' }, {},
    ));
  });

  it('leaves existing configuration untouched when an endpoint edit is cancelled', async () => {
    const initial = modelRoutedCodexProvider();
    const before = structuredClone(initial);
    const onClose = vi.fn();
    customProviderMocks.readCustomProviderKey.mockResolvedValue('qa-invalid-saved-key');
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={onClose} />);
    await waitForInitialDialogFocus();
    expect(customProviderMocks.updateCustomProvider).not.toHaveBeenCalled();
    await user.clear(screen.getByLabelText('settings.providers.custom.fields.baseUrl'));
    await user.type(screen.getByLabelText('settings.providers.custom.fields.baseUrl'), 'http://127.0.0.1:8000/v2');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(customProviderMocks.updateCustomProvider).not.toHaveBeenCalled();
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
    expect(initial).toEqual(before);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'rebases saved %s model routes for both testing and saving an edited HTTP endpoint', async agent => {
      const initial: CustomProviderConfig = {
        id: 'edited-endpoint', name: 'Edited endpoint', auth: { method: 'apiKey' },
        runtimes: { [agent]: {
          baseUrl: 'https://old.example.test/v1', wireProtocol: 'openai-chat',
          models: [{ id: 'test-model', name: 'Test Model',
            route: { baseUrl: 'https://old.example.test/v1', wireProtocol: 'openai-chat' } },
          { id: 'special-model', name: 'Special Model',
            route: { baseUrl: 'https://old.example.test/special', wireProtocol: 'anthropic-messages', requestPath: '/messages' } }],
        } },
      };
      customProviderMocks.readCustomProviderKey.mockResolvedValue('old-key');
      const user = userEvent.setup();
      render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
      await waitForInitialDialogFocus();
      await screen.findByText('settings.providers.custom.fields.apiKeySaved');
      const baseUrl = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
      await user.clear(baseUrl);
      await user.type(baseUrl, 'http://127.0.0.1:8000/v2');
      await user.type(screen.getByLabelText('settings.providers.custom.fields.apiKey'), 'new-key');
      await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
      await waitFor(() => expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledWith({
        kind: 'adhoc', spec: expect.objectContaining({ agent, baseUrl: 'http://127.0.0.1:8000/v2',
          wireProtocol: 'openai-chat', apiKey: 'new-key' }),
      }));
      await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
      const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes[agent];
      expect(saved.baseUrl).toBe('http://127.0.0.1:8000/v2');
      expect(saved.models[0].route).toEqual({ baseUrl: saved.baseUrl, wireProtocol: 'openai-chat' });
      expect(saved.models[1].route).toEqual({ baseUrl: 'http://127.0.0.1:8000/special',
        wireProtocol: 'anthropic-messages', requestPath: '/messages' });
      expect(initial.runtimes[agent]!.models[0].route!.baseUrl).toBe('https://old.example.test/v1');
    },
  );

  it('preserves original model routes after clearing, editing and reverting the endpoint', async () => {
    const initial = modelRoutedCodexProvider();
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    const baseUrl = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
    await user.clear(baseUrl);
    await user.type(baseUrl, 'http://127.0.0.1:8000/v2');
    await user.clear(baseUrl);
    await user.type(baseUrl, initial.runtimes.codex!.baseUrl);
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes.codex.models[0].route)
      .toEqual(initial.runtimes.codex!.models[0].route);
  });

  it.each([
    { targetBase: undefined, nextSource: 'http://127.0.0.1:8000/v2' },
    { targetBase: 'https://other.example.test/v1', nextSource: 'http://127.0.0.1:8000/v2' },
    { targetBase: 'https://old.example.test/special', nextSource: 'https://old.example.test/v2' },
  ])('keeps route provenance when filling Codex ($targetBase) after editing Pi', async ({ targetBase, nextSource }) => {
    customProviderMocks.updateCustomProvider.mockRejectedValueOnce(new Error('Save failed'));
    const initial: CustomProviderConfig = {
      id: 'runtime-fill-route', name: 'Runtime fill route', auth: { method: 'apiKey' },
      runtimes: {
        pi: { baseUrl: 'https://old.example.test/v1', wireProtocol: 'openai-chat', models: [
          { id: 'chat', name: 'Chat', route: { baseUrl: 'https://old.example.test/v1', wireProtocol: 'openai-chat' } },
          { id: 'special', name: 'Special', route: { baseUrl: 'https://old.example.test/special', wireProtocol: 'anthropic-messages' } },
        ] },
        ...(targetBase ? { codex: { baseUrl: targetBase,
          models: [{ id: 'previous', name: 'Previous' }] } } : {}),
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await user.clear(screen.getByLabelText('settings.providers.custom.fields.baseUrl'));
    await user.type(screen.getByLabelText('settings.providers.custom.fields.baseUrl'), nextSource);
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.action' }));
    const overwrite = screen.queryByRole('button', { name: 'settings.providers.custom.runtimeFill.continue' });
    if (overwrite) {
      await user.click(overwrite);
      await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.applyOverwrite' }));
    } else {
      await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.apply' }));
    }
    await user.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const filled = customProviderMocks.updateCustomProvider.mock.calls[0][0];
    for (const agent of ['claude-code', 'codex', 'pi']) {
      expect(filled.runtimes[agent].models[0].route.baseUrl).toBe(nextSource);
      expect(filled.runtimes[agent].models[1].route).toEqual({
        baseUrl: new URL(nextSource).origin + '/special', wireProtocol: 'anthropic-messages',
      });
    }
    const finalBase = 'http://127.0.0.1:9000/v3';
    await user.clear(screen.getByLabelText('settings.providers.custom.fields.baseUrl'));
    await user.type(screen.getByLabelText('settings.providers.custom.fields.baseUrl'), finalBase);
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await waitFor(() => expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledWith({
      kind: 'adhoc', spec: expect.objectContaining({ agent: 'codex', baseUrl: finalBase }),
    }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(2));
    const edited = customProviderMocks.updateCustomProvider.mock.calls[1][0].runtimes.codex;
    expect(edited.models[0].route.baseUrl).toBe(finalBase);
    expect(edited.models[1].route.baseUrl).toBe('http://127.0.0.1:9000/special');
  });


  it.each(['UNKNOWN', 'CERT_ERROR'] as const)('测试连接失败时显示 %s 及主进程返回的被测模型', async code => {
    window.electronAPI.maker.testProviderConnection = vi.fn(async () => ({
      ok: false, code, ...(code === 'CERT_ERROR' ? { decision: 'blocked' as const } : {}),
      latencyMs: 1, modelId: 'probed-by-main',
    }));
    await openFailingTest();
    expect(await screen.findByText('settings.providers.custom.test.model:probed-by-main')).toBeTruthy();
    expect(await screen.findByText('providerError.' + code)).toBeTruthy();
  });

  it('探测抛错(无结果)时 adhoc 请求仍标明发出的模型', async () => {
    const test = vi.fn(async () => { throw new Error('first frame interrupted'); });
    window.electronAPI.maker.testProviderConnection = test;
    await openFailingTest({ editedForm: true });
    expect(await screen.findByText('settings.providers.custom.test.model:chat')).toBeTruthy();
    expect(test).toHaveBeenCalledWith(expect.objectContaining({ kind: 'adhoc' }));
  });

  it('探测抛错(无结果)时 saved 请求不猜测被测模型', async () => {
    const test = vi.fn(async () => { throw new Error('first frame interrupted'); });
    window.electronAPI.maker.testProviderConnection = test;
    await openFailingTest();
    expect(await screen.findByText('providerError.UNKNOWN')).toBeTruthy();
    expect(test).toHaveBeenCalledWith(expect.objectContaining({ kind: 'saved' }));
    expect(screen.queryByText(/settings\.providers\.custom\.test\.model/)).toBeNull();
  });

  it.each([
    ['openai-responses', 'openai-responses', false, 'ENDPOINT_NOT_FOUND', 'settings.providers.custom.test.responsesNotFound'],
    ['openai-responses', 'openai-responses', true, 'ENDPOINT_NOT_FOUND', 'providerError.ENDPOINT_NOT_FOUND'],
    ['openai-chat', 'openai-responses', false, 'ENDPOINT_NOT_FOUND', 'settings.providers.custom.test.responsesNotFound'],
    ['openai-responses', 'openai-chat', false, 'ENDPOINT_NOT_FOUND', 'providerError.ENDPOINT_NOT_FOUND'],
    ['openai-chat', 'openai-chat', false, 'ENDPOINT_NOT_FOUND', 'providerError.ENDPOINT_NOT_FOUND'],
    ['openai-chat', 'openai-responses', false, 'MODEL_NOT_FOUND', 'providerError.MODEL_NOT_FOUND'],
  ] as const)('labels a %s / %s probe with editedForm=%s and code=%s', async (wireProtocol, secondProtocol, editedForm, code, message) => {
    const test = vi.fn(async () => ({ ok: false as const, code, status: 404, latencyMs: 1, modelId: 'other' }));
    window.electronAPI.maker.testProviderConnection = test;
    await openFailingTest({ editedForm, wireProtocol, secondProtocol });
    expect(test).toHaveBeenCalledWith(expect.objectContaining({ kind: editedForm ? 'adhoc' : 'saved' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByText('settings.providers.custom.test.model:other')).toBeTruthy();
  });

  async function openFailingTest(opts: {
    editedForm?: boolean;
    wireProtocol?: 'openai-chat' | 'openai-responses';
    secondProtocol?: 'openai-chat' | 'openai-responses';
  } = {}) {
    const route = { baseUrl: 'https://host.example/v1', wireProtocol: opts.wireProtocol ?? 'openai-chat' };
    const initial: CustomProviderConfig = {
      id: 'test-model-label', name: 'Test model label', auth: { method: 'apiKey' },
      runtimes: { pi: { ...route, models: [
        { id: 'chat', name: 'Chat', route },
        { id: 'other', name: 'Other', route: { ...route, wireProtocol: opts.secondProtocol ?? route.wireProtocol } },
      ] } },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} catalogModels={buildUserProvider(initial).models}
      focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    if (opts.editedForm) {
      fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://edited.example/v1' } });
    }
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
  }

  it('probes the rebased route instead of the saved route after filling only models', async () => {
    const chat = { id: 'chat', name: 'Chat', route: {
      baseUrl: 'https://host.example/v1', wireProtocol: 'openai-chat' as const,
    } };
    const source = { baseUrl: 'https://host.example/v1', wireProtocol: 'openai-chat' as const,
      models: [chat, { id: 'extra', name: 'Extra' }] };
    const initial: CustomProviderConfig = {
      id: 'models-only-fill', name: 'Models only fill', auth: { method: 'apiKey' },
      runtimes: { pi: source, 'claude-code': source,
        codex: { ...source, baseUrl: 'https://host.example/v2', models: [chat] } },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');
    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.action' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.continue' }));
    await user.click(screen.getByRole('checkbox', { name: /settings.providers.custom.runtimeFill.fields.endpointBundle/ }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.applyOverwrite' }));
    await user.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await waitFor(() => expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledWith({
      kind: 'adhoc', spec: expect.objectContaining({ agent: 'codex', baseUrl: 'https://host.example/v2' }),
    }));
    await screen.findByText('settings.providers.custom.test.ok');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes.codex;
    expect(saved.baseUrl).toBe('https://host.example/v2');
    expect(saved.models[0].route.baseUrl).toBe(saved.baseUrl);
    expect(saved.models.map((model: { id: string }) => model.id)).toEqual(['chat', 'extra']);
  });

  it.each(['target-model', 'flux-image-x'])('keeps %s in standard model settings instead of a second editor', async (modelId) => {
    const initial: CustomProviderConfig = {
      id: 'deep-link-provider',
      name: 'Deep Link Provider',
      auth: { method: 'apiKey' },
      runtimes: {
        'claude-code': {
          baseUrl: 'https://claude.example.test',
          models: [{ id: 'claude-model', name: 'Claude Model' }],
        },
        codex: {
          baseUrl: 'https://codex.example.test',
          models: [{ id: modelId, name: 'Target Model' }],
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);

    render(
      <ProviderConnectionDialog
        initial={initial}
        focusAgent="codex"
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    expect(
      screen
        .getByRole('tab', { name: 'settings.providers.custom.protocol.codex' })
        .getAttribute('aria-selected'),
    ).toBe('true');
    expect(screen.queryByRole('textbox', { name: 'settings.providers.custom.fields.modelContextWindowTitle' })).toBeNull();
    expect(screen.getByText('settings.providers.custom.fetch.selectedCount:1')).toBeTruthy();
  });

  it('cancels a pending manual create without discarding the Provider draft', async () => {
    const { confirmation, onClose, onSaved, user } =
      await renderNewImageGenerationReloadConfirmation();

    expect(within(confirmation).getByRole('button', { name: '保存并停止' })).toBeTruthy();
    await user.click(within(confirmation).getByRole('button', { name: '取消' }));

    expect(
      screen.queryByRole('dialog', {
        name: 'settings.providers.custom.imageGenerationReload.title',
      }),
    ).toBeNull();
    expect(
      screen.getByRole('dialog', { name: 'settings.providers.custom.dialog.createTitle' }),
    ).toBeTruthy();
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks before manually creating an image Provider and ignores outside clicks', async () => {
    const { confirmation, onClose, onSaved, user } =
      await renderNewImageGenerationReloadConfirmation();
    const pendingId = customProviderMocks.createCustomProvider.mock.calls[0]?.[0].id;
    expect(pendingId).toBeTruthy();
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: pendingId }),
      {},
      { source: 'manual-settings' },
    );

    await user.click(
      within(confirmation).getByRole('button', {
        name: 'settings.providers.custom.imageGenerationReload.close',
      }),
    );
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();

    customProviderMocks.createCustomProvider.mockResolvedValueOnce({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 2,
    });
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await screen.findByRole('dialog', {
      name: 'settings.providers.custom.imageGenerationReload.title',
    });
    await user.keyboard('{Escape}');
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledTimes(2);

    customProviderMocks.createCustomProvider.mockResolvedValueOnce({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 1,
    });
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    const outsideConfirmation = await screen.findByRole('dialog', {
      name: 'settings.providers.custom.imageGenerationReload.title',
    });
    const overlay = outsideConfirmation.previousElementSibling;
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.click(overlay!);
    expect(
      screen.getByRole('dialog', {
        name: 'settings.providers.custom.imageGenerationReload.title',
      }),
    ).toBeTruthy();
    await user.click(within(outsideConfirmation).getByRole('button', { name: '取消' }));
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledTimes(3);
    expect(customProviderMocks.createCustomProvider.mock.calls.map((call) => call[0].id)).toEqual([
      pendingId,
      pendingId,
      pendingId,
    ]);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('creates once after interruption is confirmed', async () => {
    const onSaved = vi.fn();
    const { confirmation, user } = await renderNewImageGenerationReloadConfirmation(onSaved);
    const pendingConfig = customProviderMocks.createCustomProvider.mock.calls[0]?.[0];
    customProviderMocks.createCustomProvider.mockResolvedValueOnce({ ok: true });

    await user.click(
      within(confirmation).getByRole('button', {
        name: '保存并停止',
      }),
    );

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledTimes(2);
    expect(customProviderMocks.createCustomProvider).toHaveBeenLastCalledWith(
      pendingConfig,
      {},
      {
        source: 'manual-settings',
        codexImageGenerationRestartPolicy: 'interrupt',
      },
    );
  });

  it('asks before a manual image-generation save and ignores outside clicks', async () => {
    const { confirmation, onClose, onSaved, user } =
      await renderImageGenerationReloadConfirmation();
    expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledWith(
      expect.any(Object),
      {},
      { source: 'manual-settings' },
    );
    expect(screen.getAllByRole('dialog', { hidden: true })).toHaveLength(2);

    await user.click(
      within(confirmation).getByRole('button', {
        name: 'settings.providers.custom.imageGenerationReload.close',
      }),
    );
    expect(
      screen.queryByRole('dialog', {
        name: 'settings.providers.custom.imageGenerationReload.title',
      }),
    ).toBeNull();
    expect(
      screen.getByRole('dialog', { name: 'settings.providers.custom.dialog.editTitle' }),
    ).toBeTruthy();
    expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(1);

    customProviderMocks.updateCustomProvider.mockResolvedValueOnce({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 3,
    });
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await screen.findByRole('dialog', {
      name: 'settings.providers.custom.imageGenerationReload.title',
    });
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: 'settings.providers.custom.imageGenerationReload.title',
      }),
    ).toBeNull();

    customProviderMocks.updateCustomProvider.mockResolvedValueOnce({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 3,
    });
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    const outsideConfirmation = await screen.findByRole('dialog', {
      name: 'settings.providers.custom.imageGenerationReload.title',
    });
    const overlay = outsideConfirmation.previousElementSibling;
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.click(overlay!);
    expect(
      screen.getByRole('dialog', {
        name: 'settings.providers.custom.imageGenerationReload.title',
      }),
    ).toBeTruthy();
    await user.click(within(outsideConfirmation).getByRole('button', { name: '取消' }));
    expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(3);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('cancels a pending manual update without discarding the Provider edits', async () => {
    const { confirmation, onClose, onSaved, user } =
      await renderImageGenerationReloadConfirmation();

    expect(within(confirmation).getByRole('button', { name: '保存并停止' })).toBeTruthy();
    await user.click(within(confirmation).getByRole('button', { name: '取消' }));

    expect(
      screen.queryByRole('dialog', {
        name: 'settings.providers.custom.imageGenerationReload.title',
      }),
    ).toBeNull();
    expect(
      screen.getByRole('dialog', { name: 'settings.providers.custom.dialog.editTitle' }),
    ).toBeTruthy();
    expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('saves with the interrupt policy only after explicit confirmation', async () => {
    const onSaved = vi.fn();
    const { confirmation, user } = await renderImageGenerationReloadConfirmation(onSaved);
    customProviderMocks.updateCustomProvider.mockResolvedValueOnce({ ok: true });

    await user.click(
      within(confirmation).getByRole('button', {
        name: '保存并停止',
      }),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(customProviderMocks.updateCustomProvider).toHaveBeenLastCalledWith(
      expect.any(Object),
      {},
      {
        source: 'manual-settings',
        codexImageGenerationRestartPolicy: 'interrupt',
      },
    );
  });

  it('keeps the confirmation open when saving after interruption fails', async () => {
    const onSaved = vi.fn();
    const { confirmation, user } = await renderImageGenerationReloadConfirmation(onSaved);
    customProviderMocks.updateCustomProvider.mockRejectedValueOnce(new Error('save failed'));

    await user.click(within(confirmation).getByRole('button', { name: '保存并停止' }));

    await waitFor(() =>
      expect(
        (within(confirmation).getByRole('button', { name: '保存并停止' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(
      screen.getByRole('dialog', {
        name: 'settings.providers.custom.imageGenerationReload.title',
      }),
    ).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
    expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('says the key may be missing when the Host stopped the save part way', async () => {
    const onSaved = vi.fn();
    const shown = vi.spyOn(toast, 'error');
    const { confirmation, user } = await renderImageGenerationReloadConfirmation(onSaved);
    customProviderMocks.updateCustomProvider.mockRejectedValueOnce(new Error(
      "Error invoking remote method 'maker:provider:custom:update': Error: [PRECONDITION_FAILED] credentials-not-written",
    ));

    await user.click(within(confirmation).getByRole('button', { name: '保存并停止' }));

    await waitFor(() => expect(shown).toHaveBeenCalledWith('settings.providers.custom.toast.credentialsNotWritten'));
    expect(onSaved).not.toHaveBeenCalled();
    shown.mockRestore();
  });

  it('ignores consumed and IME Escape events, then restores focus after closing', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Add provider
          </button>
          {open && (
            <ProviderConnectionDialog onSaved={() => setOpen(false)} onClose={() => setOpen(false)} />
          )}
        </>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Add provider' });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog', {
      name: 'settings.providers.custom.dialog.createTitle',
    });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(dialog, { key: 'Escape', isComposing: true, keyCode: 229 });
    expect(screen.getByRole('dialog')).not.toBeNull();

    const consumedEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    consumedEscape.preventDefault();
    fireEvent(dialog, consumedEscape);
    expect(screen.getByRole('dialog')).not.toBeNull();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('uses a stable fallback when the immediate opener unmounts during a wizard transition', async () => {
    function Harness() {
      const [stage, setStage] = useState<'idle' | 'wizard' | 'dialog'>('idle');
      const stableTriggerRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={stableTriggerRef} type="button" onClick={() => setStage('wizard')}>
            Add provider
          </button>
          {stage === 'wizard' && (
            <button type="button" onClick={() => setStage('dialog')}>
              Custom endpoint
            </button>
          )}
          {stage === 'dialog' && (
            <ProviderConnectionDialog
              returnFocusRef={stableTriggerRef}
              onSaved={() => setStage('idle')}
              onClose={() => setStage('idle')}
            />
          )}
        </>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    const stableTrigger = screen.getByRole('button', { name: 'Add provider' });
    await user.click(stableTrigger);
    await user.click(screen.getByRole('button', { name: 'Custom endpoint' }));
    await user.click(screen.getByText('settings.providers.custom.cancel'));

    await waitFor(() => expect(document.activeElement).toBe(stableTrigger));
  });

  it('does not submit a hydrated key as a replacement when only the endpoint changes', async () => {
    const initial: CustomProviderConfig = {
      id: 'existing-provider',
      name: 'Existing provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://old.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('old-secret');

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    const apiKey = screen.getByPlaceholderText(
      'settings.providers.custom.fields.apiKeyEditPlaceholder',
    );
    expect((apiKey as HTMLInputElement).value).toBe('old-secret');

    const baseUrl = screen.getByPlaceholderText(
      'settings.providers.custom.fields.baseUrlPlaceholder',
    );
    await waitForInitialDialogFocus();
    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://new.example.test/v1');
    await waitFor(() => expect((apiKey as HTMLInputElement).value).toBe(''));
    expect(screen.queryByText('settings.providers.custom.fields.apiKeySaved')).toBeNull();
    expect(apiKey.getAttribute('placeholder')).toBe(
      'settings.providers.custom.fields.apiKeyPlaceholder',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(customProviderMocks.updateCustomProvider.mock.calls[0]?.[1]).toEqual({});
  });

  it('keeps model-level routes when saving an existing provider', async () => {
    const initial = modelRoutedCodexProvider();
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(
      customProviderMocks.updateCustomProvider.mock.calls[0]?.[0].runtimes.codex?.models,
    ).toEqual([
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        route: {
          baseUrl: 'https://open.bigmodel.cn/api/v1',
          wireProtocol: 'openai-responses',
          requestPath: '/responses',
        },
      },
    ]);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'keeps every saved %s model setting when only the connection name changes', async agent => {
      const models: NonNullable<CustomProviderConfig['runtimes']['pi']>['models'] = [
        {
          id: 'configured-model', name: 'Configured model', nameExplicit: true,
          description: 'Tuned for long tasks', group: 'Private models',
          contextWindow: 200_000, contextWindowMax: 400_000, maxOutputTokens: 32_000,
          efforts: ['low', 'high'], defaultEffort: 'high',
          supportsToolCalls: true, supportsFastMode: true, supportsUltrafastMode: true,
          supportsImageInput: true, supportsAudioInput: true,
          supportsReasoning: true, reasoningRequired: true, reasoningOffEffort: 'none',
          reasoning: true, reasoningEfforts: ['low', 'high'], reasoningDefaultEffort: 'high',
          thinkingToggle: true, discoveredCost: { input: 1, output: 4 },
        },
        {
          id: 'restricted-model', name: 'Restricted model', maxOutputTokens: 4_096,
          supportsToolCalls: false, supportsFastMode: false, supportsUltrafastMode: false,
          supportsImageInput: false, supportsAudioInput: false,
          supportsReasoning: false, reasoningRequired: false, defaultEffort: null,
          reasoning: false, thinkingToggle: false, defaultEnabled: false,
        },
      ];
      const initial: CustomProviderConfig = {
        id: 'configured-connection', name: 'Configured connection', auth: { method: 'none' },
        runtimes: { [agent]: { baseUrl: 'http://127.0.0.1:4000/v1', wireProtocol: 'openai-chat', models } },
      };
      render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
      await waitForInitialDialogFocus();
      fireEvent.change(screen.getByDisplayValue('Configured connection'), { target: { value: 'Renamed connection' } });
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
      const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0] as CustomProviderConfig;
      expect(saved.name).toBe('Renamed connection');
      expect(saved.runtimes[agent]!.models).toEqual(models);
    },
  );

  it('tests an unchanged Codex model route through the saved provider probe', async () => {
    const testProviderConnection = vi
      .fn<(request: unknown) => Promise<{ ok: true; latencyMs: number }>>()
      .mockResolvedValue({ ok: true, latencyMs: 1 });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          listProviderPresets: vi.fn(async () => ({ presets: [] })),
          testProviderConnection,
        },
      },
    });
    const initial = modelRoutedCodexProvider();
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(testProviderConnection).toHaveBeenCalledOnce());
    expect(testProviderConnection).toHaveBeenCalledWith({
      kind: 'saved',
      providerId: 'glm-coding-plan',
      agent: 'codex',
    });
  });

  it('uses the first Codex model route when an edited runtime requires an ad-hoc probe', async () => {
    const testProviderConnection = vi
      .fn<(request: unknown) => Promise<{ ok: true; latencyMs: number }>>()
      .mockResolvedValue({ ok: true, latencyMs: 1 });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          listProviderPresets: vi.fn(async () => ({ presets: [] })),
          testProviderConnection,
        },
      },
    });
    const initial = modelRoutedCodexProvider();
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');

    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await user.click(
      screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.responses' }),
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(testProviderConnection).toHaveBeenCalledOnce());
    expect(testProviderConnection.mock.calls[0]?.[0]).toMatchObject({
      kind: 'adhoc',
      spec: {
        agent: 'codex',
        baseUrl: 'https://open.bigmodel.cn/api/v1',
        modelId: 'glm-5.3',
        authMethod: 'apiKey',
        wireProtocol: 'openai-responses',
        requestPath: '/responses',
        apiKey: 'saved-key',
      },
    });
  });

  it('restores an untouched hydrated key when returning to API-key mode on the saved endpoint', async () => {
    const initial: CustomProviderConfig = {
      id: 'existing-provider',
      name: 'Existing provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://old.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('old-secret');

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    const apiKey = await screen.findByPlaceholderText(
      'settings.providers.custom.fields.apiKeyEditPlaceholder',
    );
    const baseUrl = screen.getByPlaceholderText(
      'settings.providers.custom.fields.baseUrlPlaceholder',
    );

    await waitForInitialDialogFocus();
    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://new.example.test/v1');
    await waitFor(() => expect((apiKey as HTMLInputElement).value).toBe(''));
    await user.click(
      screen.getByRole('radio', { name: 'settings.providers.custom.authMode.none' }),
    );
    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://old.example.test/v1');
    await user.click(
      screen.getByRole('radio', { name: 'settings.providers.custom.authMode.apiKey' }),
    );

    const restoredApiKey = await screen.findByPlaceholderText(
      'settings.providers.custom.fields.apiKeyEditPlaceholder',
    );
    expect((restoredApiKey as HTMLInputElement).value).toBe('old-secret');
  });

  it('blocks an endpoint save when that runtime key could not be read', async () => {
    const initial: CustomProviderConfig = {
      id: 'existing-provider',
      name: 'Existing provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://old.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockRejectedValue(
      new Error('safeStorage unavailable'),
    );

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());

    const baseUrl = screen.getByPlaceholderText(
      'settings.providers.custom.fields.baseUrlPlaceholder',
    );
    await waitForInitialDialogFocus();
    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://new.example.test/v1');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(customProviderMocks.updateCustomProvider).not.toHaveBeenCalled());
  });

  it('does not send a hydrated key to a changed endpoint during an ad-hoc test', async () => {
    const testProviderConnection = vi
      .fn<(request: unknown) => Promise<{ ok: true; latencyMs: number }>>()
      .mockResolvedValue({ ok: true, latencyMs: 1 });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          listProviderPresets: vi.fn(async () => ({ presets: [] })),
          testProviderConnection,
        },
      },
    });
    const initial: CustomProviderConfig = {
      id: 'existing-provider',
      name: 'Existing provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://old.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('old-secret');

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    const baseUrl = screen.getByPlaceholderText(
      'settings.providers.custom.fields.baseUrlPlaceholder',
    );
    await waitForInitialDialogFocus();
    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://new.example.test/v1');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(testProviderConnection).toHaveBeenCalledOnce());
    expect(testProviderConnection.mock.calls[0]?.[0]).toMatchObject({
      kind: 'adhoc',
      spec: expect.objectContaining({
        baseUrl: 'https://new.example.test/v1',
        apiKey: null,
      }),
    });
  });

  it('hides and strips a legacy request path from a Pi runtime', async () => {
    const initial: CustomProviderConfig = {
      id: 'legacy-pi-provider',
      name: 'Legacy Pi provider',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://pi.example.test/v1',
          requestPath: '/legacy-infer',
          models: [{ id: 'pi-model', name: 'Pi Model' }],
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());

    expect(screen.queryByText('settings.providers.custom.fields.requestPath')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(
      customProviderMocks.updateCustomProvider.mock.calls[0]?.[0].runtimes.pi?.requestPath,
    ).toBeUndefined();
  });

  it('submits an explicitly edited key as the endpoint replacement', async () => {
    const initial: CustomProviderConfig = {
      id: 'existing-provider',
      name: 'Existing provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://old.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('old-secret');

    const user = userEvent.setup();
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    const apiKey = await screen.findByPlaceholderText(
      'settings.providers.custom.fields.apiKeyEditPlaceholder',
    );

    await waitForInitialDialogFocus();
    await user.clear(apiKey);
    await user.type(apiKey, 'replacement-secret');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(customProviderMocks.updateCustomProvider.mock.calls[0]?.[1]).toEqual({
      codex: 'replacement-secret',
    });
  });

  it('shows a configured-headers badge and never reveals plaintext for the active runtime', async () => {
    const initial: CustomProviderConfig = {
      id: 'configured-headers-provider',
      name: 'Configured headers provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://configured.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
          headersState: 'configured',
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());

    const configuredBadge = () =>
      screen.queryByText('settings.providers.custom.runtimeFill.values.configured', {
        exact: true,
      });

    expect(configuredBadge()).not.toBeNull();
    expect(document.body.textContent).not.toContain('configured-header-secret');

    const baseUrl = screen.getByPlaceholderText(
      'settings.providers.custom.fields.baseUrlPlaceholder',
    );
    await waitForInitialDialogFocus();
    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://changed.example.test/v1');
    await waitFor(() => expect(configuredBadge()).toBeNull());
    expect(document.body.textContent).not.toContain('configured-header-secret');

    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://configured.example.test/v1');
    await waitFor(() => expect(configuredBadge()).not.toBeNull());

    await user.click(
      screen.getByRole('radio', { name: 'settings.providers.custom.authMode.none' }),
    );
    await waitFor(() => expect(configuredBadge()).toBeNull());
    expect(document.body.textContent).not.toContain('configured-header-secret');
  });

  it('references the saved provider when an ad-hoc test keeps configured stored headers', async () => {
    const initial: CustomProviderConfig = {
      id: 'configured-headers-provider',
      name: 'Configured headers provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://configured.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
          headersState: 'configured',
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');
    const testProviderConnection = vi
      .fn<(request: unknown) => Promise<{ ok: true; latencyMs: number }>>()
      .mockResolvedValue({ ok: true, latencyMs: 1 });
    window.electronAPI.maker.testProviderConnection = testProviderConnection;
    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await waitForInitialDialogFocus();
    expect(document.body.textContent).not.toContain('codex_cli_rs/0.118.0');
    expect(document.body.textContent).not.toContain('configured-header-secret');

    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.chat' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(testProviderConnection).toHaveBeenCalledOnce());
    expect(testProviderConnection.mock.calls[0]?.[0]).toMatchObject({
      kind: 'adhoc',
      savedProviderId: initial.id,
      spec: expect.objectContaining({
        agent: 'codex',
        baseUrl: 'https://configured.example.test/v1',
        wireProtocol: 'openai-chat',
        authMethod: 'apiKey',
        apiKey: 'saved-key',
      }),
    });
    expect(document.body.textContent).not.toContain('codex_cli_rs/0.118.0');
    expect(document.body.textContent).not.toContain('configured-header-secret');
  });

  it('does not reference the saved provider when an ad-hoc test changes the endpoint', async () => {
    const initial: CustomProviderConfig = {
      id: 'configured-headers-provider',
      name: 'Configured headers provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://configured.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
          headersState: 'configured',
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');
    const testProviderConnection = vi
      .fn<(request: unknown) => Promise<{ ok: true; latencyMs: number }>>()
      .mockResolvedValue({ ok: true, latencyMs: 1 });
    window.electronAPI.maker.testProviderConnection = testProviderConnection;
    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await waitForInitialDialogFocus();
    const baseUrl = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
    await user.clear(baseUrl);
    await user.type(baseUrl, 'https://changed.example.test/v1');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(testProviderConnection).toHaveBeenCalledOnce());
    expect(testProviderConnection.mock.calls[0]?.[0]).toMatchObject({
      kind: 'adhoc',
      spec: expect.objectContaining({
        baseUrl: 'https://changed.example.test/v1',
        apiKey: null,
      }),
    });
    expect(testProviderConnection.mock.calls[0]?.[0]).not.toHaveProperty('savedProviderId');
  });

  it('references the saved provider when an ad-hoc test adds incremental headers on the same endpoint', async () => {
    const initial: CustomProviderConfig = {
      id: 'configured-headers-provider',
      name: 'Configured headers provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://configured.example.test/v1',
          models: [{ id: 'test-model', name: 'Test Model' }],
          headersState: 'configured',
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue('saved-key');
    const testProviderConnection = vi
      .fn<(request: unknown) => Promise<{ ok: true; latencyMs: number }>>()
      .mockResolvedValue({ ok: true, latencyMs: 1 });
    window.electronAPI.maker.testProviderConnection = testProviderConnection;
    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    await waitForInitialDialogFocus();
    await user.type(screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'), 'X-Debug');
    await user.type(screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'), '1');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(testProviderConnection).toHaveBeenCalledOnce());
    expect(testProviderConnection.mock.calls[0]?.[0]).toMatchObject({
      kind: 'adhoc',
      savedProviderId: initial.id,
      spec: expect.objectContaining({
        baseUrl: 'https://configured.example.test/v1',
        headers: { 'X-Debug': '1' },
      }),
    });
  });

  it('places the provider image capability below headers in a collapsed accessible disclosure', async () => {
    const initial: CustomProviderConfig = {
      id: 'image-provider',
      name: 'Image provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://images.example.test/v1',
          models: [{ id: 'responses-model', name: 'Responses Model' }],
          supportsImageGeneration: true,
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    const consoleError = vi.spyOn(console, 'error');
    const onClose = vi.fn();

    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={onClose} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());

    const headersLabel = screen.getByText('settings.providers.custom.fields.headers');
    const advanced = screen.getByRole('button', {
      name: 'settings.providers.custom.fields.runtimeAdvanced',
    });
    expect(
      headersLabel.compareDocumentPosition(advanced) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(
      screen.queryByRole('checkbox', {
        name: 'settings.providers.custom.fields.runtimeSupportsImageGeneration',
      }),
    ).toBeNull();

    await user.click(advanced);
    const capability = screen.getByRole('checkbox', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGeneration',
    });
    expect((capability as HTMLInputElement).checked).toBe(true);
    expect(advanced.getAttribute('aria-expanded')).toBe('true');

    const help = screen.getByRole('button', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    });
    expect(help.getAttribute('aria-label')).toBe(
      'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    );
    expect(help.querySelector('button')).toBeNull();
    const capabilityLabel = capability.closest('label');
    const capabilityRow = capabilityLabel?.parentElement;
    expect(capabilityLabel?.className).toContain('items-center');
    expect(capability.className).not.toContain('mt-0.5');
    expect(capabilityRow?.className).toContain('min-h-11');
    expect(capabilityRow?.className).toContain('items-center');

    const expectCompleteImageGenerationHelp = (content: HTMLElement) => {
      const helpContent = within(content);
      expect(
        helpContent.getByText(
          'settings.providers.custom.fields.runtimeSupportsImageGenerationConditionTitle',
        ),
      ).toBeTruthy();
      expect(
        helpContent.getByText(
          'settings.providers.custom.fields.runtimeSupportsImageGenerationCondition',
        ),
      ).toBeTruthy();
      expect(
        helpContent.getByText(
          'settings.providers.custom.fields.runtimeSupportsImageGenerationEndpointsTitle',
        ),
      ).toBeTruthy();
      expect(helpContent.getByText('/images/generations').tagName).toBe('CODE');
      expect(helpContent.getByText('/images/edits').tagName).toBe('CODE');
      expect(
        helpContent.getByText(
          'settings.providers.custom.fields.runtimeSupportsImageGenerationPermissionsTitle',
        ),
      ).toBeTruthy();
      expect(
        helpContent.getByText(
          'settings.providers.custom.fields.runtimeSupportsImageGenerationPermissions',
        ),
      ).toBeTruthy();
    };

    await user.hover(help);
    expectCompleteImageGenerationHelp(await screen.findByRole('tooltip'));
    expect(document.querySelectorAll('#custom-provider-image-generation-help-card')).toHaveLength(
      1,
    );
    await user.hover(screen.getByRole('tooltip'));
    await act(() => new Promise((resolve) => window.setTimeout(resolve, 150)));
    expectCompleteImageGenerationHelp(screen.getByRole('tooltip'));
    await user.hover(advanced);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

    await user.hover(help);
    expectCompleteImageGenerationHelp(await screen.findByRole('tooltip'));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(
      screen.getByRole('dialog', { name: 'settings.providers.custom.dialog.editTitle' }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(help);
    expect(onClose).not.toHaveBeenCalled();
    await act(() => new Promise((resolve) => window.setTimeout(resolve, 0)));
    expect(screen.queryByRole('tooltip')).toBeNull();
    await user.hover(advanced);

    await act(async () => help.focus());
    expect(screen.queryByRole('tooltip')).toBeNull();
    await act(async () => capability.focus());
    await act(async () => help.focus());
    expectCompleteImageGenerationHelp(await screen.findByRole('tooltip'));
    await act(async () => help.blur());
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

    await user.hover(help);
    expectCompleteImageGenerationHelp(await screen.findByRole('tooltip'));
    await user.click(help);
    let helpPopover = await screen.findByRole('dialog', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expectCompleteImageGenerationHelp(helpPopover);
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', {
          name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
        }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole('dialog', { name: 'settings.providers.custom.dialog.editTitle' }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(help);
    expect(onClose).not.toHaveBeenCalled();
    await act(() => new Promise((resolve) => window.setTimeout(resolve, 0)));
    expect(screen.queryByRole('tooltip')).toBeNull();
    await user.hover(advanced);

    await user.click(help);
    helpPopover = await screen.findByRole('dialog', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    });
    expectCompleteImageGenerationHelp(helpPopover);
    await user.hover(advanced);
    await act(() => new Promise((resolve) => window.setTimeout(resolve, 150)));
    expect(
      screen.getByRole('dialog', {
        name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
      }),
    ).toBeTruthy();

    await user.click(help);
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', {
          name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
        }),
      ).toBeNull(),
    );

    await user.click(help);
    helpPopover = await screen.findByRole('dialog', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    });
    expectCompleteImageGenerationHelp(helpPopover);
    await user.click(capability);
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', {
          name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
        }),
      ).toBeNull(),
    );

    await act(async () => help.focus());
    expectCompleteImageGenerationHelp(await screen.findByRole('tooltip'));
    await user.keyboard('{Enter}');
    await screen.findByRole('dialog', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    });
    await act(async () => capability.focus());
    expect(
      screen.getByRole('dialog', {
        name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
      }),
    ).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', {
          name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
        }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole('dialog', { name: 'settings.providers.custom.dialog.editTitle' }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(help);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => capability.focus());
    await act(async () => help.focus());
    expectCompleteImageGenerationHelp(await screen.findByRole('tooltip'));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(document.activeElement).toBe(help);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => capability.focus());
    await act(async () => help.focus());
    expectCompleteImageGenerationHelp(await screen.findByRole('tooltip'));
    await user.keyboard(' ');
    await screen.findByRole('dialog', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    });
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', {
          name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
        }),
      ).toBeNull(),
    );

    await act(async () => capability.focus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();

    expect(consoleError.mock.calls.flat().join('\n')).not.toMatch(
      /changing an (uncontrolled|controlled).*component/i,
    );
    consoleError.mockRestore();
  });

  it('lets the first real hover open after dismissing a focus-only preview', async () => {
    const { help, user } = await renderImageGenerationHelp();

    await act(async () => help.focus());
    await screen.findByRole('tooltip');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(document.activeElement).toBe(help);

    await act(async () => help.blur());
    await user.hover(help);
    expect(await screen.findByRole('tooltip')).toBeTruthy();
  });

  it('resets help interaction state when Advanced is collapsed and remounted', async () => {
    const { advanced, help, user } = await renderImageGenerationHelp();

    await act(async () => help.focus());
    await screen.findByRole('tooltip');
    await user.keyboard('{Escape}');
    await act(async () => help.blur());
    await user.click(advanced);
    expect(
      screen.queryByRole('button', {
        name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
      }),
    ).toBeNull();

    await user.click(advanced);
    const remountedHelp = screen.getByRole('button', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGenerationHelpLabel',
    });
    await user.hover(remountedHelp);
    expect(await screen.findByRole('tooltip')).toBeTruthy();
  });

  it('suppresses only same-exit-frame pointer re-entry after Escape', async () => {
    const { help, user } = await renderImageGenerationHelp();

    await user.hover(help);
    await screen.findByRole('tooltip');
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.pointerEnter(help);
    expect(help.getAttribute('aria-expanded')).toBe('false');

    await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
    expect(help.getAttribute('aria-expanded')).toBe('false');
    fireEvent.pointerLeave(help);
    fireEvent.pointerEnter(help);
    await waitFor(() => expect(help.getAttribute('aria-expanded')).toBe('true'));
    expect(await screen.findByRole('tooltip')).toBeTruthy();
  });

  it('clears and omits the provider image capability when Codex loses a Responses route', async () => {
    const initial: CustomProviderConfig = {
      id: 'image-provider',
      name: 'Image provider',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://images.example.test/v1',
          models: [{ id: 'responses-model', name: 'Responses Model' }],
          supportsImageGeneration: true,
        },
      },
    };
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);

    const user = userEvent.setup();
    renderExpandedConnection(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    await user.click(
      screen.getByRole('button', { name: 'settings.providers.custom.fields.runtimeAdvanced' }),
    );
    expect(
      (
        screen.getByRole('checkbox', {
          name: 'settings.providers.custom.fields.runtimeSupportsImageGeneration',
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);

    await user.click(
      screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.chat' }),
    );
    expect(
      screen.queryByRole('button', {
        name: 'settings.providers.custom.fields.runtimeAdvanced',
      }),
    ).toBeNull();

    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    expect(
      customProviderMocks.updateCustomProvider.mock.calls[0]?.[0].runtimes.codex
        ?.supportsImageGeneration,
    ).toBeUndefined();
  });

  it('immediately clears image generation when the picker replaces the last Responses override', async () => {
    const fetchProviderModels = vi.fn(async () => ({
      ok: true as const,
      models: [
        { id: 'routed-model', name: 'Routed Model' },
        { id: 'replacement-model', name: 'Replacement Model' },
      ],
    }));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          listProviderPresets: vi.fn(async () => ({ presets: [] })),
          testProviderConnection: vi.fn(async () => ({ ok: true, latencyMs: 1 })),
          fetchProviderModels,
        },
      },
    });
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);

    const user = userEvent.setup();
    renderExpandedConnection(
      <ProviderConnectionDialog
        initial={imageGenerationFromModelRouteProvider()}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    await user.click(
      screen.getByRole('button', { name: 'settings.providers.custom.fields.runtimeAdvanced' }),
    );
    expect(
      (
        screen.getByRole('checkbox', {
          name: 'settings.providers.custom.fields.runtimeSupportsImageGeneration',
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);

    await user.click(
      screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }),
    );
    await screen.findByRole('heading', {
      name: 'settings.providers.custom.fetch.pickerTitle',
    });
    await user.click(screen.getByRole('checkbox', { name: /Routed Model/ }));
    await user.click(screen.getByRole('checkbox', { name: /Replacement Model/ }));
    await user.click(
      screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }),
    );

    expect(
      screen.queryByRole('button', {
        name: 'settings.providers.custom.fields.runtimeAdvanced',
      }),
    ).toBeNull();

    await user.click(
      screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.responses' }),
    );
    const capability = screen.getByRole('checkbox', {
      name: 'settings.providers.custom.fields.runtimeSupportsImageGeneration',
    }) as HTMLInputElement;
    expect(capability.checked).toBe(false);
    await user.click(capability);
    expect(capability.checked).toBe(true);
  });


});

describe('DS-6 field errors and save ownership', () => {
  it('reports name validation on the field and focuses it', async () => {
    render(<ProviderConnectionDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    const name = screen.getByLabelText('settings.providers.custom.fields.name');
    expect(document.activeElement).toBe(name);
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(name.getAttribute('aria-describedby')!)?.textContent).toBe(
      'settings.providers.custom.errors.nameRequired',
    );
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
  });

  it('locks only an actual save request and restores Cancel after failure', async () => {
    let reject!: (error: Error) => void;
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    customProviderMocks.updateCustomProvider.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    const onClose = vi.fn(),
      onSaved = vi.fn();
    render(
      <ProviderConnectionDialog
        initial={modelRoutedCodexProvider()}
        onSaved={onSaved}
        onClose={onClose}
      />,
    );
    await waitForInitialDialogFocus();
    await act(async () => {});
    const save = screen.getByRole('button', { name: 'settings.providers.custom.save' });
    const cancel = screen.getByRole('button', { name: 'settings.providers.custom.cancel' });
    fireEvent.click(save);
    fireEvent.click(save);
    fireEvent.click(cancel);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(save.getAttribute('aria-busy')).toBe('true');
    await act(async () => reject(new Error('Try again')));
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledTimes(2);
  });

  it('raises secret eye and remove-row tooltips above the z-10000 modal overlay', async () => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={modelRoutedCodexProvider()}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitForInitialDialogFocus();

    const eye = screen.getByRole('button', { name: 'settings.apiKey.showKey' });
    await user.hover(eye);
    const eyeTip = await screen.findByRole('tooltip');
    expect(eyeTip.textContent).toBe('settings.apiKey.showKey');
    expect(eyeTip.parentElement!.className).toContain('z-tooltip');
    fireEvent.pointerLeave(eye);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());


  });

  it('keeps the field error while other fields change and clears it when the errored field is edited', async () => {
    render(<ProviderConnectionDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    const name = screen.getByLabelText('settings.providers.custom.fields.name');
    const baseUrl = screen.getByLabelText('settings.providers.custom.fields.baseUrl');
    fireEvent.change(name, { target: { value: 'X' } });
    fireEvent.change(baseUrl, { target: { value: 'not-a-url' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    expect(document.activeElement).toBe(baseUrl);
    expect(baseUrl.getAttribute('aria-invalid')).toBe('true');
    expect(
      document.getElementById(baseUrl.getAttribute('aria-describedby')!)?.textContent,
    ).toBe('settings.providers.custom.errors.baseUrlInvalid');

    fireEvent.change(name, { target: { value: 'XY' } });
    expect(baseUrl.getAttribute('aria-invalid')).toBe('true');
    expect(
      document.getElementById(baseUrl.getAttribute('aria-describedby')!)?.textContent,
    ).toBe('settings.providers.custom.errors.baseUrlInvalid');

    fireEvent.change(baseUrl, { target: { value: 'https://example.test/v1' } });
    expect(baseUrl.getAttribute('aria-invalid')).not.toBe('true');
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
  });

  it('clears the list-level model error when the new model row is filled after adding it back', async () => {
    render(<ProviderConnectionDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    fireEvent.change(screen.getByLabelText('settings.providers.custom.fields.name'), {
      target: { value: 'X' },
    });
    fireEvent.change(screen.getByLabelText('settings.providers.custom.fields.baseUrl'), {
      target: { value: 'https://example.test/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    expect(screen.getByText('settings.providers.custom.errors.modelRequired')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualModel'), { target: { value: 'm1' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.queryByText('settings.providers.custom.errors.modelRequired')).toBeNull();
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
  });

  it('clears any field error when a preset programmatically replaces the form values', async () => {
    window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({
      presets: [
        {
          id: 'preset-a',
          name: 'Preset A',
          runtimes: {
            'claude-code': {
              baseUrl: 'https://preset.example.test/v1',
              models: [{ id: 'pm-1', name: 'PM 1' }],
            },
          },
        },
      ],
    }));
    render(<ProviderConnectionDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    expect(screen.getByText('settings.providers.custom.errors.nameRequired')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.providers.custom.presets.label' }),
    );
    fireEvent.click(screen.getByRole('option', { name: 'Preset A' }));
    await waitFor(() =>
      expect(screen.queryByText('settings.providers.custom.errors.nameRequired')).toBeNull(),
    );
    expect(
      (screen.getByLabelText('settings.providers.custom.fields.name') as HTMLInputElement)
        .value,
    ).toBe('Preset A');
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
  });
});


it('preserves preset media metadata through probing and saving', async () => {
  const media = { id: 'media-first', name: 'Media', mode: 'image_generation' as const,
    modalities: { input: ['text'], output: ['image'] }, officialDocs: 'https://example.test/docs' };
  window.electronAPI.maker.listProviderPresets = vi.fn(async () => ({ presets: [{
    id: 'media-preset', name: 'Media Preset', runtimes: { codex: {
      baseUrl: 'https://example.test/v1', wireProtocol: 'openai-chat' as const,
      models: [media, { id: 'chat-second', name: 'Chat', mode: 'chat' as const }],
    } },
  }] }));
  render(<ProviderConnectionDialog focusAgent="codex" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.presets.label' }));
  fireEvent.click(await screen.findByRole('option', { name: 'Media Preset' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
  await waitFor(() => expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'adhoc', spec: expect.objectContaining({ modelId: 'chat-second' }) }),
  ));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce());
  expect(customProviderMocks.createCustomProvider.mock.calls[0][0].runtimes.codex.models[0]).toMatchObject(media);
});

it('keeps a template connection editable without offering protocol or path switches', async () => {
  const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
  const preset = (BUNDLED_CATALOG.presets ?? []).find(p => p.id === 'google-gemini-api')!;
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  let finishKeyHydration!: (key: null) => void;
  const keyHydration = new Promise<null>((resolve) => { finishKeyHydration = resolve; });
  customProviderMocks.readCustomProviderKey.mockReturnValue(keyHydration);
  render(<ProviderConnectionDialog initial={{ id: 'google-test', name: 'Google', runtimes: {
    codex: { ...preset.runtimes.codex!, catalogPresetId: preset.id,
      models: [{ id: preset.runtimes.codex!.models[0].id, name: 'Gemini' }] },
  } }} onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(window.electronAPI.maker.listProviderPresets).toHaveBeenCalled());
  await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalledWith('google-test', 'codex'));
  await act(async () => {
    finishKeyHydration(null);
    await keyHydration;
  });
  expect(screen.queryByText('settings.providers.custom.fields.wireProtocol')).toBeNull();
  expect(screen.queryByRole('button', { name: 'settings.providers.custom.runtimeFill.action' })).toBeNull();
  const endpoint = screen.getByDisplayValue('https://generativelanguage.googleapis.com/v1beta') as HTMLInputElement;
  expect(endpoint.readOnly).toBe(true);
  fireEvent.change(endpoint, { target: { value: 'https://other.example/v1' } });
  expect(endpoint.value).toBe('https://generativelanguage.googleapis.com/v1beta');
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(JSON.stringify(customProviderMocks.updateCustomProvider.mock.calls[0])).toContain(preset.runtimes.codex!.baseUrl);
  expect(JSON.stringify(customProviderMocks.updateCustomProvider.mock.calls[0])).not.toContain('other.example');
});

 it('lets an existing preset connection edit the Pi endpoint while Codex keeps the preset address', async () => {
  const preset = { id: 'preset-endpoint', name: 'Preset Endpoint', runtimes: {
    codex: { baseUrl: 'https://codex.example.test/v1', wireProtocol: 'openai-responses' as const,
      models: [{ id: 'm', name: 'M' }] },
    pi: { baseUrl: 'https://pi.example.test/v1', wireProtocol: 'openai-chat' as const,
      models: [{ id: 'm', name: 'M' }] },
  } };
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
  render(<ProviderConnectionDialog initial={{ id: 'preset-endpoint-live', name: 'Live', runtimes: {
    codex: { ...preset.runtimes.codex, catalogPresetId: preset.id },
    pi: { ...preset.runtimes.pi, catalogPresetId: preset.id },
  } }} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  const endpoint = screen.getByLabelText('settings.providers.custom.fields.baseUrl') as HTMLInputElement;
  await waitFor(() => expect(endpoint.readOnly).toBe(false));
  fireEvent.change(endpoint, { target: { value: 'https://relay.example.test/v1' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0];
  expect(saved.runtimes.pi.baseUrl).toBe('https://relay.example.test/v1');
  expect(saved.runtimes.codex.baseUrl).toBe('https://codex.example.test/v1');
});

it('allows a cloud account endpoint but rejects changing its fixed host pattern', async () => {
  const preset = { id: 'cloud-account', name: 'Cloud account', authMethod: 'apiKey' as const,
    runtimes: { codex: { baseUrl: 'https://{account}.example.test/v1', wireProtocol: 'openai-responses' as const,
      models: [{ id: 'deployment', name: 'Deployment' }] } } };
  vi.mocked(window.electronAPI.maker.listProviderPresets).mockResolvedValue({ presets: [preset] });
  customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
  render(<ProviderConnectionDialog initial={{ id: 'account', name: 'Account', runtimes: {
    codex: { ...preset.runtimes.codex, catalogPresetId: preset.id, baseUrl: 'https://first.example.test/v1' },
  } }} onSaved={vi.fn()} onClose={vi.fn()} />);
  const endpoint = screen.getByDisplayValue('https://first.example.test/v1') as HTMLInputElement;
  await waitFor(() => expect(endpoint.readOnly).toBe(false));
  fireEvent.change(endpoint, { target: { value: 'https://wrong.test/v1' } });
  const fetchModels = vi.fn();
  window.electronAPI.maker.fetchProviderModels = fetchModels;
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
  expect(window.electronAPI.maker.testProviderConnection).not.toHaveBeenCalled();
  expect(fetchModels).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await screen.findByText('settings.providers.custom.errors.baseUrlInvalid');
  expect(customProviderMocks.updateCustomProvider).not.toHaveBeenCalled();
  fireEvent.change(endpoint, { target: { value: 'https://second.example.test/v1' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(JSON.stringify(customProviderMocks.updateCustomProvider.mock.calls[0])).toContain('https://second.example.test/v1');
});

it('saves OpenRouter OAuth connections that leave scopes empty for provider defaults', async () => {
  const { providerPresetOAuth } = await import('@cindy/model-providers');
  const oauth = providerPresetOAuth('openrouter')!;
  expect(oauth.scopes).toBe('');
  customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
  render(<ProviderConnectionDialog initial={{
    id: 'openrouter-account', name: 'OpenRouter',
    auth: { method: 'oauth', oauth },
    runtimes: { pi: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat',
      models: [{ id: 'vendor/model', name: 'Model' }] } },
  }} onSaved={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(customProviderMocks.updateCustomProvider.mock.calls[0][0].auth).toMatchObject({
    method: 'oauth', oauth: { scopes: '' },
  });
});

it('blocks a save that would silently drop a protocol picked on an unconfigured runtime', async () => {
  const user = userEvent.setup();
  renderExpandedConnection(
    <ProviderConnectionDialog
      initial={{
        id: 'command', name: 'command', auth: { method: 'apiKey' },
        runtimes: { 'claude-code': {
          baseUrl: 'https://api.commandcode.ai/provider/v1/',
          wireProtocol: 'openai-chat',
          models: [{ id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex' }],
        } },
      }}
      focusAgent="codex"
      onSaved={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  await waitForInitialDialogFocus();
  const chatProtocol = screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.chat' });
  await user.click(chatProtocol);
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

  expect(customProviderMocks.updateCustomProvider).not.toHaveBeenCalled();
  const error = document.querySelector('[id$="baseUrl-error"]');
  expect(error?.textContent).toBe('settings.providers.custom.errors.baseUrlRequired');
  expect(document.activeElement?.id).toBe(error?.id?.replace('-error', ''));
});

it('still saves when an unconfigured runtime keeps its default protocol', async () => {
  const user = userEvent.setup();
  render(
    <ProviderConnectionDialog
      initial={{
        id: 'command', name: 'command', auth: { method: 'apiKey' },
        runtimes: { 'claude-code': {
          baseUrl: 'https://api.commandcode.ai/provider/v1/',
          wireProtocol: 'openai-chat',
          models: [{ id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex' }],
        } },
      }}
      focusAgent="claude-code"
      onSaved={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  await waitForInitialDialogFocus();
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(Object.keys(customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes)).toEqual([
    'claude-code',
  ]);
});

it('still lets an endpoint-less runtime be removed by clearing its base URL', async () => {
  const user = userEvent.setup();
  render(
    <ProviderConnectionDialog
      initial={{
        id: 'two-runtime', name: 'Two runtime', auth: { method: 'apiKey' },
        runtimes: {
          'claude-code': {
            baseUrl: 'https://a.example.test/v1', models: [{ id: 'm', name: 'M' }],
          },
          codex: {
            baseUrl: 'https://a.example.test/v2',
            wireProtocol: 'openai-chat',
            models: [{ id: 'm', name: 'M' }],
          },
        },
      }}
      focusAgent="codex"
      onSaved={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  await waitForInitialDialogFocus();
  await user.clear(screen.getByLabelText('settings.providers.custom.fields.baseUrl'));
  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(Object.keys(customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes)).toEqual([
    'claude-code',
  ]);
});

it('main provider form contains Tab and blocks dismissal only during the actual save', async () => {
  let finish!: () => void;
  customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
  customProviderMocks.updateCustomProvider.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
  const onSaved = vi.fn();
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(<ProviderConnectionDialog initial={modelRoutedCodexProvider()} onSaved={onSaved} onClose={onClose} />);
  await waitForInitialDialogFocus();
  const name = screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder');
  const save = screen.getByRole('button', { name: 'settings.providers.custom.save' });
  const cancel = screen.getByRole('button', { name: 'settings.providers.custom.cancel' }) as HTMLButtonElement;
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(save);
  await user.tab();
  expect(document.activeElement).toBe(name);
  await user.type(name, ' renamed');
  await user.click(save);
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  expect(cancel.disabled).toBe(true);
  await user.keyboard('{Escape}');
  fireEvent.click(cancel);
  fireEvent.pointerDown(document.querySelector('[data-custom-provider-dialog-scrim]')!);
  expect(onClose).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
  await act(async () => finish());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(screen.queryByRole('dialog')).toBeNull();
});

describe('new-connection identification', () => {
  afterEach(() => { cleanup(); vi.useRealTimers(); });
  const preset = { id: 'deepseek', name: 'DeepSeek', runtimes: { pi: { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat' as const, models: [] } } };
  it('lets a new connection with an image model opt into the Images API before saving', async () => {
    render(<ProviderConnectionDialog onDetected={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} draft={{
      preset, agent: 'pi', apiKey: 'fake-key', keys: { pi: 'fake-key' },
      config: { id: 'image-relay', name: 'Image relay', runtimes: { pi: {
        baseUrl: 'https://images.example.test/v1',
        models: [{ id: 'private-image', name: 'Private image', mode: 'image_generation' }],
      } } },
    }} />);
    expect(screen.queryByText('settings.providers.connection.piOnlyHint')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.advanced.label' }));
    const images = screen.getByLabelText('settings.providers.custom.fields.openaiImages');
    expect((images as HTMLInputElement).checked).toBe(false);
    fireEvent.click(images);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await waitFor(() => expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.createCustomProvider.mock.calls[0]?.[0] as CustomProviderConfig;
    expect(saved.runtimes.pi?.imageApi).toBe('openai-images');
    expect(buildUserProvider(saved).imageModels).toEqual([
      expect.objectContaining({ id: 'private-image', sourceAgent: 'pi' }),
    ]);
  });
  async function openIdentification(available: ProviderPreset = preset, url = 'https://api.deepseek.com', apiKey = 'fake-key', selectModels = true) {
    vi.useFakeTimers();
    const fetchProviderModels = vi.fn(async () => ({ ok: true, models: [{ id: 'private-model', name: 'Model' }] }));
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [available] })), fetchProviderModels,
      detectProvider: vi.fn(async () => ({ candidates: [], reason: 'insufficient_evidence', catalog: { ok: true, models: [{ id: 'custom-model', name: 'Custom' }] } })),
    });
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog focusAgent="pi" onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()} />);
    await act(async () => {});
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: url } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: apiKey } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    if (selectModels) await selectDiscoveredModels();
    return { onDetected, fetchProviderModels };
  }
  async function enterVertex(status: number) {
    const vertex = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-vertex')!;
    const baseUrl = 'https://aiplatform.eu.rep.googleapis.com';
    await openIdentification(vertex, '', '', false);
    const transport = vi.fn<typeof fetch>(async () => new Response('Denied', { status }));
    window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: baseUrl } });
    const key = screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder');
    fireEvent.change(key, { target: { value: 'test-key' } });
    return { transport, modelsUrl: baseUrl + '/v1beta1/publishers/google/models', key };
  }
  async function identifyVertex(status: number) {
    const { transport, modelsUrl, key } = await enterVertex(status);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(screen.getByText('settings.providers.detection.matched')).toBeTruthy();
    expect(transport.mock.calls.map(([url]) => url)).toEqual([modelsUrl]);
    return { transport, modelsUrl, key };
  }
  it('keeps the Vertex adapter from discovery through saving and provider construction', async () => {
    const { transport } = await enterVertex(403);
    transport.mockResolvedValueOnce(Response.json({ publisherModels: [{ name: 'publishers/google/models/gemini-new' }] }));
    await selectDiscoveredModels();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Vertex' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    const reloaded = JSON.parse(JSON.stringify(saved)) as CustomProviderConfig;
    expect(reloaded.runtimes.pi?.models[0]).toMatchObject({ id: 'gemini-new' });
    const built = buildPiNativeProvidersFromConfigs([reloaded], () => 'fixture');
    expect(built.providers[0].models[0].api).toBe('google-vertex');
    const catalog = { ...BUNDLED_CATALOG, providers: [buildUserProvider(reloaded)] };
    const withCatalog = buildPiNativeProvidersFromConfigs([reloaded], () => 'fixture', undefined, undefined, catalog);
    expect(withCatalog.providers[0].models[0].api).toBe('google-vertex');
    const runtime = reloaded.runtimes.pi!;
    runtime.baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    const google = buildPiNativeProvidersFromConfigs([reloaded], () => 'fixture').providers[0];
    expect(google.models[0].api ?? google.api).toBe('google-generative-ai');
    runtime.baseUrl = 'https://aiplatform.eu.rep.googleapis.com';
    runtime.modelsUrl = 'https://aiplatform.eu.rep.googleapis.com/custom-models';
    const customCatalog = buildPiNativeProvidersFromConfigs([reloaded], () => 'fixture').providers[0];
    expect(customCatalog.models[0].api ?? customCatalog.api).toBe('google-generative-ai');
    delete runtime.modelsUrl;
    runtime.models[0].route = { wireProtocol: 'openai-chat', baseUrl: 'https://relay.example/v1' };
    const explicit = buildPiNativeProvidersFromConfigs([reloaded], () => 'fixture').providers[0];
    expect(explicit.models[0].api ?? explicit.api).toBe('openai-completions');
  });
  it.each(['direct', 'cached', 'retry'])('saves the Vertex Pi protocol after a %s catalog fetch without a connection test', async timing => {
    const { transport, modelsUrl } = await enterVertex(403);
    if (timing === 'retry') await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    transport.mockResolvedValueOnce(Response.json({ publisherModels: [{ name: 'publishers/google/models/gemini-new' }] }));
    if (timing === 'cached') await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await selectDiscoveredModels();
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(transport.mock.calls.map(([url]) => url)).toEqual(timing === 'retry' ? [modelsUrl, modelsUrl] : [modelsUrl]);
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Vertex' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.pi?.wireProtocol).toBe('google-generative-ai');
    expect(buildUserProvider(saved).models.pi?.[0]).toMatchObject({ id: 'gemini-new', api: 'google-generative-ai' });
  });
  it.each([
    { target: 'relay', wireProtocol: 'openai-chat', id: 'relay-model' },
    { target: 'native', wireProtocol: 'google-generative-ai', id: 'gemini-2.5-flash' },
    { target: 'vertex-direct', wireProtocol: 'google-generative-ai', id: 'gemini-new' },
    { target: 'vertex-cached', wireProtocol: 'google-generative-ai', id: 'gemini-new' },
  ])('saves Pi as $wireProtocol after returning from configuration and changing the Vertex endpoint ($target)', async ({ target, wireProtocol, id }) => {
    const fromVertex = target === 'relay' || target === 'native';
    const vertex = BUNDLED_CATALOG.presets!.find(p => p.id === 'google-vertex')!;
    const vertexUrl = 'https://aiplatform.eu.rep.googleapis.com';
    const { onDetected } = await openIdentification(fromVertex ? vertex : preset,
      fromVertex ? vertexUrl : preset.runtimes.pi.baseUrl, 'fake-key', false);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    cleanup();
    const onReturnCustom = vi.fn();
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [preset, vertex] })),
      localModelList: vi.fn(async () => ({ status: { appInstalled: false }, models: [] })),
      scanLocalCli: vi.fn(async () => ({ detections: [] })),
    });
    render(<AddProviderWizard providers={[]} detected={onDetected.mock.calls[0][0]} onReturnCustom={onReturnCustom}
      onClose={vi.fn()} onDone={vi.fn()} onOpenCustomForm={vi.fn()} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.wizard.back' }));
    cleanup();
    render(<ProviderConnectionDialog draft={onReturnCustom.mock.calls[0][0]} onDetected={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} />);
    await act(async () => {});
    const baseUrl = target === 'native' ? 'https://generativelanguage.googleapis.com/v1beta'
      : target === 'relay' ? 'https://relay.example/v1' : vertexUrl;
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: baseUrl } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'new-key' } });
    const transport = vi.fn<typeof fetch>(async () => Response.json(target === 'native'
      ? { models: [{ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] }] }
      : target === 'relay'
      ? { data: [{ id }] } : { publisherModels: [{ name: `publishers/google/models/${id}` }] }));
    window.electronAPI.maker.fetchProviderModels = vi.fn(input => fetchModelsThroughMain(input, transport));
    if (target === 'vertex-cached') await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await selectDiscoveredModels();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.pi).toMatchObject({ baseUrl, wireProtocol });
    expect(transport.mock.calls.map(([url]) => url)).toEqual([baseUrl + (fromVertex ? '/models' : '/v1beta1/publishers/google/models')]);
    const model = buildUserProvider(saved).models.pi?.[0];
    expect(model?.id).toBe(id);
    expect(resolvePiModelRoute(model, { baseUrl, wireProtocol: saved.runtimes.pi?.wireProtocol }))
      .toEqual(target === 'relay' ? { baseUrl, wireProtocol } : null);
    if (target !== 'relay') expect(model?.api).toBe('google-generative-ai');
    if (!fromVertex) expect(transport.mock.calls[0][1]?.redirect).toBe('error');
  });
  it('retries Vertex identification after leaving and returning to a rejected endpoint', async () => {
    const { transport, modelsUrl } = await identifyVertex(403);
    const input = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
    fireEvent.change(input, { target: { value: 'https://unknown.example/v1' } });
    fireEvent.change(input, { target: { value: new URL(modelsUrl).origin } });
    transport.mockResolvedValueOnce(Response.json({ publisherModels: [{ name: 'publishers/google/models/gemini-new' }] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(transport.mock.calls.map(([url]) => url)).toEqual([modelsUrl, modelsUrl]);
    expect(screen.queryByText('settings.providers.models.vertexCatalogUnavailable')).toBeNull();
  });
  it.each(['before', 'during'])('uses the Vertex catalog when fetching %s identification', async timing => {
    const { transport, modelsUrl } = await enterVertex(403);
    const pending = Promise.withResolvers<Response>();
    if (timing === 'during') {
      transport.mockReturnValueOnce(pending.promise);
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(screen.getByText('settings.providers.detection.pending')).toBeTruthy();
    }
    const shown = vi.spyOn(toast, 'error');
    try {
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
      await act(async () => { pending.resolve(new Response('Denied', { status: 403 })); });
      expect(transport.mock.calls.map(([url]) => url)).toEqual(timing === 'during' ? [modelsUrl, modelsUrl] : [modelsUrl]);
      expect(shown).toHaveBeenCalledWith('settings.providers.models.vertexCatalogUnavailable');
    } finally {
      shown.mockRestore();
    }
  });
  it.each([401, 403, 404])('offers manual entry when Vertex identification gets HTTP %i', async status => {
    const { key } = await identifyVertex(status);
    expect(screen.queryByText('settings.providers.models.vertexCatalogUnavailable')).toBeTruthy();
    expect(screen.queryByText('settings.providers.detection.authRejected')).toBeNull();
    expect(screen.queryByText(/^providerError\./)).toBeNull();
    expect(key.getAttribute('aria-invalid')).not.toBe('true');
    fireEvent.change(key, { target: { value: '' } });
    expect(screen.queryByText('settings.providers.models.vertexCatalogUnavailable')).toBeNull();
    if (status === 401) {
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(screen.getByText('settings.providers.detection.keyRequired')).toBeTruthy();
    }
  });
  it('retries the identified Vertex catalog from the add dialog and clears the warning on success', async () => {
    const { transport, modelsUrl } = await identifyVertex(404);
    const retry = screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' });
    const shown = vi.spyOn(toast, 'error');
    try {
      await act(async () => { fireEvent.click(retry); });
      expect(transport.mock.calls.map(([url]) => url)).toEqual([modelsUrl, modelsUrl]);
      expect(new Headers(transport.mock.calls[1][1]?.headers).get('x-goog-api-key')).toBe('test-key');
      expect(shown).toHaveBeenCalledWith('settings.providers.models.vertexCatalogUnavailable');
      transport.mockResolvedValueOnce(Response.json({ publisherModels: [{ name: 'publishers/google/models/gemini-new' }] }));
      await act(async () => { fireEvent.click(retry); });
      expect(screen.getAllByText('gemini-new').length).toBeGreaterThan(0);
      expect(screen.queryByText('settings.providers.models.vertexCatalogUnavailable')).toBeNull();
    } finally {
      shown.mockRestore();
    }
  });
  it('keeps identified model catalogs unselected until the user chooses them', async () => {
    const { fetchProviderModels } = await openIdentification(preset, 'https://api.deepseek.com', 'fake-key', false);
    expect(screen.getByText('settings.providers.custom.fetch.selectedCount:0')).toBeTruthy();
    expect(screen.getByText('settings.providers.custom.fetch.availableCount:1')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull();
    expect(screen.queryByText('private-model')).toBeNull();
    await selectDiscoveredModels();
    expect(screen.getByText('settings.providers.custom.fetch.selectedCount:1')).toBeTruthy();
    expect(screen.getByText('settings.providers.custom.fetch.availableCount:1')).toBeTruthy();
    expect(fetchProviderModels).toHaveBeenCalledOnce();
  });
  it('shows the automatically discovered count for a changed connection without selecting or refetching models', async () => {
    const { fetchProviderModels } = await openIdentification(preset, 'https://api.deepseek.com', 'fake-key', false);
    const models = Array.from({ length: 84 }, (_, i) => ({ id: `auto-${i}`, name: `Auto ${i}` }));
    window.electronAPI.maker.detectProvider = vi.fn(async () => ({ candidates: [], reason: 'insufficient_evidence', catalog: { ok: true, models } })) as any;
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://unknown.example/v1' } });
    expect(screen.queryByText('settings.providers.custom.fetch.availableCount:1')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(screen.getByText('settings.providers.custom.fetch.selectedCount:0')).toBeTruthy();
    expect(screen.getByText('settings.providers.custom.fetch.availableCount:84')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull();
    expect(screen.queryByText('auto-0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await act(async () => {});
    expect(screen.getAllByRole('checkbox')).toHaveLength(84);
    expect(screen.getAllByRole('checkbox').every(row => !(row as HTMLInputElement).checked)).toBe(true);
    expect(fetchProviderModels).toHaveBeenCalledOnce();
  });
  it.each([
    ['http://127.0.0.1:1234/v1', '', 'none'],
    ['http://localhost:1234/v1', '', 'none'],
    ['http://[::1]:1234/v1', '', 'none'],
    ['https://remote.example/v1', '', 'apiKey'],
    ['https://localhost.example/v1', '', 'apiKey'],
    ['http://127.0.0.1:1234/v1', 'fake-key', 'apiKey'],
  ])('keeps discovery, testing and saving on the same add-form auth: %s / %s', async (url, key, method) => {
    await openIdentification(preset, url, key);
    const testConnection = vi.fn(async () => ({ ok: true, latencyMs: 1 }));
    window.electronAPI.maker.testProviderConnection = testConnection;
    expect(window.electronAPI.maker.detectProvider).toHaveBeenCalledWith(expect.objectContaining({ authMethod: method }));
    expect(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await act(async () => {});
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({ spec: expect.objectContaining({ authMethod: method, apiKey: key || null }) }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Auth regression' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    const [config, keys] = customProviderMocks.createCustomProvider.mock.calls[0];
    expect(config.auth?.method ?? 'apiKey').toBe(method);
    expect(keys).toEqual(key ? { pi: key } : {});
  });
  it('saves refreshed metadata after first discovery and a corrected API key', async () => {
    const { fetchProviderModels } = await openIdentification();
    fetchProviderModels.mockResolvedValue({ ok: true, models: [
      { id: 'private-model', name: 'Model', discoveredMetadata: { contextWindow: 64000 }, discoveredCost: { input: 2, output: 8 } },
      { id: 'new-model', name: 'Not automatically selected' },
    ] } as any);
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'fake-corrected' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(fetchProviderModels).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Corrected key' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    expect(customProviderMocks.createCustomProvider.mock.calls[0][0].runtimes.pi.models).toEqual([
      expect.objectContaining({ id: 'private-model', discoveredMetadata: { contextWindow: 64000 }, discoveredCost: { input: 2, output: 8 } }),
    ]);
  });
  it.each(['key', 'endpoint'])('refreshes discovered facts after changing %s without changing selected models or overrides', async change => {
    vi.useFakeTimers();
    const detectProvider = vi.fn(async (_spec: any) => ({ candidates: [], reason: 'insufficient_evidence', catalog: { ok: true, models: [
      { id: 'selected', name: 'Upstream name', discoveredMetadata: { contextWindow: 64000, supportsImageInput: true }, discoveredCost: { input: 2, output: 8 } },
      { id: 'not-selected', name: 'Do not import again' },
    ] } }));
    Object.assign(window.electronAPI.maker, { listProviderPresets: vi.fn(async () => ({ presets: [] })), detectProvider });
    render(<ProviderConnectionDialog onDetected={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} draft={{
      preset, agent: 'pi', apiKey: 'fake-old', keys: { pi: 'fake-old' },
      config: { id: 'draft', name: 'Refresh regression', runtimes: { pi: {
        baseUrl: 'https://custom.example/v1', models: [{ id: 'selected', name: 'My name', contextWindow: 32000, defaultEnabled: false,
          discoveredMetadata: { contextWindow: 16000 }, discoveredCost: { input: 1, output: 4 } }],
      } } },
    }} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.change(screen.getByPlaceholderText(change === 'key'
      ? 'settings.providers.custom.fields.apiKeyPlaceholder' : 'settings.providers.custom.fields.baseUrlPlaceholder'),
      { target: { value: change === 'key' ? 'fake-corrected' : 'https://other.example/v1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(detectProvider.mock.calls.filter(args => !(args[0] as any)?.cancel)).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    expect(customProviderMocks.createCustomProvider.mock.calls[0][0].runtimes.pi.models).toEqual([
      expect.objectContaining({ id: 'selected', name: 'My name', contextWindow: 32000, defaultEnabled: false,
        discoveredMetadata: { contextWindow: 64000, supportsImageInput: true }, discoveredCost: { input: 2, output: 8 } }),
    ]);
  });
  it('invalidates inferred no-auth when key or destination changes', async () => {
    await openIdentification(preset, 'http://127.0.0.1:1234/v1', '');
    const testConnection = vi.fn(async () => ({ ok: true, latencyMs: 1 }));
    window.electronAPI.maker.testProviderConnection = testConnection;
    const key = screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder');
    for (const [value, method] of [['fake-key', 'apiKey'], ['', 'none']] as const) {
      fireEvent.change(key, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
      await act(async () => {});
      expect(testConnection).toHaveBeenLastCalledWith(expect.objectContaining({ spec: expect.objectContaining({ authMethod: method }) }));
    }
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://remote.example/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await act(async () => {});
    expect(testConnection).toHaveBeenLastCalledWith(expect.objectContaining({ spec: expect.objectContaining({ authMethod: 'apiKey' }) }));
  });
  it.each(['remote-engine', 'independent-key', 'remote-directory'])('does not infer global no-auth across a %s draft', async variant => {
    vi.useFakeTimers();
    const local = { baseUrl: 'http://127.0.0.1:1234/v1', models: [{ id: 'local-model', name: 'Local' }] };
    const own = { ...local, baseUrl: variant === 'remote-engine' ? 'https://remote.example/v1' : local.baseUrl,
      ...(variant === 'remote-directory' ? { modelsUrl: 'https://remote.example/v1/models' } : {}) };
    const testConnection = vi.fn(async () => ({ ok: true, latencyMs: 1 }));
    Object.assign(window.electronAPI.maker, { listProviderPresets: vi.fn(async () => ({ presets: [] })), testProviderConnection: testConnection });
    render(<ProviderConnectionDialog onDetected={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} draft={{
      preset, agent: 'pi', apiKey: '', keys: { pi: '', codex: variant === 'independent-key' ? 'own-key' : '' },
      config: { id: 'draft', name: 'Local with independent runtime', runtimes: { pi: local, codex: own } },
    }} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await act(async () => {});
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({ spec: expect.objectContaining({ authMethod: 'apiKey' }) }));
  });
  it('preserves header-only credentials on a local new connection', async () => {
    await openIdentification(preset, 'http://127.0.0.1:1234/v1', '');
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.advanced.label' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addHeader' }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'), { target: { value: 'Authorization' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'), { target: { value: 'Bearer fake-header' } });
    const testConnection = vi.fn(async () => ({ ok: true, latencyMs: 1 }));
    window.electronAPI.maker.testProviderConnection = testConnection;
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await act(async () => {});
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({ spec: expect.objectContaining({ authMethod: 'apiKey', headers: { Authorization: 'Bearer fake-header' } }) }));
  });
  it.each([
    ['https://ark.cn-beijing.volces.com/api/v3', 'volcengine-api'],
    ['https://api.siliconflow.cn/v1', 'siliconflow-cn'],
    ['https://api.siliconflow.com/v1', 'siliconflow-global'],
    ['https://api.mistral.ai/v1', 'mistral'],
    ['https://api.together.xyz/v1', 'together'],
    ['https://api.fireworks.ai/inference/v1', 'fireworks'],
  ])('hands off %s with an empty key even when discovery requires authentication', async (url, id) => {
    const available = BUNDLED_CATALOG.presets!.find(p => p.id === id)!;
    const { onDetected, fetchProviderModels } = await openIdentification(available, '', '', false);
    fetchProviderModels.mockResolvedValue({ ok: false, code: 'AUTH_INVALID' } as any);
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: url } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(onDetected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected).toHaveBeenCalledOnce();
    expect(onDetected.mock.calls[0][0]).toMatchObject({ apiKey: '', preset: { id }, agent: 'pi' });
    expect(fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({ apiKey: null }));
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
  });
  it('shows missing-key guidance instead of an expired-key error, and clears stale authentication feedback on edit', async () => {
    await openIdentification();
    Object.assign(window.electronAPI.maker, {
      detectProvider: vi.fn(async () => ({ candidates: [], reason: 'insufficient_evidence', catalog: { ok: false, code: 'AUTH_INVALID' } })),
    });
    const key = screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder');
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://relay.example/v1' } });
    fireEvent.change(key, { target: { value: '' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(screen.getByText('settings.providers.detection.keyRequired')).toBeTruthy();
    expect(key.getAttribute('aria-invalid')).not.toBe('true');
    expect(screen.queryByText('providerError.AUTH_INVALID')).toBeNull();
    expect(screen.queryByText('settings.providers.detection.custom')).toBeNull();
    fireEvent.change(key, { target: { value: 'rejected-test-key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(screen.getByText('settings.providers.detection.authRejected')).toBeTruthy();
    expect(key.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(key, { target: { value: 'replacement-test-key' } });
    expect(screen.queryByText('settings.providers.detection.authRejected')).toBeNull();
    expect(key.getAttribute('aria-invalid')).not.toBe('true');
  });
  it('still accepts a successful directory response from a service with an empty key', async () => {
    await openIdentification();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'http://localhost:1234/v1' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: '' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(window.electronAPI.maker.detectProvider).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://localhost:1234/v1', apiKey: null }));
    expect(screen.queryByText('settings.providers.detection.keyRequired')).toBeNull();
    expect(screen.getByText('settings.providers.detection.custom')).toBeTruthy();
  });
  it('only hands off after an explicit click, even long after identification succeeds', async () => {
    const { onDetected, fetchProviderModels } = await openIdentification();
    expect(onDetected).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(onDetected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected).toHaveBeenCalledOnce();
    expect(onDetected.mock.calls[0][0]).toMatchObject({ apiKey: 'fake-key', agent: 'pi', config: { runtimes: { pi: { baseUrl: 'https://api.deepseek.com', models: [{ id: 'private-model' }] } } } });
    expect(fetchProviderModels).toHaveBeenCalledOnce();
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
  });
  it('lets a failed-discovery connection remove a manual typo and save its replacement without fetching', async () => {
    await openIdentification(preset, 'https://api.deepseek.com', 'fake-key', false);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.keepCustom' }));
    const fetch = vi.fn(async () => ({ ok: false, code: 'TIMEOUT' }));
    window.electronAPI.maker.fetchProviderModels = fetch as any;
    window.electronAPI.maker.detectProvider = vi.fn(async () => ({ candidates: [], reason: 'insufficient_evidence', catalog: { ok: false, code: 'TIMEOUT' } })) as any;
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://no-catalog.example/v1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    const input = screen.getByLabelText('settings.providers.connection.manualId');
    fireEvent.change(input, { target: { value: 'wrong-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.getByText('wrong-model')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.removeModel wrong-model' }));
    expect(screen.queryByText('wrong-model')).toBeNull();
    expect(screen.queryByText('settings.providers.custom.fetch.selectedCount:1')).toBeNull();
    fireEvent.change(input, { target: { value: 'correct-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Corrected custom' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    expect(customProviderMocks.createCustomProvider.mock.calls[0][0].runtimes.pi.models).toEqual([expect.objectContaining({ id: 'correct-model' })]);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('describes the Pi-only scope on the save button for an unrecognized endpoint', async () => {
    await openIdentification(preset, 'https://custom.example/v1');
    const save = screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' });
    const hint = screen.getByText('settings.providers.connection.piOnlyHint');
    expect(save.getAttribute('aria-describedby')).toBe(hint.id);
    expect(hint.id).not.toBe('');
  });
  it('shows the Pi scope only after declining a matched preset', async () => {
    await openIdentification();
    expect(screen.queryByText('settings.providers.connection.piOnlyHint')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.keepCustom' }));
    expect(screen.getByText('settings.providers.connection.piOnlyHint')).toBeTruthy();
  });
  it('keeps a model added by hand while detection is pending and describes the save button once detection settles without a preset', async () => {
    vi.useFakeTimers();
    const detection = Promise.withResolvers<{ candidates: string[]; reason: string; catalog: { ok: true; models: { id: string; name: string }[] } }>();
    const detectProvider = vi.fn((_request: unknown) => detection.promise);
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [preset] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [] })),
      detectProvider,
    });
    render(<ProviderConnectionDialog focusAgent="pi" onDetected={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} />);
    await act(async () => {});
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://custom.example/v1' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'fake-key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(detectProvider.mock.calls.filter(args => !(args[0] as { cancel?: boolean })?.cancel)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualId'), { target: { value: 'hand-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.getByText('hand-model')).toBeTruthy();
    const save = screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' });
    expect(screen.queryByText('settings.providers.connection.piOnlyHint')).toBeNull();
    expect(save.getAttribute('aria-describedby')).toBeNull();

    await act(async () => {
      detection.resolve({ candidates: [], reason: 'insufficient_evidence', catalog: { ok: true, models: [{ id: 'listed-model', name: 'Listed' }] } });
    });
    expect(screen.getByText('hand-model')).toBeTruthy();
    const hint = screen.getByText('settings.providers.connection.piOnlyHint');
    expect(hint.id).not.toBe('');
    expect(save.getAttribute('aria-describedby')).toBe(hint.id);
    expect(detectProvider.mock.calls.filter(args => !(args[0] as { cancel?: boolean })?.cancel)).toHaveLength(1);
  });
  it.each(['pending', 'matched'] as const)('describes direct Pi saving while provider identification is %s', async phase => {
    const { onDetected, fetchProviderModels } = await openIdentification(preset, 'https://api.deepseek.com', 'fake-key', false);
    if (phase === 'pending') {
      fetchProviderModels.mockImplementationOnce(() => new Promise(() => {}));
      fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'corrected' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(screen.getByText('settings.providers.detection.pending')).toBeTruthy();
    } else {
      expect(screen.getByRole('button', { name: 'settings.providers.detection.configure' })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualId'), { target: { value: 'hand-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    const name = screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder');
    const save = screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' });
    fireEvent.change(name, { target: { value: '  ' } });
    expect(save.getAttribute('aria-describedby')).toBeNull();
    fireEvent.change(name, { target: { value: 'My custom' } });
    const hint = screen.getByText('settings.providers.connection.piOnlyHint');
    expect(hint.id).not.toBe('');
    expect(save.getAttribute('aria-describedby')).toBe(hint.id);
    fireEvent.click(save);
    await act(async () => {});
    expect(onDetected).not.toHaveBeenCalled();
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    const config = customProviderMocks.createCustomProvider.mock.calls[0][0];
    expect(Object.keys(config.runtimes)).toEqual(['pi']);
    expect(config.runtimes.pi.models).toEqual([expect.objectContaining({ id: 'hand-model' })]);
  });
  it('does not label an existing connection or a draft with an independent engine as Pi only', async () => {
    const pi = { baseUrl: 'https://custom.example/v1', models: [{ id: 'chat', name: 'Chat' }] };
    const initial = { id: 'saved', name: 'Saved', runtimes: { pi } };
    const edit = render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    expect(screen.queryByText('settings.providers.connection.piOnlyHint')).toBeNull();
    edit.unmount();
    render(<ProviderConnectionDialog onDetected={vi.fn()} onSaved={vi.fn()} onClose={vi.fn()} draft={{
      preset, agent: 'pi', apiKey: '', config: {
        ...initial, runtimes: { pi, codex: { ...pi, baseUrl: 'https://other.example/v1' } },
      },
    }} />);
    await act(async () => {});
    expect(screen.queryByText('settings.providers.connection.piOnlyHint')).toBeNull();
  });
  it('keeps the Pi-only notice when returning from a matched preset whose other engines share Pi', async () => {
    vi.useFakeTimers();
    const available = BUNDLED_CATALOG.presets!.find((candidate) => candidate.id === 'deepseek')!;
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [available] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [] })),
    });
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog focusAgent="pi" onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()} />);
    await act(async () => {});
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'DeepSeek' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://api.deepseek.com' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'fake-key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualId'), { target: { value: 'deepseek-chat' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected).toHaveBeenCalledOnce();
    const draft = onDetected.mock.calls[0][0];
    expect(Object.keys(draft.config.runtimes).sort()).toEqual(['claude-code', 'codex', 'pi']);
    cleanup();

    render(<ProviderConnectionDialog focusAgent="pi" draft={draft} onDetected={vi.fn()} onSaved={vi.fn()} onClose={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const save = screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' });
    const hint = screen.getByText('settings.providers.connection.piOnlyHint');
    expect(save.getAttribute('aria-describedby')).toBe(hint.id);
    fireEvent.click(save);
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    expect(Object.keys(customProviderMocks.createCustomProvider.mock.calls[0][0].runtimes)).toEqual(['pi']);
  });
  it('uses the HTML add layout and saves only Pi for the shared custom connection', async () => {
    await openIdentification(preset, 'https://api.deepseek.com', 'fake-key', false);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByText('settings.providers.custom.authMode.label')).toBeNull();
    expect(screen.queryByText('settings.providers.custom.presets.label')).toBeNull();
    expect(screen.queryByLabelText('settings.providers.connection.manualId')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.keepCustom' }));
    expect(screen.queryByText('private-model')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualId'), { target: { value: 'my-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.getByText('settings.providers.custom.fetch.selectedCount:1')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'My custom' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    const [config, keys] = customProviderMocks.createCustomProvider.mock.calls[0];
    expect(Object.keys(config.runtimes)).toEqual(['pi']);
    expect(config.runtimes.pi).toMatchObject({ baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat', models: [{ id: 'my-model' }] });
    expect(keys).toEqual({ pi: 'fake-key' });
  });
  it.each([
    { baseUrl: 'https://unknown.example/team/v1', wireProtocol: 'openai-chat' as const, api: 'openai-completions' },
    { baseUrl: 'https://unknown.example/team', wireProtocol: 'anthropic-messages' as const, api: 'anthropic-messages' },
  ])('saves automatically verified Pi $wireProtocol without a redundant model route', async selected => {
    await openIdentification();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.keepCustom' }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://unknown.example/team/v1' } });
    window.electronAPI.maker.testProviderConnection = vi.fn(async () => ({ ok: true, latencyMs: 3, decision: 'success' as const,
      selected: { baseUrl: selected.baseUrl, wireProtocol: selected.wireProtocol } }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await act(async () => {});
    expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledWith(expect.objectContaining({
      requestId: expect.any(String), strategy: 'auto', kind: 'adhoc',
      spec: expect.objectContaining({ agent: 'pi', baseUrl: 'https://unknown.example/team/v1', modelId: 'private-model' }),
    }));
    expect(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder')).toHaveProperty('value', selected.baseUrl);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    await act(async () => {});
    expect(window.electronAPI.maker.testProviderConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      strategy: 'auto', spec: expect.objectContaining({ wireProtocol: selected.wireProtocol, baseUrl: selected.baseUrl }),
    }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Verified custom' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    const [config] = customProviderMocks.createCustomProvider.mock.calls[0];
    expect(Object.keys(config.runtimes)).toEqual(['pi']);
    expect(config.runtimes.pi).toMatchObject({ baseUrl: selected.baseUrl, wireProtocol: selected.wireProtocol,
      models: [{ id: 'private-model', api: selected.api }] });
    expect(config.runtimes.pi.models[0].route).toBeUndefined();
  });
  it.each(['key', 'address', 'stop'] as const)('cancels on %s and ignores a late successful protocol result', async change => {
    await openIdentification();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.keepCustom' }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://unknown.example/v1' } });
    let finish!: (value: unknown) => void;
    window.electronAPI.maker.testProviderConnection = vi.fn().mockImplementation(input => input.kind === 'cancel'
      ? Promise.resolve({ ok: false, latencyMs: 0, decision: 'cancelled' }) : new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));
    expect(window.electronAPI.maker.testProviderConnection).toHaveBeenCalledOnce();
    if (change === 'key') {
      fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'different-fake-key' } });
    } else if (change === 'address') {
      fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://new.example/v1' } });
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.stop' }));
    }
    expect(window.electronAPI.maker.testProviderConnection).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'cancel' }));
    await act(async () => { finish({ ok: true, latencyMs: 1, selected: { baseUrl: 'https://stale.example', wireProtocol: 'openai-responses' } }); });
    expect(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder')).toHaveProperty('value', change === 'address' ? 'https://new.example/v1' : 'https://unknown.example/v1');
    expect(screen.queryByText('settings.providers.custom.test.ok')).toBeNull();
  });
  it('binds each supported engine to the identified provider instead of copying the active protocol', async () => {
    const available: ProviderPreset = { ...preset, runtimes: {
      ...preset.runtimes,
      'claude-code': { baseUrl: 'https://api.deepseek.com/anthropic', wireProtocol: 'anthropic-messages', models: [] },
      codex: { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat', models: [] },
    } };
    const { onDetected } = await openIdentification(available);
    expect(onDetected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    const value = onDetected.mock.calls[0][0];
    expect(value.preset.runtimes['claude-code']).toMatchObject({ baseUrl: 'https://api.deepseek.com/anthropic', wireProtocol: 'anthropic-messages' });
    expect(value.preset.runtimes.codex.wireProtocol).toBe('openai-responses');
    expect(value.preset.runtimes.pi.wireProtocol).toBe('openai-chat');
  });
  it('identifies a provider supported only by another engine without asking the user to choose an engine', async () => {
    vi.useFakeTimers();
    const onlyClaude: ProviderPreset = { ...preset, runtimes: {
      'claude-code': { baseUrl: 'https://api.deepseek.com', wireProtocol: 'anthropic-messages', models: [] },
    } };
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [onlyClaude] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [{ id: 'one', name: 'One' }] })),
    });
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()} />);
    await act(async () => {});
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://api.deepseek.com' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'fake-key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(onDetected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected).toHaveBeenCalledOnce();
    const draft = onDetected.mock.calls[0][0];
    expect(draft.agent).toBe('claude-code');
    expect(Object.keys(draft.config.runtimes)).toEqual(['claude-code']);
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude-code', wireProtocol: 'anthropic-messages' }));
  });
  it('keeps independent endpoint credentials out of the shared-key wizard', async () => {
    vi.useFakeTimers();
    const available: ProviderPreset = { ...preset, runtimes: { ...preset.runtimes,
      'claude-code': { baseUrl: 'https://api.deepseek.com/anthropic', wireProtocol: 'anthropic-messages', models: [] },
    } };
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [available] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [{ id: 'source-model', name: 'Source' }] })),
    });
    const independent = { baseUrl: 'https://independent.example/anthropic', models: [{ id: 'own-model', name: 'Own' }] };
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()}
      draft={{ preset: available, agent: 'pi', apiKey: 'source-key', keys: { pi: 'source-key', 'claude-code': 'independent-key' },
        config: { id: 'draft', name: 'Shared', runtimes: { pi: { baseUrl: 'https://api.deepseek.com', models: [] }, 'claude-code': independent } } }} />);
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    const value = onDetected.mock.calls[0][0];
    expect(value.preset.runtimes['claude-code']).toBeUndefined();
    expect(value.config.runtimes['claude-code']).toMatchObject(independent);
    expect(value.keys['claude-code']).toBe('independent-key');
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledOnce();
    expect(window.electronAPI.maker.fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://api.deepseek.com', apiKey: 'source-key' }));
  });
  it('does not hand off to an independently configured fallback engine', async () => {
    vi.useFakeTimers();
    const available: ProviderPreset = { ...preset, runtimes: {
      'claude-code': { baseUrl: 'https://api.deepseek.com', wireProtocol: 'anthropic-messages', models: [] },
    } };
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [available] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [] })),
    });
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()}
      draft={{ preset: available, agent: 'pi', apiKey: 'source-key', keys: { pi: 'source-key', 'claude-code': 'independent-key' },
        config: { id: 'draft', name: 'Shared', runtimes: {
          pi: { baseUrl: 'https://api.deepseek.com', models: [] },
          'claude-code': { baseUrl: 'https://private.example', models: [] },
        } } }} />);
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(onDetected).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'settings.providers.detection.configure' })).toBeNull();
  });
  it('fetches the catalog with the same inheriting engine used for handoff', async () => {
    vi.useFakeTimers();
    const available: ProviderPreset = { ...preset, runtimes: {
      'claude-code': { baseUrl: 'https://api.deepseek.com', wireProtocol: 'anthropic-messages', models: [] },
      codex: { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-responses', models: [] },
    } };
    const fetchProviderModels = vi.fn(async ({ agent }) => ({ ok: true, models: [{ id: agent + '-model', name: agent }] }));
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [available] })), fetchProviderModels,
    });
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()}
      draft={{ preset: available, agent: 'pi', apiKey: 'source-key', keys: { pi: 'source-key', 'claude-code': 'independent-key' },
        config: { id: 'draft', name: 'Shared', runtimes: {
          pi: { baseUrl: 'https://api.deepseek.com', models: [] },
          'claude-code': { baseUrl: 'https://private.example', models: [] },
        } } }} />);
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(fetchProviderModels).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
    expect(onDetected.mock.calls[0][0]).toMatchObject({ agent: 'codex', catalog: { models: [{ id: 'codex-model' }] } });
  });
  it('preserves unsupported engines with explicit request settings', async () => {
    vi.useFakeTimers();
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [preset] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [] })),
    });
    const independent = { baseUrl: 'https://api.deepseek.com', models: [], wireProtocol: 'openai-chat' as const, requestPath: '/special/chat' };
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()}
      draft={{ preset, agent: 'pi', apiKey: 'source-key', keys: { pi: 'source-key', codex: 'source-key' },
        config: { id: 'draft', name: 'Shared', runtimes: { pi: { baseUrl: 'https://api.deepseek.com', models: [] }, codex: independent } } }} />);
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected.mock.calls[0][0].config.runtimes.codex).toMatchObject(independent);
    expect(onDetected.mock.calls[0][0].preset.runtimes.codex).toBeUndefined();
  });
  it.each([true, false])('does not sync shared edits to an independent runtime with overlapping fields: %s', async sameAddress => {
    const own = { baseUrl: sameAddress ? 'https://api.deepseek.com' : 'https://independent.example/v1',
      models: [{ id: 'one', name: 'One' }], requestPath: '/independent/messages' };
    render(<ProviderConnectionDialog onDetected={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()}
      draft={{ preset, agent: 'pi', apiKey: 'fake-key', keys: { pi: 'fake-key', 'claude-code': 'fake-key' },
        config: { id: 'draft', name: 'Draft', runtimes: {
          pi: { baseUrl: 'https://api.deepseek.com', models: [{ id: 'one', name: 'One' }] }, 'claude-code': own,
        } } }} />);
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'new-shared-key' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://new.example/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    const [config, keys] = customProviderMocks.createCustomProvider.mock.calls[0];
    expect(keys['claude-code']).toBe('fake-key');
    expect(config.runtimes['claude-code']).toMatchObject(own);
  });
  it('opens manual entry and focuses its error when saving without models', async () => {
    await openIdentification(preset, 'https://api.deepseek.com', 'fake-key', false);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.keepCustom' }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'My custom' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(screen.getByLabelText('settings.providers.connection.manualId')).toBe(document.activeElement);
    expect(screen.getByText('settings.providers.custom.errors.modelRequired')).toBeTruthy();
    expect(customProviderMocks.createCustomProvider).not.toHaveBeenCalled();
  });
  it('keeps the user in custom settings after cancellation, including later input edits', async () => {
    const { onDetected } = await openIdentification();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.keepCustom' }));
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'another-fake-key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(onDetected).not.toHaveBeenCalled();
  });
  it('carries an explicit Codex image-generation option into the identified preset', async () => {
    vi.useFakeTimers();
    const codexPreset = { ...preset, runtimes: { codex: { ...preset.runtimes.pi, wireProtocol: 'openai-responses' as const } } };
    Object.assign(window.electronAPI.maker, {
      listProviderPresets: vi.fn(async () => ({ presets: [codexPreset] })),
      fetchProviderModels: vi.fn(async () => ({ ok: true, models: [{ id: 'responses-model', name: 'Responses model' }] })),
    });
    const onDetected = vi.fn();
    render(<ProviderConnectionDialog focusAgent="codex" onDetected={onDetected} onClose={vi.fn()} onSaved={vi.fn()}
      draft={{ agent: 'codex', preset: codexPreset, apiKey: '', config: { id: 'draft', name: '', runtimes: {
        codex: { baseUrl: '', wireProtocol: 'openai-responses', models: [], supportsImageGeneration: true },
      } } }} />);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'settings.providers.custom.fields.runtimeAdvanced' })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://api.deepseek.com' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'fake-key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected).toHaveBeenCalledOnce();
    expect(onDetected.mock.calls[0][0].preset.runtimes.codex).toMatchObject({ supportsImageGeneration: true, wireProtocol: 'openai-responses' });
    expect(onDetected.mock.calls[0][0].config.runtimes.codex.supportsImageGeneration).toBe(true);
  });
  it('reuses the directory after returning to custom without restarting detection', async () => {
    const { onDetected, fetchProviderModels } = await openIdentification();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    const draft = onDetected.mock.calls[0][0];
    cleanup();
    fetchProviderModels.mockClear();
    const onReturnDetection = vi.fn();
    render(<ProviderConnectionDialog draft={draft} focusAgent="pi" onDetected={onReturnDetection} onClose={vi.fn()} onSaved={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('settings.providers.custom.fetch.availableCount:1')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await act(async () => {});
    expect(fetchProviderModels).not.toHaveBeenCalled();
    expect(onReturnDetection).not.toHaveBeenCalled();
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
  });
  it('does not navigate over an open model picker and opening it reuses the successful directory', async () => {
    const { onDetected, fetchProviderModels } = await openIdentification();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(onDetected).not.toHaveBeenCalled();
    expect(fetchProviderModels).toHaveBeenCalledOnce();
  });
  it.each([
    [[], 'insufficient_evidence'],
    [['sub2api', 'litellm'], 'conflict'],
    [['missing-preset'], 'matched'],
  ])('stays custom for unusable deployment candidates: %s', async (candidates, reason) => {
    const { onDetected } = await openIdentification();
    window.electronAPI.maker.detectProvider = vi.fn(async () => ({ candidates, reason, catalog: { ok: true, models: [] } })) as any;
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://unknown.example/team/v1' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(onDetected).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'settings.providers.detection.configure' })).toBeNull();
  });
  it('does not navigate after unmount with an identified provider', async () => {
    const { onDetected } = await openIdentification();
    cleanup();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(onDetected).not.toHaveBeenCalled();
  });
  it('uses the current name when the user edits it before clicking configure', async () => {
    const { onDetected } = await openIdentification();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Latest name' } });
    expect(onDetected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected).toHaveBeenCalledOnce();
    expect(onDetected.mock.calls[0][0].config.name).toBe('Latest name');
  });
  it('ignores a late response after the connection changes', async () => {
    const { onDetected, fetchProviderModels } = await openIdentification();
    let finish!: (value: { ok: true; models: { id: string; name: string }[] }) => void;
    fetchProviderModels.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const key = screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder');
    fireEvent.change(key, { target: { value: 'old-fake-key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.change(key, { target: { value: 'new-fake-key' } });
    await act(async () => { finish({ ok: true, models: [{ id: 'obsolete-model', name: 'Obsolete' }] }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(onDetected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.detection.configure' }));
    await act(async () => {});
    expect(onDetected).toHaveBeenCalledOnce();
    expect(onDetected.mock.calls[0][0].apiKey).toBe('new-fake-key');
    expect(onDetected.mock.calls[0][0].config.runtimes.pi.models.map((m: { id: string }) => m.id)).not.toContain('obsolete-model');
  });
});

it('keeps the outer Codex summary on the saved upstream protocol', async () => {
  const chat = {
    id: 'relay',
    name: 'Relay',
    runtimes: {
      codex: {
        baseUrl: 'https://relay.example.test/v1',
        wireProtocol: 'openai-chat' as const,
        models: [{ id: 'chat-model', name: 'Chat model' }],
      },
    },
  };
  const user = userEvent.setup();
  const { rerender } = renderExpandedConnection(<ProviderConnectionDialog initial={chat} onSaved={vi.fn()} onClose={vi.fn()} />);
  await screen.findByRole('tab', { name: 'settings.providers.custom.protocol.codex' });
  expect(screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.chat' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getAllByText('settings.providers.custom.wireProtocol.chat').length).toBeGreaterThanOrEqual(2);
  expect(screen.getAllByText('settings.providers.custom.wireProtocol.responses')).toHaveLength(1);

  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.responses' }));
  expect(screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.responses' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getAllByText('settings.providers.custom.wireProtocol.responses').length).toBeGreaterThanOrEqual(2);
  expect(screen.getAllByText('settings.providers.custom.wireProtocol.chat')).toHaveLength(1);

  await user.click(screen.getByRole('button', { name: 'settings.providers.custom.wireProtocol.chat' }));
  rerender(<ProviderConnectionDialog initial={chat} onSaved={vi.fn()} onClose={vi.fn()} />);
  await screen.findByRole('button', { name: 'settings.providers.custom.wireProtocol.chat' });
  expect(screen.getAllByText('settings.providers.custom.wireProtocol.chat').length).toBeGreaterThanOrEqual(2);

  renderExpandedConnection(<ProviderConnectionDialog focusAgent="codex" onSaved={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getAllByRole('button', { name: 'settings.providers.custom.wireProtocol.responses' }).some((button) => button.getAttribute('aria-pressed') === 'true')).toBe(true);
});

function renderExpandedConnection(...args: Parameters<typeof render>) {
  const result = render(...args);
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.advanced.label' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
  return result;
}

it.each([
  ['minimaxVideos', 'minimax-videos'], ['openaiVideos', 'openai-videos'],
] as const)('保存 %s 视频接口时保留模型，且与原 xAI 选项互斥', async (label, videoApi) => {
  const initial: CustomProviderConfig = { id: 'video-connection', name: 'Video connection', auth: { method: 'none' },
    runtimes: { pi: { baseUrl: 'http://127.0.0.1:1234/v1', wireProtocol: 'openai-chat', videoApi: 'xai-videos',
      models: [{ id: 'MiniMax-H3', name: 'MiniMax-H3', mode: 'video_generation', modalities: { input: ['text', 'image'], output: ['video'] } }] } },
  };
  renderExpandedConnection(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitForInitialDialogFocus();
  const xai = screen.getByRole('checkbox', { name: 'settings.providers.custom.fields.xaiVideos' }) as HTMLInputElement;
  expect(xai.checked).toBe(true);
  const chosen = screen.getByRole('checkbox', { name: `settings.providers.custom.fields.${label}` }) as HTMLInputElement;
  fireEvent.click(chosen);
  expect(chosen.checked).toBe(true);
  expect(xai.checked).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
  const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0] as CustomProviderConfig;
  expect(saved.runtimes.pi?.videoApi).toBe(videoApi);
  expect(saved.runtimes.pi?.models).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'MiniMax-H3', mode: 'video_generation' })]));
});

it('starts manual models and advanced fields closed without hiding model discovery', async () => {
  render(<ProviderConnectionDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  expect(screen.queryByLabelText('settings.providers.connection.manualModel')).toBeNull();
  expect(screen.queryByText('settings.providers.custom.fields.headers')).toBeNull();
  expect(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
  expect(screen.getByLabelText('settings.providers.connection.manualModel')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.advanced.label' }));
  expect(screen.getByText('settings.providers.custom.fields.headers')).toBeTruthy();
  await act(async () => {});
});

describe('Magpie source metadata through the connection form', () => {
  const source = { kind: 'magpie' as const, providerId: 'channel-a', label: 'Channel A', snapshotId: 'snapshot-new' };
  const discovered = ['chatgpt/foo', 'foo', 'xai/foo'].map(id => ({
    id, name: id, discoveredSource: source, discoverySnapshotId: 'snapshot-new', opaqueModelId: true as const,
  }));

  it.each((['claude-code', 'codex', 'pi'] as const).flatMap(agent => [
    { agent, editing: true }, { agent, editing: false },
  ]))('retains exact IDs and source receipts through fetch, selection and save for $agent (editing=$editing)', async ({ agent, editing }) => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    window.electronAPI.maker.fetchProviderModels = vi.fn().mockResolvedValue({ ok: true, models: discovered });
    const initial: CustomProviderConfig = { id: 'magpie-form', name: 'Magpie', auth: { method: 'none' }, runtimes: {
      [agent]: { baseUrl: 'http://127.0.0.1:1234/v1', models: discovered.map(({ id, name }) => ({ id, name })) },
    } };
    render(<ProviderConnectionDialog initial={editing ? initial : undefined} focusAgent={agent} onSaved={vi.fn()} onClose={vi.fn()} />);
    if (editing) await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    else {
      await waitForInitialDialogFocus();
      fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Magpie' } });
      fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'http://127.0.0.1:1234/v1' } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' });
    if (!editing) for (const checkbox of screen.getAllByRole('checkbox')) fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    const save = editing ? customProviderMocks.updateCustomProvider : customProviderMocks.createCustomProvider;
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const saved = save.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes[agent]!.models).toEqual(discovered.map(model => expect.objectContaining(model)));
    const provider = { ...buildUserProvider(saved), connected: true };
    expect(provider.models[agent]!.map(model => model.id)).toEqual(discovered.map(model => model.id));
    expect(provider.models[agent]!.every(model => model.discoveredSource?.label === 'Channel A' && model.opaqueModelId)).toBe(true);
    const entries = unifiedModelEntries({ providers: [provider], agents: [agent] });
    expect(entries.map(entry => entry.capabilities[agent]!.wireModelId)).toEqual(discovered.map(model => model.id));
  });

  it('keeps the missing status only for models not rediscovered by a partial edit refresh', async () => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue('key');
    window.electronAPI.maker.fetchProviderModels = vi.fn().mockResolvedValue({
      ok: true, complete: false, models: [{ id: 'back', name: 'Back' }],
    });
    const initial: CustomProviderConfig = { id: 'gateway', name: 'Gateway', runtimes: {
      codex: { baseUrl: 'https://openrouter.ai/api/v1',
        models: ['gone', 'back'].map(id => ({ id, name: id, discoveredMetadata: {}, listedUpstream: true, missingUpstream: true })),
      },
    } };
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.codex!.models.filter(model => model.missingUpstream).map(model => model.id)).toEqual(['gone']);
  });

  it('clears a disappeared source and stale discoveredCost on successful refresh while retaining opaque identity and unlisted manual rows', async () => {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    window.electronAPI.maker.fetchProviderModels = vi.fn().mockResolvedValue({ ok: true, models: [
      { id: 'foo', name: 'foo', discoverySnapshotId: 'snapshot-no-source' },
    ] });
    const initial: CustomProviderConfig = { id: 'magpie-form', name: 'Magpie', auth: { method: 'none' }, runtimes: {
      codex: { baseUrl: 'http://127.0.0.1:1234/v1', models: [
        { ...discovered[1], discoveredCost: { input: 2, output: 8 } },
        { ...discovered[0], name: 'Manual override', discoveredCost: { input: 1, output: 4 } },
      ] },
    } };
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(customProviderMocks.readCustomProviderKey).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const models = customProviderMocks.updateCustomProvider.mock.calls[0][0].runtimes.codex.models;
    expect(models.find((model: { id: string }) => model.id === 'foo')).toMatchObject({ opaqueModelId: true, discoverySnapshotId: 'snapshot-no-source' });
    expect(models.find((model: { id: string }) => model.id === 'foo').discoveredSource).toBeUndefined();
    expect(models.find((model: { id: string }) => model.id === 'foo').discoveredCost).toBeUndefined();
    expect(models.find((model: { id: string }) => model.id === 'chatgpt/foo')).toMatchObject({
      ...discovered[0], name: 'Manual override', discoveredCost: { input: 1, output: 4 },
    });
  });
});

it.each(['unchanged', 'missing-source', 'changed-context-failure'] as const)('keeps automatic-discovery source receipts scoped to the current form context: %s', async scenario => {
  vi.useFakeTimers();
  try {
    const source = { kind: 'magpie' as const, providerId: 'channel-a', label: 'Channel A', snapshotId: 'auto-first' };
    const models = [{ id: 'chatgpt/foo', name: 'foo', opaqueModelId: true, discoveredSource: source, discoverySnapshotId: 'auto-first' }];
    const detectProvider = vi.fn().mockResolvedValue({ candidates: [], reason: 'insufficient_evidence', catalog: { ok: true, models } });
    window.electronAPI.maker.detectProvider = detectProvider;
    render(<ProviderConnectionDialog focusAgent="pi" onDetected={vi.fn()} onSaved={vi.fn()} onClose={vi.fn()} />);
    await act(async () => {});
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), { target: { value: 'https://gateway.example.test/v1' } });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'fake-first' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await selectDiscoveredModels();
    if (scenario !== 'unchanged') {
      detectProvider.mockResolvedValue({ candidates: [], reason: 'insufficient_evidence', catalog: scenario === 'missing-source'
        ? { ok: true, models: [{ id: 'chatgpt/foo', name: 'foo', discoverySnapshotId: 'auto-second' }] }
        : { ok: false, code: 'AUTH_INVALID' } });
      fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder'), { target: { value: 'fake-second' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    }
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), { target: { value: 'Gateway' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await act(async () => {});
    expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce();
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0].runtimes.pi.models[0];
    expect(saved).toMatchObject({ id: 'chatgpt/foo', opaqueModelId: true });
    expect(saved.discoveredSource).toEqual(scenario === 'unchanged' ? source : undefined);
    expect(saved.discoverySnapshotId).toBe(scenario === 'unchanged' ? 'auto-first' : scenario === 'missing-source' ? 'auto-second' : undefined);
  } finally { vi.useRealTimers(); }
});

describe('model summary and explicit model selection', () => {
  const fetched = Array.from({ length: 84 }, (_, index) => ({ id: `summary-${index}`, name: `Summary ${index}` }));
  const fetchLabel = 'settings.providers.custom.fetch.button';
  const selectedLabel = 'settings.providers.custom.fetch.selectedCount';
  const availableLabel = 'settings.providers.custom.fetch.availableCount';
  const fetchButton = () => screen.getByRole('button', { name: fetchLabel });
  async function openSummary(hasModel = false) {
    customProviderMocks.readCustomProviderKey.mockResolvedValue(null);
    const initial: CustomProviderConfig = { id: 'summary-fixture', name: 'Summary', auth: { method: 'none' }, runtimes: {
      codex: { baseUrl: 'http://127.0.0.1:1234/v1', models: hasModel ? [fetched[0]] : [] },
    } };
    window.electronAPI.maker.fetchProviderModels = vi.fn().mockResolvedValue({ ok: true, models: fetched });
    render(<ProviderConnectionDialog initial={initial} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitForInitialDialogFocus();
    return window.electronAPI.maker.fetchProviderModels;
  }

  it('starts without a fetch and reports fetched counts only after explicit selection', async () => {
    const fetch = await openSummary();
    expect(screen.getByText('settings.providers.custom.fetch.notFetched')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getAllByRole('button', { name: fetchLabel })).toHaveLength(1);
    fireEvent.click(fetchButton());
    const picker = await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
    expect(within(picker).getAllByRole('checkbox')).toHaveLength(84);
    fireEvent.click(within(picker).getByRole('checkbox', { name: /summary-0$/ }));
    fireEvent.click(within(picker).getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull());
    expect(screen.getByText(`${selectedLabel}:1`)).toBeTruthy();
    expect(screen.getByText(`${availableLabel}:84`)).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /summary-0$/ })).toBeNull();
  });

  it('allows clearing the selection and choosing again from the fetched catalog', async () => {
    await openSummary(true);
    fireEvent.click(fetchButton());
    const picker = await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
    fireEvent.click(within(picker).getByRole('button', { name: 'settings.providers.custom.fetch.clearAll' }));
    fireEvent.click(within(picker).getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull());
    expect(screen.getByText(`${selectedLabel}:0`)).toBeTruthy();
    expect(screen.getByText(`${availableLabel}:84`)).toBeTruthy();
    fireEvent.click(fetchButton());
    const reopened = await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
    expect(within(reopened).getAllByRole('checkbox').every(row => !(row as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(within(reopened).getByRole('checkbox', { name: /summary-1$/ }));
    fireEvent.click(within(reopened).getByRole('button', { name: 'settings.providers.custom.fetch.confirm' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull());
    expect(screen.getByText(`${selectedLabel}:1`)).toBeTruthy();
  });
  it.each(['response', 'exception'])('preserves selected models after a %s failure and cancel of a retry', async kind => {
    const fetch = vi.mocked(await openSummary(true));
    if (kind === 'response') fetch.mockResolvedValueOnce({ ok: false, code: 'TIMEOUT' });
    else fetch.mockRejectedValueOnce(new Error('fixture failure'));
    fireEvent.click(fetchButton());
    await screen.findByText('settings.providers.custom.fetch.retryFailed');
    expect(screen.getByText(`${selectedLabel}:1`)).toBeTruthy();
    fireEvent.click(fetchButton());
    const picker = await screen.findByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' });
    expect((within(picker).getByRole('checkbox', { name: /summary-0$/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(picker).getByRole('checkbox', { name: /summary-1$/ }));
    fireEvent.click(within(picker).getByRole('button', { name: 'settings.providers.custom.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull());
    expect(screen.getByText(`${selectedLabel}:1`)).toBeTruthy();
    expect(screen.getByText(`${availableLabel}:84`)).toBeTruthy();
  });

  it('does not revive a loading summary or apply a response for changed request inputs', async () => {
    const fetch = vi.mocked(await openSummary());
    let finish!: (value: unknown) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as never);
    fireEvent.click(fetchButton());
    const url = screen.getByDisplayValue('http://127.0.0.1:1234/v1');
    fireEvent.change(url, { target: { value: 'http://127.0.0.1:1235/v1' } });
    expect(screen.getByText('settings.providers.custom.fetch.notFetched')).toBeTruthy();
    await act(async () => finish({ ok: true, models: fetched }));
    fireEvent.change(url, { target: { value: 'http://127.0.0.1:1234/v1' } });
    expect(screen.getByText('settings.providers.custom.fetch.notFetched')).toBeTruthy();
    expect(fetchButton().hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull();
  });
});

describe('manual model context window', () => {
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterAll(() => { HTMLElement.prototype.scrollIntoView = originalScrollIntoView; });

  it('warns that a manual model window is unverified and keeps it optional on save', async () => {
    render(<ProviderConnectionDialog focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), {
      target: { value: 'Custom API' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), {
      target: { value: 'https://relay.example.test/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    expect(screen.getByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeTruthy();
    expect(screen.getByLabelText('settings.providers.connection.manualContextWindow')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualModel'), {
      target: { value: 'custom-chat' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    const savedModel = saved.runtimes.pi?.models[0];
    expect(savedModel).toEqual({ id: 'custom-chat', name: 'custom-chat' });
    expect('contextWindow' in (savedModel ?? {})).toBe(false);

    const projected = buildUserProvider(saved).models.pi?.[0];
    expect(projected?.contextWindow).toBe(500_000);
    expect(projected?.contextWindowVerified).not.toBe(true);
    expect(projected?.contextWindowExplicit).not.toBe(true);
  });

  it.each([
    ['500000', 500_000],
    ['1M', 1_000_000],
    ['20万', 200_000],
  ])('saves explicit manual context window %s as verified and explicit', async (input, expected) => {
    render(<ProviderConnectionDialog focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), {
      target: { value: 'Custom API' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), {
      target: { value: 'https://relay.example.test/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualModel'), {
      target: { value: 'custom-long' },
    });
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualContextWindow'), {
      target: { value: input },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.pi?.models[0]).toMatchObject({
      id: 'custom-long',
      name: 'custom-long',
      contextWindow: expected,
    });
    const projected = buildUserProvider(saved).models.pi?.[0];
    expect(projected).toMatchObject({
      contextWindow: expected,
      contextWindowVerified: true,
      contextWindowExplicit: true,
    });
  });

  it('rejects invalid manual context window values without clearing the draft', async () => {
    render(<ProviderConnectionDialog focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    const idInput = screen.getByLabelText('settings.providers.connection.manualModel') as HTMLInputElement;
    const ctxInput = screen.getByLabelText('settings.providers.connection.manualContextWindow') as HTMLInputElement;
    fireEvent.change(idInput, { target: { value: 'custom-chat' } });

    for (const bad of ['abc', '500', '200M']) {
      fireEvent.change(ctxInput, { target: { value: bad } });
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
      expect(ctxInput.getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByText('settings.providers.models.advanced.contextInvalid')).toBeTruthy();
      expect(idInput.value).toBe('custom-chat');
    }

    fireEvent.change(ctxInput, { target: { value: '256K' } });
    expect(ctxInput.getAttribute('aria-invalid')).not.toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(idInput.value).toBe('');
    expect(ctxInput.value).toBe('');
  });

  it('hides the unverified warning for a verified catalog model and keeps its existing window when left blank', async () => {
    const initial: CustomProviderConfig = {
      id: 'verified-conn',
      name: 'Verified',
      auth: { method: 'none' },
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:1234/v1',
          models: [{ id: 'verified-model', name: 'Verified', contextWindow: 128_000 }],
        },
      },
    };
    const projected = buildUserProvider(initial);
    render(
      <ProviderConnectionDialog
        initial={initial}
        catalogModels={projected.models}
        focusAgent="pi"
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitForInitialDialogFocus();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    expect(screen.getByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualModel'), {
      target: { value: 'verified-model' },
    });
    expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.pi?.models[0]?.contextWindow).toBe(128_000);
  });

  it.each([
    ['evaluation', undefined],
    ['rerank', undefined],
    ['image_edit', undefined],
    ['evaluation', 'chat'],
    ['rerank', 'chat'],
    ['image_edit', 'chat'],
  ] as const)('excludes inherited %s from manual context limits with prior mode %s', async (mode, priorMode) => {
    const initial: CustomProviderConfig = {
      id: 'mixed-conn',
      name: 'Mixed',
      auth: { method: 'none' },
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:1234/v1',
          models: [{ id: 'special', name: 'Special', mode: priorMode, discoveredMetadata: { mode } }],
        },
      },
    };
    render(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    const input = screen.getByLabelText('settings.providers.connection.manualModel');
    fireEvent.change(input, { target: { value: 'special' } });
    expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeNull();
    expect(screen.queryByLabelText('settings.providers.connection.manualContextWindow')).toBeNull();

    fireEvent.change(input, { target: { value: 'special,custom-chat' } });
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualContextWindow'), {
      target: { value: '128K' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(customProviderMocks.updateCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.updateCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.pi?.models[0].contextWindow).toBeUndefined();
    expect(saved.runtimes.pi?.models[1]).toMatchObject({ id: 'custom-chat', contextWindow: 128_000 });
  });

  it('excludes ID-only non-chat models from automatic context limits in simple add mode', async () => {
    render(<ProviderConnectionDialog onDetected={vi.fn()} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), {
      target: { value: 'Simple custom' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), {
      target: { value: 'https://simple.example.test/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    const ids = ['dall-e-3', 'text-embedding-3-small', 'reranker'];
    const input = screen.getByLabelText('settings.providers.connection.manualId');
    fireEvent.change(input, { target: { value: ids.join(',') } });
    expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeNull();
    expect(screen.queryByLabelText('settings.providers.connection.manualContextWindow')).toBeNull();

    fireEvent.change(input, { target: { value: [...ids, 'custom-chat'].join(',') } });
    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualContextWindow'), {
      target: { value: '1M' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    for (const id of ids) expect(screen.getByText(id)).toBeTruthy();
    expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverified')).toBeNull();
    expect(screen.queryByRole('button', { name: /editContextWindow/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await waitFor(() => expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.pi?.models).toEqual([
      ...ids.map((id) => ({ id, name: id })),
      { id: 'custom-chat', name: 'custom-chat', contextWindow: 1_000_000 },
    ]);
  });

  it('hides the unverified warning and context limit input for non-chat model types', async () => {
    const user = userEvent.setup();
    render(<ProviderConnectionDialog focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitForInitialDialogFocus();
    await user.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));
    expect(screen.getByLabelText('settings.providers.connection.manualContextWindow')).toBeTruthy();
    screen.getByRole('combobox', { name: 'settings.providers.custom.fields.modelType' }).focus();
    await user.keyboard('{ArrowDown}');
    await user.click(screen.getByRole('option', { name: 'newChat.modelSelector.category.tts' }));
    expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverifiedHint')).toBeNull();
    expect(screen.queryByLabelText('settings.providers.connection.manualContextWindow')).toBeNull();
  });

  it('warns on listed unverified models in simple add mode and lets the user fill or prefill context window', async () => {
    render(
      <ProviderConnectionDialog
        onDetected={vi.fn()}
        focusAgent="pi"
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'), {
      target: { value: 'Simple custom' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder'), {
      target: { value: 'https://simple.example.test/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.manualAdd' }));

    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualId'), {
      target: { value: 'manual-unknown' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.getByText('manual-unknown')).toBeTruthy();
    expect(screen.getByText('settings.providers.connection.manualContextWindowUnverified')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.editContextWindow manual-unknown' }));
    const ctxInput = screen.getByLabelText('settings.providers.connection.manualContextWindow');
    expect(document.activeElement).toBe(ctxInput);
    fireEvent.change(ctxInput, { target: { value: '500000' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverified')).toBeNull();

    fireEvent.change(screen.getByLabelText('settings.providers.connection.manualId'), {
      target: { value: 'manual-prefilled' },
    });
    fireEvent.change(ctxInput, { target: { value: '1M' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addModel' }));
    expect(screen.getByText('manual-prefilled')).toBeTruthy();
    expect(screen.queryByText('settings.providers.connection.manualContextWindowUnverified')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.connection.saveProvider' }));
    await waitFor(() => expect(customProviderMocks.createCustomProvider).toHaveBeenCalledOnce());
    const saved = customProviderMocks.createCustomProvider.mock.calls[0][0] as CustomProviderConfig;
    expect(saved.runtimes.pi?.models).toEqual([
      expect.objectContaining({ id: 'manual-unknown', contextWindow: 500_000 }),
      expect.objectContaining({ id: 'manual-prefilled', contextWindow: 1_000_000 }),
    ]);
    const projected = buildUserProvider(saved).models.pi!;
    expect(projected.map((m) => [m.id, m.contextWindow, m.contextWindowVerified, m.contextWindowExplicit])).toEqual([
      ['manual-unknown', 500_000, true, true],
      ['manual-prefilled', 1_000_000, true, true],
    ]);
  });
});
