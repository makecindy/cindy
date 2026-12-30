// @vitest-environment jsdom

import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildUserProvider, isModelSelectableForNewRoute, type AgentKind, type CustomProviderConfig, type PiModelApi, type ProviderPreset } from '@cindy/model-providers';
import { collectModelDiscoveryPagesWithStatus } from '../../main/maker-host/model-discovery-pages';

const i18nState = vi.hoisted(() => ({ language: 'zh-TW' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: i18nState.language },
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/lib/customProviderId', () => ({
  uniqueCustomProviderId: () => 'localized-provider',
}));

vi.mock('@/lib/customProviders', () => ({
  setCustomProviderModelPiApi: vi.fn(
    (models: Array<Record<string, unknown>>, index: number, piApi?: string) =>
      models.map((model, modelIndex) => {
        if (modelIndex !== index) return model;
        const next = { ...model };
        if (piApi) next.piApi = piApi;
        else delete next.piApi;
        return next;
      }),
  ),
  createCustomProvider: vi.fn(async () => undefined),
  customProviderWireProtocolForSave: vi.fn(
    (agent: string, wireProtocol: string, defaultWireProtocol: string) =>
      agent === 'pi' || wireProtocol !== defaultWireProtocol ? wireProtocol : undefined,
  ),
  piCatalogProviderIdAfterRouteEdit: (
    _agent: string,
    previous: { baseUrl: string; wireProtocol: string; piCatalogProviderId?: string },
    next: { baseUrl: string; wireProtocol: string; piCatalogProviderId?: string },
  ) =>
    next.piCatalogProviderId === previous.piCatalogProviderId &&
    (next.baseUrl !== previous.baseUrl || next.wireProtocol !== previous.wireProtocol)
      ? undefined
      : next.piCatalogProviderId,
  readCustomProviderKey: vi.fn(),
  replaceCustomProviderModelId: vi.fn(),
  setCustomProviderModelReasoning: vi.fn(),
  setCustomProviderModelReasoningEffort: vi.fn(),
  setCustomProviderModelSupportsImageInput: vi.fn(),
  updateCustomProvider: vi.fn(),
}));

import {
  ProviderConnectionDialog,
} from '@/components/settings/ProviderConnectionDialog';
import { toast } from '@/lib/toast';
import { createCustomProvider, readCustomProviderKey, updateCustomProvider } from '@/lib/customProviders';

const localizedPreset: ProviderPreset = {
  id: 'localized-provider',
  name: '简体供应商',
  nameEn: 'English Provider',
  nameZhTW: '繁體供應商',
  authMethod: 'none',
  runtimes: {
    codex: {
      baseUrl: 'http://127.0.0.1:4000/v1',
      models: [
        {
          id: 'local-model',
          name: 'Local Model',
          route: {
            baseUrl: 'http://127.0.0.1:4000/v1',
            wireProtocol: 'openai-responses',
            requestPath: '/responses',
          },
        },
      ],
    },
  },
};

const piProtocolPreset: ProviderPreset = {
  id: 'pi-protocol-preset',
  name: 'PI Protocol Preset',
  nameEn: 'PI Protocol Preset',
  authMethod: 'none',
  runtimes: {
    pi: {
      baseUrl: 'http://127.0.0.1:4001/v1',
      wireProtocol: 'openai-responses',
      models: [
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          piApi: 'openai-responses',
        },
      ],
    },
  },
};

const legacyMissingPiProtocolPreset: ProviderPreset = {
  id: 'legacy-missing-pi-protocol',
  name: 'Legacy Missing Pi Protocol',
  authMethod: 'none',
  runtimes: {
    'claude-code': {
      baseUrl: 'http://127.0.0.1:4010/anthropic',
      models: [{ id: 'model-a', name: 'Model A' }],
    },
    pi: {
      baseUrl: 'http://127.0.0.1:4010/pi',
      models: [{ id: 'model-a', name: 'Model A' }],
    },
  },
};

function renderDialog(onClose = vi.fn()) {
  return {
    onClose,
    ...render(<ProviderConnectionDialog onSaved={vi.fn()} onClose={onClose} existingIds={[]} />),
  };
}

async function findReadyPresetTrigger() {
  const trigger = await screen.findByRole('button', {
    name: 'settings.providers.custom.presets.label',
  });
  await waitFor(() => {
    expect(document.activeElement).toBe(
      screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder'),
    );
  });
  return trigger;
}

