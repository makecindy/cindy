// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VoiceInputSection as VoiceInputSectionComponent } from '../../components/settings/VoiceInputSection';
import { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';
import { voiceInputSettings } from '../../components/settings/VoiceInputSection.settings-search';
import { toast } from '@/lib/toast';
import { getDefaultVoiceInputSettings, type VoiceInputSettings } from '../../../shared/voiceInputData';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && (opts.model !== undefined || opts.price !== undefined)) {
        const parts = [opts.model, opts.price].filter((v) => v !== undefined).map(String);
        return `${key}: ${parts.join(' | ')}`;
      }
      return key;
    },
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/i18n', () => ({ SUPPORTED_LOCALES: ['en'] }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'remote' }) }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../components/settings/VoiceConversationGlobalSettingsCard', () => ({ VoiceConversationGlobalSettingsCard: () => null }));
vi.mock('../../components/settings/VoiceSpeakerFilterCard', () => ({ VoiceSpeakerFilterCard: () => null }));
vi.mock('../../components/settings/VoiceOfflineAsrCard', () => ({ VoiceOfflineAsrCard: () => null }));
const serviceModel = vi.hoisted(() => ({ current: {
  ready: false, selection: null, asrProfiles: [],
} as Record<string, unknown> }));
vi.mock('@/hooks/useVoiceInputModelSelection', () => ({
  useVoiceInputModelSelection: () => serviceModel.current,
}));

const defaults = getDefaultVoiceInputSettings('win32');
function VoiceInputSection() {
  return <VoiceInputSectionComponent modelSelection={useVoiceInputModelSelection()} />;
}
const restoreLabel = 'settings.defaults.restore';
let settings: VoiceInputSettings;
const updateSettings = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  serviceModel.current = { ready: false, selection: null, asrProfiles: [] };
  settings = {
    ...defaults,
    composerLongPressEnabled: !defaults.composerLongPressEnabled,
    composerLongPressEnabledOverride: !defaults.composerLongPressEnabled,
    dictionarySyncEnabled: !defaults.dictionarySyncEnabled,
    dictionarySyncEnabledOverride: !defaults.dictionarySyncEnabled,
  };
  const permissions = { microphone: { ok: true, status: 'granted' } };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    platform: 'win32',
    voiceInput: {
      getDataSnapshot: () => ({ settings }),
      updateSettings,
      setGlobalShortcut: vi.fn(async () => ({ ok: true })),
      onDataChanged: () => () => {},
      getHistory: () => [],
      getSystemPermissionsCached: () => permissions,
      getSystemPermissions: async () => permissions,
    },
  } });
});
afterEach(cleanup);

it('keeps custom ASR URL validation inline and associated through repeated edits', async () => {
  serviceModel.current = {
    ready: true,
    asrProfiles: [],
    selection: {
      serviceMode: 'byok', asrProvider: 'custom-realtime-asr',
      customAsr: { protocol: 'openai-realtime', websocketUrl: 'wss://voice.example/realtime', model: 'test' },
    },
  };
  render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);
  const input = screen.getByPlaceholderText('settings.voiceInput.serviceSource.customAsr.websocketUrl.placeholder');
  await waitFor(() => expect((input as HTMLInputElement).value).toBe('wss://voice.example/realtime'));
  const errorText = 'settings.voiceInput.serviceSource.customAsr.websocketUrl.invalid';
  for (const invalidUrl of ['https://voice.example', 'not a URL']) {
    fireEvent.change(input, { target: { value: invalidUrl } });
    const error = screen.getByRole('alert');
    expect(error.textContent).toBe(errorText);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(input.getAttribute('aria-describedby')!)).toBe(error);
    fireEvent.change(input, { target: { value: 'wss://voice.example/realtime' } });
    expect(screen.queryByText(errorText)).toBeNull();
    expect(input.getAttribute('aria-invalid')).not.toBe('true');
    expect(input.hasAttribute('aria-describedby')).toBe(false);
  }
});

const cases = [
  { field: 'dictionarySyncEnabled', override: 'dictionarySyncEnabledOverride',
    label: 'settings.voiceInput.refinement.dictionary.deviceSync.ariaLabel' },
] as const;

