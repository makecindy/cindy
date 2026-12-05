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
// Keep the page and settings hook real; supply only the service-selection snapshot.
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

/**
 * Review #6347/r4303186814 and DESIGN ErrorNotice exclusions: field validation must remain
 * associated with the input on desktop as well as mobile. Invalid → valid → invalid catches
 * the desktop half missed by the earlier mobile-only fix, including stale accessibility links.
 * Extend the existing component harness; this is a unit interaction, not a voice-service E2E.
 */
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

// Unit regression: the shared select discarded caller IDs, so the runtime search
// fixture matched every select to the page entry. Verify each real trigger keeps its
// own definition and still opens its listbox (shared Select, DESIGN.md §4).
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

/**
 * Test value: the real settings page must expose each override's restore action, send its null
 * patch through the real hook, and show the returned default with no customized badge/action.
 * configuration-and-overrides.md §4; the deleted source check and hook-only reset tests never
 * clicked this component, so removing its controls or disconnecting their props escaped coverage.
 * Minimal input: one explicit override opposite to its default (including false for dictionary sync).
 * Unit/jsdom: a separate file is needed because recordingGate is a node-only source guard; no
 * VoiceInputSection component harness exists to extend. The 2026-10-24 product decision hides
 * long-press dictation even with an explicit override; dictionary sync keeps its restore control.
 * Measured alone: 3.25s wall / 2.19s Vitest (1.11s collect, 550ms jsdom, 281ms tests).
 */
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

    // Long-press dictation is now a hidden override, even when explicitly configured.
    expect(screen.queryByRole('switch', { name: 'settings.voiceInput.composerLongPress.ariaLabel' })).toBeNull();
    expect(settings.composerLongPressEnabledOverride).toBe(false);
  });
});

// #11316: ElevenLabs reads an environment variable. The provider button sends
// users to a page that cannot supply that key. Gateway keys still use it.
describe('VoiceInputSection credential recovery', () => {
  async function renderRecovery(provider: string) {
    serviceModel.current = {
      ready: true,
      asrProfiles: [],
      selection: { serviceMode: 'byok', asrProvider: provider },
      readiness: { ok: false, provider, auth: 'api-key' },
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
    // Cindy AI models follow the product fallback priority, not registry order.
    const cindyGroupText = listbox.textContent ?? '';
    expect(cindyGroupText.indexOf('Doubao SeedASR')).toBeLessThan(cindyGroupText.indexOf('Qwen3 ASR Flash'));
    expect(cindyGroupText.indexOf('Qwen3 ASR Flash')).toBeLessThan(cindyGroupText.indexOf('GPT Realtime Whisper'));
    expect(within(listbox).getByText('settings.voiceInput.serviceSource.customAsr.optionLabel')).toBeTruthy();
    expect(within(listbox).getByText('ElevenLabs Scribe v2')).toBeTruthy();
    // Permanently-disabled Codex OAuth realtime must not clutter the dropdown unless saved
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
});