function dispatchEscape(
  target: Document | Element,
  init: { isComposing?: boolean; keyCode?: number } = {},
) {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    composed: true,
    isComposing: Boolean(init.isComposing),
  });
  if (init.keyCode !== undefined) {
    const keyCode = init.keyCode;
    for (const prop of ['keyCode', 'which'] as const) {
      Object.defineProperty(event, prop, {
        configurable: true,
        get: () => keyCode,
      });
    }
  }
  target.dispatchEvent(event);
}

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: {
      listProviderPresets: vi.fn(async () => ({
        presets: [localizedPreset, piProtocolPreset, legacyMissingPiProtocolPreset],
      })),
      fetchProviderModels: vi.fn(async () => ({
        ok: true,
        models: [
          { id: 'local-model', name: 'Local Model' },
          { id: 'new-model', name: 'New Model' },
        ],
      })),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ProviderConnectionDialog preset locale ownership', () => {
  it.each([
    ['zh-TW', '繁體供應商'],
    ['en', 'English Provider'],
  ])(
    'uses presetDisplayName for menu, trigger, prefill, and saved name in %s',
    async (locale, expectedName) => {
      i18nState.language = locale;
      renderDialog();

      const trigger = await findReadyPresetTrigger();
      expect(trigger.textContent).toContain('settings.providers.custom.presets.placeholder');

      fireEvent.click(trigger);
      const option = await screen.findByRole('option', { name: expectedName });
      fireEvent.click(option);

      await waitFor(() => {
        expect(trigger.textContent).toContain(expectedName);
        expect(screen.getByDisplayValue(expectedName)).not.toBeNull();
      });

      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
      expect(vi.mocked(createCustomProvider).mock.calls[0][0].name).toBe(expectedName);
    },
  );

  it('skips a legacy preset Pi runtime instead of guessing Chat', async () => {
    renderDialog();
    const trigger = await findReadyPresetTrigger();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('option', { name: 'Legacy Missing Pi Protocol' }));

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.pi).toBeUndefined();
  });

  it('dismisses only the topmost preset menu on Escape and preserves unsaved form edits', async () => {
    i18nState.language = 'zh-TW';
    const { onClose } = renderDialog();

    const trigger = await findReadyPresetTrigger();

    const heading = screen.getByRole('heading', {
      name: 'settings.providers.custom.dialog.createTitle',
    });
    expect(heading.parentElement?.parentElement?.querySelector('button')).toBeNull();

    const nameInput = screen.getByPlaceholderText(
      'settings.providers.custom.fields.namePlaceholder',
    );
    fireEvent.change(nameInput, { target: { value: 'Unsaved provider' } });
    fireEvent.click(trigger);
    expect(await screen.findByRole('option', { name: '繁體供應商' })).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('option', { name: '繁體供應商' })).toBeNull();
    expect(screen.getByDisplayValue('Unsaved provider')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('does not close the provider form on a scrim gesture', async () => {
    i18nState.language = 'zh-TW';
    const { onClose } = renderDialog();

    const trigger = await findReadyPresetTrigger();
    fireEvent.click(trigger);
    expect(await screen.findByRole('option', { name: '繁體供應商' })).not.toBeNull();

    const scrim = document.querySelector('[data-custom-provider-dialog-scrim]')!;
    fireEvent.pointerDown(scrim);
    expect(screen.getByRole('option', { name: '繁體供應商' })).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.pointerDown(scrim);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('settings.providers.custom.cancel'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('does not consume runtime tab or input pointerdowns while a child layer is open', async () => {
    i18nState.language = 'zh-TW';
    const { onClose } = renderDialog();

    const trigger = await screen.findByRole('button', {
      name: 'settings.providers.custom.presets.label',
    });
    const openPresetMenu = async () => {
      fireEvent.click(trigger);
      expect(await screen.findByRole('option', { name: '繁體供應商' })).not.toBeNull();
    };

    await openPresetMenu();
    const piTab = screen.getByRole('tab', {
      name: 'settings.providers.custom.protocol.pi',
    });
    const tabPointerDown = createEvent.pointerDown(piTab, { button: 0 });
    fireEvent(piTab, tabPointerDown);
    expect(tabPointerDown.defaultPrevented).toBe(false);
    fireEvent.click(piTab);
    expect(piTab.getAttribute('aria-selected')).toBe('true');

    await openPresetMenu();
    const baseUrl = screen.getByPlaceholderText(
      'settings.providers.custom.fields.baseUrlPlaceholder',
    );
    const inputPointerDown = createEvent.pointerDown(baseUrl, { button: 0 });
    fireEvent(baseUrl, inputPointerDown);
    expect(inputPointerDown.defaultPrevented).toBe(false);
    fireEvent.change(baseUrl, { target: { value: 'https://runtime.example.test/v1' } });
    expect((baseUrl as HTMLInputElement).value).toBe('https://runtime.example.test/v1');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps Cancel as a direct form dismissal without a duplicate top-right button', async () => {
    i18nState.language = 'zh-TW';
    const { onClose } = renderDialog();

    await findReadyPresetTrigger();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.cancel' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });



  it('keeps an existing model route through fetch picker confirmation and save', async () => {
    i18nState.language = 'zh-TW';
    renderDialog();

    const trigger = await findReadyPresetTrigger();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('option', { name: '繁體供應商' }));
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', {
      name: 'settings.providers.custom.fetch.pickerTitle',
    });
    fireEvent.click(
      screen.getByRole('button', { name: /settings\.providers\.custom\.fetch\.confirm/ }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', {
          name: 'settings.providers.custom.fetch.pickerTitle',
        }),
      ).toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.codex?.models[0]).toEqual({
      discoveredMetadata: {},
      nameExplicit: false,
      id: 'local-model',
      name: 'Local Model',
      route: {
        baseUrl: 'http://127.0.0.1:4000/v1',
        wireProtocol: 'openai-responses',
        requestPath: '/responses',
      },
    });
  });

  it.each([
    ['settings.providers.custom.wireProtocol.piChat', 'openai-chat'],
    ['settings.providers.custom.wireProtocol.piAnthropic', 'anthropic-messages'],
  ] as const)(
    'hides %s for a bound PI preset and preserves its model override',
    async (buttonName, _wireProtocol) => {
      i18nState.language = 'en';
      renderDialog();

      fireEvent.click(await findReadyPresetTrigger());
      fireEvent.click(await screen.findByRole('option', { name: 'PI Protocol Preset' }));
      const piTab = screen.getByRole('tab', { name: 'settings.providers.custom.protocol.pi' });
      fireEvent.click(piTab);
      await waitFor(() => expect(piTab.getAttribute('aria-selected')).toBe('true'));
      expect(screen.queryByRole('button', { name: buttonName })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

      await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
      expect(vi.mocked(createCustomProvider).mock.calls[0][0].runtimes.pi).toMatchObject({
        catalogPresetId: piProtocolPreset.id,
        wireProtocol: 'openai-responses',
        models: [
          {
            id: 'deepseek-v4-pro',
            name: 'DeepSeek V4 Pro',
            piApi: 'openai-responses',
          },
        ],
      });
    },
  );





  it.each([
    ['isComposing', { isComposing: true }],
    ['keyCode 229', { keyCode: 229 }],
  ])('keeps IME Escape inside composition for %s', async (_label, eventInit) => {
    i18nState.language = 'zh-TW';
    const { onClose } = renderDialog();

    const trigger = await findReadyPresetTrigger();
    fireEvent.click(trigger);
    expect(await screen.findByRole('option', { name: '繁體供應商' })).not.toBeNull();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });

    dispatchEscape(document, eventInit);
    expect(screen.getByRole('option', { name: '繁體供應商' })).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('dismisses the model picker before the underlying form on Escape', async () => {
    i18nState.language = 'zh-TW';
    const { onClose } = renderDialog();

    const trigger = await findReadyPresetTrigger();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('option', { name: '繁體供應商' }));

    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    expect(
      await screen.findByRole('heading', {
        name: 'settings.providers.custom.fetch.pickerTitle',
      }),
    ).not.toBeNull();

    const staleLayerListener = vi.fn((event: KeyboardEvent) => event.preventDefault());
    document.addEventListener('keydown', staleLayerListener, true);
    try {
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() =>
        expect(
          screen.queryByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' }),
        ).toBeNull(),
      );
      expect(staleLayerListener).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    } finally {
      document.removeEventListener('keydown', staleLayerListener, true);
    }
  });

  it('keeps model picker selections on its scrim gesture until explicitly cancelled', async () => {
    i18nState.language = 'zh-TW';
    const { onClose } = renderDialog();

    const trigger = await findReadyPresetTrigger();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('option', { name: '繁體供應商' }));
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));

    const pickerHeading = await screen.findByRole('heading', {
      name: 'settings.providers.custom.fetch.pickerTitle',
    });
    const pickerDialog = pickerHeading.closest('[role="dialog"]') as HTMLElement;
    const checkbox = within(pickerDialog).getByRole('checkbox', { name: /Local Model/ });
    fireEvent.click(checkbox);
    const selected = checkbox.getAttribute('aria-checked');
    const pickerScrim = pickerDialog.parentElement;
    expect(pickerScrim).not.toBeNull();
    fireEvent.pointerDown(pickerScrim as Element);

    expect(
      screen.getByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' }),
    ).not.toBeNull();
    expect(checkbox.getAttribute('aria-checked')).toBe(selected);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(within(pickerDialog).getByRole('button', { name: 'settings.providers.custom.cancel' }));
    expect(screen.queryByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});