it('keeps each voice select bound to its own search definition', async () => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  serviceModel.current = {
    ready: true, asrProfiles: [{ id: 'custom-realtime-asr', mode: 'realtime', auth: 'api-key', model: 'test' }],
    selection: {
      serviceMode: 'byok', asrProvider: 'custom-realtime-asr',
      customAsr: { protocol: 'openai-realtime', websocketUrl: 'wss://voice.example/realtime', model: 'test' },
    },
  };
  render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);
  for (const [name, definition] of [
    ['settings.voiceInput.serviceSource.ariaLabel', voiceInputSettings.serviceSource],
    ['settings.voiceInput.serviceSource.asr.ariaLabel', voiceInputSettings.asr],
    ['settings.voiceInput.serviceSource.customAsr.protocol.ariaLabel', voiceInputSettings.customAsrProtocol],
    ['settings.voiceInput.language.ariaLabel', voiceInputSettings.languageLabel],
    ['settings.voiceInput.microphone.ariaLabel', voiceInputSettings.microphoneLabel],
  ] as const) {
    const trigger = await screen.findByRole('combobox', { name });
    expect(trigger.getAttribute('data-setting-id')).toBe(definition.id);
    fireEvent.click(trigger);
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getAllByRole('option').length).toBeGreaterThan(0);
    fireEvent.keyDown(listbox, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  }
});

describe('VoiceInputSection restore defaults', () => {
  it.each(cases)('restores $field from its visible reset control', async ({ field, override, label }) => {
    const restored = { ...settings, [field]: defaults[field] };
    delete restored[override];
    updateSettings.mockImplementation(async () => { settings = restored; return settings; });
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);

    const dictionaryToggle = screen.getAllByRole('button', { name: 'settings.voiceInput.refinement.instructions.edit' })
      .find((button) => button.getAttribute('aria-controls') === 'voice-input-custom-dictionary');
    fireEvent.click(dictionaryToggle!);

    const toggle = () => screen.getByRole('switch', { name: label });
    const row = () => within(toggle().parentElement!.parentElement!);
    expect(toggle().getAttribute('aria-checked')).toBe(String(!defaults[field]));
    expect(row().getByText('settings.defaults.customizedBadge')).toBeTruthy();
    fireEvent.click(row().getByRole('button', { name: restoreLabel }));

    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe(String(defaults[field])));
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ [field]: null });
    expect(row().queryByRole('button', { name: restoreLabel })).toBeNull();
    expect(row().queryByText('settings.defaults.customizedBadge')).toBeNull();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('settings.defaults.restored');

    expect(screen.queryByRole('switch', { name: 'settings.voiceInput.composerLongPress.ariaLabel' })).toBeNull();
    expect(settings.composerLongPressEnabledOverride).toBe(false);
  });
});

describe('VoiceInputSection credential recovery', () => {
  async function renderRecovery(provider: string, failureReason?: 'local-asr-model-unavailable') {
    serviceModel.current = {
      ready: true,
      asrProfiles: [],
      selection: { serviceMode: 'byok', asrProvider: provider },
      readiness: { ok: false, provider, auth: 'api-key', ...(failureReason ? { failureReason } : {}) },
      setServiceMode: vi.fn(),
      setAsrProvider: vi.fn(),
      saveCustomAsr: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    await act(async () => {
      render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);
    });
  }

  it('keeps an ElevenLabs key failure on this page', async () => {
    await renderRecovery('elevenlabs-scribe-realtime');
    expect(screen.getByText('settings.voiceInput.serviceSource.credentialError.elevenlabsMissing')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.voiceInput.serviceSource.manageProviders' })).toBeNull();
  });

  it('still offers model providers when a gateway key is missing', async () => {
    await renderRecovery('litellm-qwen3-asr-flash-realtime');
    expect(screen.getByText('settings.voiceInput.serviceSource.credentialError.gatewayMissing')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.voiceInput.serviceSource.manageProviders' })).toBeTruthy();
  });

  it('shows the local model message for BYOK readiness failures', async () => {
    await renderRecovery('local-sherpa-onnx', 'local-asr-model-unavailable');
    expect(screen.getByText('voiceInputOverlay.localModelUnavailable')).toBeTruthy();
    expect(screen.queryByText('settings.voiceInput.serviceSource.credentialError.gatewayMissing')).toBeNull();
  });
});

describe('VoiceInputSection transparent default and grouped custom ASR picker', () => {
  const sampleProfiles = [
    {
      id: 'litellm-gpt-realtime-whisper',
      model: 'gpt-realtime-whisper',
      displayName: 'GPT Realtime Whisper',
      source: 'cindy',
      mode: 'realtime-websocket',
      auth: 'api-key',
      pricing: { unit: 'audio-minute', usd: 0.017 },
    },
    {
      id: 'litellm-qwen3-asr-flash-realtime',
      model: 'qwen3-asr-flash-realtime',
      displayName: 'Qwen3 ASR Flash',
      source: 'cindy',
      mode: 'realtime-websocket',
      auth: 'api-key',
      pricing: { unit: 'audio-second', usd: 0.00009 },
    },
    {
      id: 'litellm-volcengine-sauc-asr',
      model: 'volcengine-sauc-asr',
      displayName: 'Doubao SeedASR',
      source: 'cindy',
      mode: 'provider-native-websocket',
      auth: 'api-key',
    },
    {
      id: 'openai-realtime-whisper',
      model: 'gpt-realtime-whisper',
      displayName: 'GPT Realtime Whisper (Codex)',
      source: 'byok',
      mode: 'realtime-websocket',
      auth: 'codex',
    },
    {
      id: 'elevenlabs-scribe-realtime',
      model: 'scribe_v2_realtime',
      displayName: 'ElevenLabs Scribe v2',
      source: 'byok',
      mode: 'elevenlabs-realtime',
      auth: 'api-key',
    },
    {
      id: 'custom-realtime-asr',
      model: 'Custom realtime ASR',
      displayName: 'Custom realtime ASR',
      source: 'byok',
      mode: 'realtime-websocket',
      auth: 'api-key',
    },
  ];

  it('shows the active default ASR model transparently under Cindy Default without exposing custom picker', async () => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    serviceModel.current = {
      ready: true,
      defaultAsrProvider: 'litellm-volcengine-sauc-asr',
      asrProfiles: sampleProfiles,
      selection: {
        serviceMode: 'cindy',
        serviceModeConfigured: false,
        asrProvider: 'litellm-volcengine-sauc-asr',
      },
      readiness: { ok: true, provider: 'litellm-volcengine-sauc-asr', auth: 'api-key' },
      setServiceMode: vi.fn(),
      setAsrProvider: vi.fn(),
      saveCustomAsr: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);

    expect(
      screen.getByText('settings.voiceInput.serviceSource.activeDefaultHint: Doubao SeedASR'),
    ).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'settings.voiceInput.serviceSource.asr.ariaLabel' })).toBeNull();

    const trigger = screen.getByRole('combobox', { name: 'settings.voiceInput.serviceSource.ariaLabel' });
    fireEvent.click(trigger);
    const listbox = await screen.findByRole('listbox');
    expect(
      within(listbox).getByText('settings.voiceInput.serviceSource.optionDescriptions.cindyWithModel: Doubao SeedASR'),
    ).toBeTruthy();
    expect(
      within(listbox).getByText('settings.voiceInput.serviceSource.optionDescriptions.byok'),
    ).toBeTruthy();
  });

  it('groups Cindy AI and BYOK models under Custom, shows prices, and hides dead Codex duplicate unless saved', async () => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    const setAsrProvider = vi.fn();
    serviceModel.current = {
      ready: true,
      defaultAsrProvider: 'litellm-volcengine-sauc-asr',
      asrProfiles: sampleProfiles,
      selection: {
        serviceMode: 'byok',
        serviceModeConfigured: true,
        asrProvider: 'litellm-volcengine-sauc-asr',
      },
      readiness: { ok: true, provider: 'litellm-volcengine-sauc-asr', auth: 'api-key' },
      setServiceMode: vi.fn(),
      setAsrProvider,
      saveCustomAsr: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);

    const asrTrigger = await screen.findByRole('combobox', {
      name: 'settings.voiceInput.serviceSource.asr.ariaLabel',
    });
    fireEvent.click(asrTrigger);
    const listbox = await screen.findByRole('listbox');

    expect(within(listbox).getByText('settings.providers.xd.title')).toBeTruthy();
    expect(within(listbox).getByText('settings.voiceInput.serviceSource.asr.byokGroup')).toBeTruthy();
    expect(within(listbox).getByText('Doubao SeedASR')).toBeTruthy();
    expect(
      within(listbox).getByText('settings.voiceInput.serviceSource.asr.cindyModelWithPrice: qwen3-asr-flash-realtime | $0.005'),
    ).toBeTruthy();
    expect(
      within(listbox).getByText('settings.voiceInput.serviceSource.asr.cindyModelWithPrice: gpt-realtime-whisper | $0.017'),
    ).toBeTruthy();
    const cindyGroupText = listbox.textContent ?? '';
    expect(cindyGroupText.indexOf('Doubao SeedASR')).toBeLessThan(cindyGroupText.indexOf('Qwen3 ASR Flash'));
    expect(cindyGroupText.indexOf('Qwen3 ASR Flash')).toBeLessThan(cindyGroupText.indexOf('GPT Realtime Whisper'));
    expect(within(listbox).getByText('settings.voiceInput.serviceSource.customAsr.optionLabel')).toBeTruthy();
    expect(within(listbox).getByText('ElevenLabs Scribe v2')).toBeTruthy();
    expect(within(listbox).queryByText('GPT Realtime Whisper (Codex)')).toBeNull();

    fireEvent.click(within(listbox).getByText('Qwen3 ASR Flash'));
    expect(setAsrProvider).toHaveBeenCalledWith('litellm-qwen3-asr-flash-realtime');
  });

  it('does not label the Cindy option as current while Custom is selected', async () => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    serviceModel.current = {
      ready: true,
      defaultAsrProvider: 'litellm-volcengine-sauc-asr',
      asrProfiles: sampleProfiles,
      selection: {
        serviceMode: 'byok',
        serviceModeConfigured: true,
        asrProvider: 'litellm-qwen3-asr-flash-realtime',
      },
      readiness: { ok: true, provider: 'litellm-qwen3-asr-flash-realtime', auth: 'api-key' },
      setServiceMode: vi.fn(),
      setAsrProvider: vi.fn(),
      saveCustomAsr: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);

    const trigger = screen.getByRole('combobox', { name: 'settings.voiceInput.serviceSource.ariaLabel' });
    fireEvent.click(trigger);
    const listbox = await screen.findByRole('listbox');
    expect(
      within(listbox).getByText('settings.voiceInput.serviceSource.optionDescriptions.cindy'),
    ).toBeTruthy();
    expect(within(listbox).queryByText(/optionDescriptions\.cindyWithModel/)).toBeNull();
    expect(screen.queryByText(/activeDefaultHint/)).toBeNull();
  });

  it('retains the legacy Codex option only when it is already persisted on disk', async () => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    serviceModel.current = {
      ready: true,
      defaultAsrProvider: 'litellm-volcengine-sauc-asr',
      asrProfiles: sampleProfiles,
      selection: {
        serviceMode: 'byok',
        serviceModeConfigured: true,
        asrProvider: 'openai-realtime-whisper',
      },
      readiness: {
        ok: false,
        provider: 'openai-realtime-whisper',
        auth: 'codex',
        failureReason: 'codex-realtime-unsupported',
      },
      setServiceMode: vi.fn(),
      setAsrProvider: vi.fn(),
      saveCustomAsr: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);

    const asrTrigger = await screen.findByRole('combobox', {
      name: 'settings.voiceInput.serviceSource.asr.ariaLabel',
    });
    fireEvent.click(asrTrigger);
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByText('GPT Realtime Whisper (Codex)')).toBeTruthy();
  });

  it('supports configuring openai-http-batch with a reused model provider without saving a duplicate API key', async () => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    const saveCustomAsr = vi.fn(async () => true);
    serviceModel.current = {
      ready: true,
      asrProfiles: [{ id: 'custom-realtime-asr', mode: 'realtime-websocket', auth: 'api-key', model: 'Custom realtime ASR' }],
      customAsrReusableProviders: [
        {
          id: 'openai-api',
          name: 'OpenAI API',
          baseUrl: 'https://api.openai.com/v1',
          authMethod: 'apiKey',
          credentialConfigured: true,
          supported: true,
        },
      ],
      selection: {
        serviceMode: 'byok',
        asrProvider: 'custom-realtime-asr',
        customAsr: {
          protocol: 'openai-http-batch',
          websocketUrl: '',
          model: 'whisper-1',
          providerId: 'openai-api',
        },
      },
      customAsrApiKeyConfigured: false,
      saveCustomAsr,
      setServiceMode: vi.fn(),
      setAsrProvider: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);

    await waitFor(() => {
      expect(screen.queryByPlaceholderText('settings.voiceInput.serviceSource.customAsr.apiKey.placeholder')).toBeNull();
    });
    expect(screen.getByText('settings.voiceInput.serviceSource.customAsr.providerSource.activeEndpoint')).toBeTruthy();
    const modelInput = screen.getByPlaceholderText('settings.voiceInput.serviceSource.customAsr.model.httpPlaceholder');
    fireEvent.change(modelInput, { target: { value: 'gpt-4o-mini-transcribe' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.voiceInput.serviceSource.customAsr.save' }));
    await waitFor(() => {
      expect(saveCustomAsr).toHaveBeenCalledWith(
        {
          protocol: 'openai-http-batch',
          websocketUrl: '',
          model: 'gpt-4o-mini-transcribe',
          providerId: 'openai-api',
        },
        undefined,
      );
    });
  });

  it('validates HTTP batch URLs inline', async () => {
    serviceModel.current = {
      ready: true,
      asrProfiles: [{ id: 'custom-realtime-asr', mode: 'realtime-websocket', auth: 'api-key', model: 'Custom realtime ASR' }],
      customAsrReusableProviders: [],
      selection: {
        serviceMode: 'byok',
        asrProvider: 'custom-realtime-asr',
        customAsr: {
          protocol: 'openai-http-batch',
          websocketUrl: 'https://asr.example.test/v1',
          model: 'whisper-1',
        },
      },
      customAsrApiKeyConfigured: true,
      saveCustomAsr: vi.fn(async () => true),
      setServiceMode: vi.fn(),
      setAsrProvider: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);

    const urlInput = await screen.findByPlaceholderText('settings.voiceInput.serviceSource.customAsr.httpUrl.placeholder');
    fireEvent.change(urlInput, { target: { value: 'http://remote.example.test/v1' } });
    expect(screen.getByRole('alert').textContent).toBe('settings.voiceInput.serviceSource.customAsr.httpUrl.invalid');
    fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1:8000/v1' } });
    expect(screen.queryByText('settings.voiceInput.serviceSource.customAsr.httpUrl.invalid')).toBeNull();
  });

  it('shows an error when a saved reused model provider is unavailable', async () => {
    serviceModel.current = {
      ready: true,
      asrProfiles: [{ id: 'custom-realtime-asr', mode: 'realtime-websocket', auth: 'api-key', model: 'Custom realtime ASR' }],
      customAsrReusableProviders: [],
      selection: {
        serviceMode: 'byok',
        asrProvider: 'custom-realtime-asr',
        customAsr: {
          protocol: 'openai-http-batch',
          websocketUrl: '',
          model: 'whisper-1',
          providerId: 'removed-provider',
        },
      },
      customAsrApiKeyConfigured: false,
      saveCustomAsr: vi.fn(async () => true),
      setServiceMode: vi.fn(),
      setAsrProvider: vi.fn(),
      clearCustomAsrApiKey: vi.fn(),
      resetToDefault: vi.fn(),
    };
    render(<MemoryRouter><VoiceInputSection /></MemoryRouter>);
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'settings.voiceInput.serviceSource.customAsr.providerSource.unavailable',
      );
    });
  });
});