describe('ProviderConnectionDialog name search', () => {
  it('keeps the form mounted until an in-flight save completes instead of navigating to a supplier', async () => {
    let completeSave!: () => void;
    vi.mocked(createCustomProvider).mockImplementationOnce(() => new Promise<Awaited<ReturnType<typeof createCustomProvider>>>(resolve => { completeSave = () => resolve({ ok: true }); }));
    const onSelect = vi.fn();
    const onSaved = vi.fn();
    render(<ProviderConnectionDialog onSaved={onSaved} onClose={vi.fn()} onSelectProvider={onSelect} />);
    fireEvent.click(await findReadyPresetTrigger());
    fireEvent.click(await screen.findByRole('option', { name: '繁體供應商' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(createCustomProvider).toHaveBeenCalledTimes(1));
    const input = screen.getByRole('combobox');
    fireEvent.focus(input);
    const option = screen.queryByRole('option', { name: /繁體供應商/ });
    if (option) fireEvent.click(option);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => completeSave());
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(createCustomProvider).toHaveBeenCalledTimes(1);
  });

  it('selects the existing preset entry without applying it to the custom draft', async () => {
    const onSelect = vi.fn();
    render(<ProviderConnectionDialog onSaved={vi.fn()} onClose={vi.fn()} onSelectProvider={onSelect} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'english' } });
    const option = await screen.findByRole('option', { name: /繁體供應商/ });
    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith({ kind: 'preset', presetId: localizedPreset.id });
    expect((input as HTMLInputElement).value).toBe('english');
    expect(createCustomProvider).not.toHaveBeenCalled();
  });
  it('keeps free text, closes search before the form, and preserves the draft while suspended', async () => {
    const onClose = vi.fn();
    const props = { onSaved: vi.fn(), onClose, onSelectProvider: vi.fn() };
    const { rerender } = render(<ProviderConnectionDialog {...props} />);
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'my private gateway' } });
    expect(await screen.findByRole('listbox')).toBeTruthy();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    rerender(<ProviderConnectionDialog {...props} suspended />);
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    rerender(<ProviderConnectionDialog {...props} />);
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('my private gateway');
  });
});

describe('ProviderConnectionDialog key replacement scope', () => {
  const initial: CustomProviderConfig = {
    id: 'key-scope-fixture', name: 'Key scope fixture', auth: { method: 'apiKey' },
    runtimes: {
      'claude-code': { baseUrl: 'https://fixture.example/anthropic', models: [{ id: 'model-a', name: 'Model A' }] },
      codex: { baseUrl: 'https://fixture.example/responses', wireProtocol: 'openai-chat',
        headers: { 'X-Route': 'codex' }, models: [{ id: 'model-b', name: 'Model B' }] },
      pi: { baseUrl: 'https://fixture.example/chat', wireProtocol: 'openai-chat',
        models: [{ id: 'model-c', name: 'Model C', piApi: 'openai-completions' }] },
    },
  };
  const scopeLabel = 'settings.providers.custom.keySync.title';
  const keyInput = () => screen.getByLabelText('settings.providers.custom.fields.apiKey');
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
  async function open(focusAgent: AgentKind = 'claude-code', config = initial) {
    vi.mocked(readCustomProviderKey).mockImplementation(async (_id, agent) =>
      agent === 'pi' ? 'fake-independent-key' : 'fake-shared-key');
    const onClose = vi.fn();
    render(<ProviderConnectionDialog initial={config} focusAgent={focusAgent} onSaved={vi.fn()} onClose={onClose} />);
    await waitFor(() => expect((keyInput() as HTMLInputElement).value).toBe(
      focusAgent === 'pi' ? 'fake-independent-key' : 'fake-shared-key'));
    return onClose;
  }
  async function saved() {
    await waitFor(() => expect(updateCustomProvider).toHaveBeenCalledTimes(1));
    return vi.mocked(updateCustomProvider).mock.calls[0];
  }

  it.each(['timeout', 'empty'] as const)('saves the correct chat and image outputs after an editor refresh with an image catalog %s', async phase => {
    const baseUrl = 'https://openrouter.ai/api/v1';
    const row = (id: string, output: string[]) => ({ id, architecture: { input_modalities: ['text'], output_modalities: output } });
    const listing = await collectModelDiscoveryPagesWithStatus({
      data: [row('fixture/prism', ['text']), row('fixture/plain', ['text'])],
    }, baseUrl + '/models', async url => {
      if (phase === 'timeout' && url.endsWith('=image')) throw new Error('image catalog unavailable');
      return { data: [] };
    });
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true, models: listing.models!, complete: listing.complete,
    });
    await open('pi', { id: 'studio', name: 'Studio', runtimes: { pi: {
      baseUrl, wireProtocol: 'openai-chat',
      models: [
        { id: 'fixture/prism', name: 'Prism', defaultEnabled: false, discoveredMetadata: {
          mode: 'image_generation', modalities: { input: ['text'], output: ['text', 'image'] },
        } },
        { id: 'fixture/plain', name: 'Plain' },
      ],
    } } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' });
    fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.custom\.fetch\.confirm/ }));
    save();
    const [config] = await saved();
    const provider = buildUserProvider(config);
    expect(provider.models.pi!.filter(m => isModelSelectableForNewRoute(m, { userProvider: true })).map(m => m.id))
      .toEqual(['fixture/prism', 'fixture/plain']);
    expect((provider.imageModels ?? []).map(m => m.id)).toEqual(phase === 'timeout' ? ['fixture/prism'] : []);
    const prism = config.runtimes.pi!.models.find(m => m.id === 'fixture/prism')!;
    expect(prism.defaultEnabled).toBe(false);
    expect(prism.discoveredMetadata?.mode).toBe(phase === 'timeout' ? 'image_generation' : 'chat');
    expect(provider.models.pi!.find(model => model.id === prism.id)?.mode)
      .toBe(phase === 'timeout' ? 'image_generation' : 'chat');
    expect(prism.discoveredMetadata?.modalities?.output).toEqual(phase === 'timeout' ? ['text', 'image'] : ['text']);
  });

  it('keeps a mixed model chat-selectable when the API key changes before an incomplete image catalog refresh', async () => {
    const baseUrl = 'https://openrouter.ai/api/v1';
    const row = { id: 'fixture/prism', architecture: { input_modalities: ['text'], output_modalities: ['text'] } };
    const listing = await collectModelDiscoveryPagesWithStatus({ data: [row] }, baseUrl + '/models', async url => {
      if (url.endsWith('=image')) throw new Error('image catalog unavailable');
      return { data: [] };
    });
    vi.mocked(window.electronAPI.maker.fetchProviderModels).mockResolvedValue({
      ok: true, models: listing.models!, complete: listing.complete,
    });
    await open('pi', { id: 'studio', name: 'Studio', runtimes: { pi: {
      baseUrl, wireProtocol: 'openai-chat',
      models: [{ id: 'fixture/prism', name: 'Prism', discoveredMetadata: {
        mode: 'image_generation', modalities: { input: ['text'], output: ['text', 'image'] },
      } }],
    } } });
    fireEvent.change(keyInput(), { target: { value: 'changed-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await screen.findByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' });
    fireEvent.click(screen.getByRole('button', { name: /settings\.providers\.custom\.fetch\.confirm/ }));
    save();
    const [config] = await saved();
    const provider = buildUserProvider(config);
    expect(provider.models.pi!.filter(m => isModelSelectableForNewRoute(m, { userProvider: true })).map(m => m.id))
      .toEqual(['fixture/prism']);
    expect((provider.imageModels ?? []).map(m => m.id)).toEqual(['fixture/prism']);
    const prism = config.runtimes.pi!.models.find(m => m.id === 'fixture/prism')!;
    expect(prism.discoveredMetadata?.mode).toBe('image_generation');
    expect(prism.discoveredMetadata?.modalities?.output).toEqual(['text', 'image']);
  });

  it('keeps a late editor catalog from a closed connection out of the next saved connection', async () => {
    const baseUrl = 'https://openrouter.ai/api/v1';
    const config = (id: string): CustomProviderConfig => ({ id, name: id, runtimes: {
      pi: { baseUrl, wireProtocol: 'openai-chat', models: [{ id: 'shared-id', name: id }] },
    } });
    let release!: () => void;
    const fetch = vi.mocked(window.electronAPI.maker.fetchProviderModels);
    fetch.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ ok: true, models: [{ id: 'shared-id', name: 'Old discovery', discoveredMetadata: {
        mode: 'image_generation', modalities: { input: ['text'], output: ['text', 'image'] },
      } }] });
    }));
    await open('pi', config('studio-a'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.fetch.button' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    cleanup();
    await open('pi', config('studio-b'));
    await act(async () => release());
    expect(screen.queryByRole('heading', { name: 'settings.providers.custom.fetch.pickerTitle' })).toBeNull();
    save();
    const [updated] = await saved();
    expect(updated.id).toBe('studio-b');
    expect(updated.runtimes.pi?.models).toEqual([{ id: 'shared-id', name: 'studio-b' }]);
    expect(buildUserProvider(updated).imageModels ?? []).toEqual([]);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('updates selected keys from %s without changing runtime configuration', async (source) => {
    await open(source);
    expect(screen.queryByRole('group', { name: scopeLabel })).toBeNull();
    fireEvent.change(keyInput(), { target: { value: 'fake-replacement-key' } });
    const scope = screen.getByRole('group', { name: scopeLabel });
    const targets = within(scope).getAllByRole('checkbox') as HTMLInputElement[];
    expect(targets.map(input => input.checked)).toEqual(source === 'pi' ? [false, false] : [true, false]);
    for (const input of targets) if (!input.checked) fireEvent.click(input);
    save();
    const [config, keys] = await saved();
    expect(keys).toEqual({ 'claude-code': 'fake-replacement-key', codex: 'fake-replacement-key', pi: 'fake-replacement-key' });
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      expect(config.runtimes[agent]).toMatchObject(initial.runtimes[agent]!);
    }
  });

  it('keeps a different key and honors deselecting an originally shared key', async () => {
    await open();
    fireEvent.change(keyInput(), { target: { value: 'fake-replacement-key' } });
    fireEvent.click(within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0]);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-replacement-key' });
  });

  it('preserves a key independently edited before replacing another engine key', async () => {
    await open('codex');
    fireEvent.change(keyInput(), { target: { value: 'fake-codex-draft' } });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    fireEvent.change(keyInput(), { target: { value: 'fake-replacement-key' } });
    const scope = screen.getByRole('group', { name: scopeLabel });
    expect(within(scope).queryByRole('checkbox', { name: /settings.providers.custom.protocol.codex/ })).toBeNull();
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-replacement-key', codex: 'fake-codex-draft' });
  });

  it.each([true, false])('retains an earlier sync selection (%s) while independently editing Pi', async (selected) => {
    await open();
    fireEvent.change(keyInput(), { target: { value: 'fake-cc-new-key' } });
    const codex = within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0];
    if (!selected) fireEvent.click(codex);
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.pi' }));
    fireEvent.change(keyInput(), { target: { value: 'fake-pi-new-key' } });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    expect((within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(selected);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-cc-new-key', pi: 'fake-pi-new-key',
      ...(selected ? { codex: 'fake-cc-new-key' } : {}) });
  });

  it('lets an explicit later selection reassign a target without overwriting either source key', async () => {
    await open();
    fireEvent.change(keyInput(), { target: { value: 'fake-cc-new-key' } });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.pi' }));
    fireEvent.change(keyInput(), { target: { value: 'fake-pi-new-key' } });
    const codex = within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0];
    expect((codex as HTMLInputElement).checked).toBe(false);
    fireEvent.click(codex);
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    expect((within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(false);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-cc-new-key', codex: 'fake-pi-new-key', pi: 'fake-pi-new-key' });
  });

  it('does not synchronize a draft key from a source runtime removed before saving', async () => {
    await open();
    fireEvent.change(keyInput(), { target: { value: 'fake-cc-new-key' } });
    fireEvent.change(screen.getByLabelText('settings.providers.custom.fields.baseUrl'), {
      target: { value: '' },
    });
    expect(screen.queryByRole('group', { name: scopeLabel })).toBeNull();
    save();
    const [config, keys] = await saved();
    expect(config.runtimes['claude-code']).toBeUndefined();
    expect(keys).toEqual({});
  });

  it.each(['before', 'after'] as const)('saves only the source key when its URL changes %s the key edit', async (order) => {
    await open();
    const changeSourceUrl = () => fireEvent.change(screen.getByLabelText('settings.providers.custom.fields.baseUrl'), {
      target: { value: 'https://other.fixture.example/anthropic' },
    });
    if (order === 'before') changeSourceUrl();
    fireEvent.change(keyInput(), { target: { value: 'fake-other-endpoint-key' } });
    if (order === 'after') {
      expect(within(screen.getByRole('group', { name: scopeLabel })).getByRole('checkbox', {
        name: /settings.providers.custom.protocol.codex/,
      })).toHaveProperty('checked', true);
      changeSourceUrl();
    }
    const scope = screen.queryByRole('group', { name: scopeLabel });
    save();
    const [config, keys] = await saved();
    expect(keys).toEqual({ 'claude-code': 'fake-other-endpoint-key' });
    expect(scope).toBeNull();
    expect(config.runtimes['claude-code']?.baseUrl).toBe('https://other.fixture.example/anthropic');
    expect(config.runtimes.codex).toMatchObject(initial.runtimes.codex!);
  });

  it('releases a stale source claim when another source takes the target after a revert', async () => {
    vi.mocked(readCustomProviderKey).mockResolvedValue('fake-shared-key');
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect((keyInput() as HTMLInputElement).value).toBe('fake-shared-key'));
    fireEvent.change(keyInput(), { target: { value: 'fake-cc-new-key' } });
    fireEvent.change(keyInput(), { target: { value: 'fake-shared-key' } });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.pi' }));
    fireEvent.change(keyInput(), { target: { value: 'fake-pi-new-key' } });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    fireEvent.change(keyInput(), { target: { value: 'fake-cc-new-key' } });
    expect((within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(false);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-cc-new-key', codex: 'fake-pi-new-key', pi: 'fake-pi-new-key' });
  });

  it('cancels only the independently edited target while preserving other synchronization choices', async () => {
    await open();
    fireEvent.change(keyInput(), { target: { value: 'fake-cc-new-key' } });
    fireEvent.click(within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[1]);
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    fireEvent.change(keyInput(), { target: { value: 'fake-codex-new-key' } });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    expect((within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-cc-new-key', codex: 'fake-codex-new-key', pi: 'fake-cc-new-key' });
  });

  it('hides synchronization when reverting or clearing the key and cancels without a write', async () => {
    const onClose = await open();
    fireEvent.change(keyInput(), { target: { value: 'fake-replacement-key' } });
    expect(screen.getByRole('group', { name: scopeLabel })).not.toBeNull();
    fireEvent.change(keyInput(), { target: { value: 'fake-shared-key' } });
    expect(screen.queryByRole('group', { name: scopeLabel })).toBeNull();
    fireEvent.change(keyInput(), { target: { value: '' } });
    expect(screen.queryByRole('group', { name: scopeLabel })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.cancel' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });

  it.each(['missing', 'unreadable', 'changed-endpoint'] as const)('excludes a %s target from synchronization', async (kind) => {
    const config = structuredClone(initial);
    if (kind === 'missing') delete config.runtimes.pi;
    await open('claude-code', config);
    if (kind === 'unreadable') {
      cleanup();
      vi.mocked(readCustomProviderKey).mockImplementation(async (_id, agent) => {
        if (agent === 'pi') throw new Error('Fixture key unavailable');
        return 'fake-shared-key';
      });
      render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect((keyInput() as HTMLInputElement).value).toBe('fake-shared-key'));
    }
    if (kind === 'changed-endpoint') {
      fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.pi' }));
      fireEvent.change(screen.getByLabelText('settings.providers.custom.fields.baseUrl'), {
        target: { value: 'https://other.example/chat' },
      });
      fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    }
    fireEvent.change(keyInput(), { target: { value: 'fake-replacement-key' } });
    expect(within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')).toHaveLength(1);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-replacement-key', codex: 'fake-replacement-key' });
  });

  it('waits for credential hydration without overwriting a key already typed', async () => {
    let resolvePi!: (key: string) => void;
    const pendingPi = new Promise<string>(resolve => { resolvePi = resolve; });
    vi.mocked(readCustomProviderKey).mockImplementation(async (_id, agent) =>
      agent === 'pi' ? pendingPi : 'fake-shared-key');
    render(<ProviderConnectionDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(keyInput(), { target: { value: 'fake-replacement-key' } });
    expect(screen.queryByRole('group', { name: scopeLabel })).toBeNull();
    await act(async () => resolvePi('fake-shared-key'));
    expect((keyInput() as HTMLInputElement).value).toBe('fake-replacement-key');
    expect(within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')
      .every(input => (input as HTMLInputElement).checked)).toBe(true);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-replacement-key', codex: 'fake-replacement-key', pi: 'fake-replacement-key' });
  });

  it('keeps the first source claim when multiple keys are typed before hydration completes', async () => {
    let resolvePi!: (key: string) => void;
    const pendingPi = new Promise<string>(resolve => { resolvePi = resolve; });
    vi.mocked(readCustomProviderKey).mockImplementation(async (_id, agent) =>
      agent === 'pi' ? pendingPi : 'fake-shared-key');
    render(<ProviderConnectionDialog initial={initial} focusAgent="pi" onSaved={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(keyInput(), { target: { value: 'fake-pi-new-key' } });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    fireEvent.change(keyInput(), { target: { value: 'fake-cc-new-key' } });
    await act(async () => resolvePi('fake-shared-key'));
    expect((within(screen.getByRole('group', { name: scopeLabel })).getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(false);
    save();
    expect((await saved())[1]).toEqual({ 'claude-code': 'fake-cc-new-key', codex: 'fake-pi-new-key', pi: 'fake-pi-new-key' });
  });
});

describe('ProviderConnectionDialog realtime voice URL guidance', () => {
  const hint = 'settings.providers.connection.realtimeHttpsRequired';
  const http = 'http://gateway.example/v1';
  const modalities = { input: ['audio'], output: ['audio'] };

  async function open(models: NonNullable<CustomProviderConfig['runtimes']['codex']>['models']) {
    vi.mocked(readCustomProviderKey).mockResolvedValue('fixture-key');
    await act(async () => {
      render(<ProviderConnectionDialog
        initial={{ id: 'gateway', name: 'Example Gateway', runtimes: { codex: { baseUrl: http, models } } }}
        focusAgent="codex" onSaved={vi.fn()} onClose={vi.fn()}
      />);
    });
    return screen.getByLabelText('settings.providers.custom.fields.baseUrl');
  }

  it('explains the non-loopback HTTP block and removes the hint for HTTPS and loopback HTTP', async () => {
    const input = await open([{ id: 'voice', name: 'Voice', mode: 'realtime', modalities }]);
    expect(input.getAttribute('aria-describedby')).toBe(screen.getByText(hint).id);
    expect(input.getAttribute('aria-invalid')).toBeNull();
    for (const url of ['https://gateway.example/v1', 'http://localhost:8080/v1', 'http://127.0.0.1:8080/v1', 'http://[::1]:8080/v1']) {
      fireEvent.change(input, { target: { value: url } });
      expect(screen.queryByText(hint)).toBeNull();
    }
    fireEvent.change(input, { target: { value: http } });
    expect(screen.getByText(hint)).toBeTruthy();
  });

  it('does not show realtime voice guidance for unrelated models on the same HTTP connection', async () => {
    await open([
      { id: 'chat', name: 'Chat', mode: 'chat' },
      { id: 'dictation', name: 'Dictation', mode: 'realtime', modalities: { input: ['audio'], output: ['text'] } },
      { id: 'speech', name: 'Speech', mode: 'audio_speech' },
    ]);
    expect(screen.queryByText(hint)).toBeNull();
  });
});

describe.each(['add', 'edit'])('ProviderConnectionDialog no-auth URLs (%s)', mode => {
  const prefix = 'settings.providers.custom.';
  const local = 'http://127.0.0.1:11434';
  const click = (action: string) => fireEvent.click(screen.getByRole('button', { name: prefix + action }));

  async function open(baseUrl: string) {
    const maker = window.electronAPI.maker;
    maker.testProviderConnection = vi.fn(async () => ({ ok: false, latencyMs: 1, detail: 'unreachable' }));
    const runtimes = { codex: { baseUrl, models: [{ id: 'model-a', name: 'Model A' }] } };
    if (mode === 'add') {
      i18nState.language = 'en';
      vi.mocked(maker.listProviderPresets).mockResolvedValue({ presets: [{ ...localizedPreset, runtimes }] });
      renderDialog();
      fireEvent.click(await findReadyPresetTrigger());
      fireEvent.click(await screen.findByRole('option', { name: 'English Provider' }));
    } else {
      const initial: CustomProviderConfig = {
        id: 'local', name: 'Local', auth: { method: 'none' },
        runtimes: { codex: { ...runtimes.codex, baseUrl: 'http://localhost:4000' } },
      };
      render(<ProviderConnectionDialog initial={initial} focusAgent="codex" onSaved={vi.fn()} onClose={vi.fn()} />);
    }
    fireEvent.click(await screen.findByRole('tab', { name: prefix + 'protocol.codex' }));
    const input = screen.getByLabelText(prefix + 'fields.baseUrl');
    if (mode === 'edit') fireEvent.change(input, { target: { value: baseUrl } });
    expect((input as HTMLInputElement).value).toBe(baseUrl);
    return maker;
  }

  it.each([
    ['http://192.168.1.20:11434', 'noAuthLoopbackOnly'],
    ['http://', 'baseUrlInvalid'],
    ['ftp://example.org', 'baseUrlInvalid'],
  ])('explains why %s is blocked before any request or write', async (baseUrl, reason) => {
    const maker = await open(baseUrl);
    const message = prefix + 'errors.' + reason;
    click('test.button');
    expect(toast.error).toHaveBeenNthCalledWith(1, message);
    click('fetch.button');
    expect(toast.error).toHaveBeenNthCalledWith(2, message);
    click('save');
    expect(await screen.findByText(message)).toBeTruthy();
    expect(maker.testProviderConnection).not.toHaveBeenCalled();
    expect(maker.fetchProviderModels).not.toHaveBeenCalled();
    expect(createCustomProvider).not.toHaveBeenCalled();
    expect(updateCustomProvider).not.toHaveBeenCalled();
  });

  it.each(['test.button', 'fetch.button', 'save'])('allows loopback for %s', async action => {
    const maker = await open(local);
    click(action);
    const save = mode === 'add' ? createCustomProvider : updateCustomProvider;
    const expected = action === 'save' ? save : action === 'test.button' ? maker.testProviderConnection : maker.fetchProviderModels;
    await waitFor(() => expect(expected).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalledWith(prefix + 'errors.noAuthLoopbackOnly');
  });
});
