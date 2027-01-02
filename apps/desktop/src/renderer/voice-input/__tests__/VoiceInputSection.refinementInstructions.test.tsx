// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { VoiceInputSection } from '../../components/settings/VoiceInputSection';
import { __testing as dataOwnerGenerationTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';
import {
  DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS,
  getDefaultVoiceInputSettings,
  normalizeVoiceInputSettings,
  type VoiceInputSettings,
  type VoiceInputSettingsPatch,
} from '../../../shared/voiceInputData';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/i18n', () => ({ SUPPORTED_LOCALES: ['zh-CN', 'en'] }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'remote' }) }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../components/settings/VoiceConversationGlobalSettingsCard', () => ({ VoiceConversationGlobalSettingsCard: () => null }));
vi.mock('../../components/settings/VoiceSpeakerFilterCard', () => ({ VoiceSpeakerFilterCard: () => null }));
vi.mock('../../components/settings/VoiceOfflineAsrCard', () => ({ VoiceOfflineAsrCard: () => null }));

type DeferredUpdate = {
  patch: VoiceInputSettingsPatch;
  resolve: () => void;
  reject: (error: Error) => void;
};

function createModelSelectionStub(): ReturnType<typeof useVoiceInputModelSelection> {
  return {
    ready: false,
    selection: null,
    defaultAsrProvider: undefined,
    asrProfiles: [],
    refinerProfiles: [],
    readiness: null,
    customAsrApiKeyConfigured: false,
    customAsrReusableProviders: [],
    saving: false,
    setServiceMode: vi.fn(async () => {}),
    setAsrProvider: vi.fn(async () => {}),
    setRefinerProvider: vi.fn(async () => {}),
    setRefinerFallbackProvider: vi.fn(async () => {}),
    saveCustomAsr: vi.fn(async () => true),
    clearCustomAsrApiKey: vi.fn(async () => {}),
    resetToDefault: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
  };
}

let persistedSettings: VoiceInputSettings;
let pendingUpdates: DeferredUpdate[];
let dataChangedListeners: Array<(snapshot: { settings: VoiceInputSettings; history: [] }) => void>;
let flushPendingSettingsListeners: Array<() => Promise<unknown> | void>;
let updateSettingsMock: Mock<(patch: VoiceInputSettingsPatch) => Promise<VoiceInputSettings>>;

function flushNextUpdate(): Promise<void> {
  const next = pendingUpdates.shift();
  if (!next) return Promise.resolve();
  return act(async () => {
    next.resolve();
    await Promise.resolve();
  });
}

function rejectNextUpdate(message = 'disk full'): Promise<void> {
  const next = pendingUpdates.shift();
  if (!next) return Promise.resolve();
  return act(async () => {
    next.reject(new Error(message));
    await Promise.resolve();
    await Promise.resolve();
  });
}

function flushAllUpdates(): Promise<void> {
  return act(async () => {
    while (pendingUpdates.length > 0) {
      const next = pendingUpdates.shift();
      next?.resolve();
      await Promise.resolve();
    }
  });
}

async function renderAndExpandEditor() {
  const view = render(
    <MemoryRouter>
      <VoiceInputSection modelSelection={createModelSelectionStub()} />
    </MemoryRouter>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  const toggle = screen
    .getAllByRole('button', { name: 'settings.voiceInput.refinement.instructions.edit' })
    .find((button) => button.getAttribute('aria-controls') === 'voice-input-refinement-instructions');
  expect(toggle).toBeTruthy();
  fireEvent.click(toggle!);
  const textarea = screen.getByLabelText('settings.voiceInput.refinement.instructions.ariaLabel') as HTMLTextAreaElement;
  return { view, textarea };
}

const nativeTextAreaValueSetter = Object.getOwnPropertyDescriptor(
  HTMLTextAreaElement.prototype,
  'value',
)?.set;

function insertAtCaret(textarea: HTMLTextAreaElement, text: string) {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const nextValue = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  nativeTextAreaValueSetter?.call(textarea, nextValue);
  textarea.setSelectionRange(start + text.length, start + text.length);
  fireEvent.input(textarea);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  dataOwnerGenerationTesting.reset();
  setDataOwnerGeneration('owner-a', 1);
  pendingUpdates = [];
  dataChangedListeners = [];
  flushPendingSettingsListeners = [];
  persistedSettings = {
    ...getDefaultVoiceInputSettings('darwin'),
    refinementEnabled: true,
    refinementInstructions: '去掉语气词',
  };
  updateSettingsMock = vi.fn((patch: VoiceInputSettingsPatch) => new Promise<VoiceInputSettings>((resolve, reject) => {
    pendingUpdates.push({
      patch,
      resolve: () => {
        persistedSettings = normalizeVoiceInputSettings(
          { ...persistedSettings, ...patch },
          'darwin',
        );
        resolve(persistedSettings);
      },
      reject,
    });
  }));

  const permissions = {
    microphone: { ok: true, status: 'granted' },
    inputMonitoring: { ok: true, status: 'granted' },
    accessibility: { ok: true, status: 'granted' },
  };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      voiceInput: {
        getDataSnapshot: () => ({ settings: persistedSettings }),
        updateSettings: updateSettingsMock,
        setGlobalShortcut: vi.fn(async () => ({ ok: true })),
        onDataChanged: (listener: (snapshot: { settings: VoiceInputSettings; history: [] }) => void) => {
          dataChangedListeners.push(listener);
          return () => {
            dataChangedListeners = dataChangedListeners.filter((item) => item !== listener);
          };
        },
        onFlushPendingSettings: (listener: () => Promise<unknown> | void) => {
          flushPendingSettingsListeners.push(listener);
          return () => {
            flushPendingSettingsListeners = flushPendingSettingsListeners.filter((item) => item !== listener);
          };
        },
        getHistory: () => [],
        getSystemPermissionsCached: () => permissions,
        getSystemPermissions: async () => permissions,
      },
    },
  });
});

afterEach(() => {
  cleanup();
  dataOwnerGenerationTesting.reset();
  vi.useRealTimers();
});

describe('VoiceInputSection refinement instructions editor', () => {
  it('preserves insertion order and caret position when inserting in the middle', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();
    textarea.setSelectionRange(2, 2);

    for (const ch of ['所', '有', '的']) {
      insertAtCaret(textarea, ch);
      await act(async () => {
        vi.advanceTimersByTime(120);
      });
      await flushAllUpdates();
    }

    expect(textarea.value).toBe('去掉所有的语气词');
    expect(textarea.selectionStart).toBe(5);
    expect(updateSettingsMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '去掉所有的语气词',
    });
    expect(persistedSettings.refinementInstructions).toBe('去掉所有的语气词');
  });

  it('does not persist uncommitted IME composition letters and saves final text after composition ends', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.compositionStart(textarea);
    for (const preedit of ['n', 'ni', 'nih', 'niha', 'nihao']) {
      fireEvent.change(textarea, { target: { value: `去掉语气词${preedit}` } });
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
    }

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(updateSettingsMock).not.toHaveBeenCalled();
    expect(persistedSettings.refinementInstructions).toBe('去掉语气词');

    fireEvent.change(textarea, { target: { value: '去掉语气词你好' } });
    fireEvent.compositionEnd(textarea);

    expect(textarea.value).toBe('去掉语气词你好');
    expect(updateSettingsMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '去掉语气词你好',
    });
    expect(persistedSettings.refinementInstructions).toBe('去掉语气词你好');
  });

  it('keeps consecutive keystrokes typed before an in-flight save resolves', async () => {
    persistedSettings = {
      ...persistedSettings,
      refinementInstructions: '保留语气词',
    };
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '保留语气词甲' } });
    const afterFirst = textarea.value;
    fireEvent.change(textarea, { target: { value: `${afterFirst}乙` } });
    expect(textarea.value).toBe('保留语气词甲乙');

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '保留语气词甲乙',
    });

    fireEvent.change(textarea, { target: { value: '保留语气词甲乙丙' } });
    await flushNextUpdate();
    expect(textarea.value).toBe('保留语气词甲乙丙');

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledTimes(2);
    expect(updateSettingsMock).toHaveBeenLastCalledWith({
      refinementInstructions: '保留语气词甲乙丙',
    });
    expect(persistedSettings.refinementInstructions).toBe('保留语气词甲乙丙');
  });

  it('keeps the textarea empty after clearing so the user can rewrite without default text returning', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flushAllUpdates();

    expect(textarea.value).toBe('');
    expect(updateSettingsMock).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: '改为书面语' } });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await flushAllUpdates();

    expect(textarea.value).toBe('改为书面语');
    expect(persistedSettings.refinementInstructions).toBe('改为书面语');
  });

  it('restores the default instructions on blur when left empty', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '' } });
    expect(textarea.value).toBe('');

    fireEvent.blur(textarea);
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '',
    });
    expect(persistedSettings.refinementInstructions).toBe(DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS);
    expect(textarea.value).toBe(DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS);

    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(textarea.value).toBe('   ');

    fireEvent.blur(textarea);
    await flushAllUpdates();

    expect(textarea.value).toBe(DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS);
  });

  it('flushes unsaved draft on unmount and on collapse', async () => {
    const { view, textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '收起前保存' } });
    expect(updateSettingsMock).not.toHaveBeenCalled();

    const collapseButton = screen
      .getAllByRole('button', { name: 'settings.voiceInput.refinement.instructions.collapse' })
      .find((button) => button.getAttribute('aria-controls') === 'voice-input-refinement-instructions');
    expect(collapseButton).toBeTruthy();
    fireEvent.click(collapseButton!);
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '收起前保存',
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);

    const expandButton = screen
      .getAllByRole('button', { name: 'settings.voiceInput.refinement.instructions.edit' })
      .find((button) => button.getAttribute('aria-controls') === 'voice-input-refinement-instructions');
    fireEvent.click(expandButton!);
    const reopened = screen.getByLabelText('settings.voiceInput.refinement.instructions.ariaLabel') as HTMLTextAreaElement;
    fireEvent.change(reopened, { target: { value: '离开页面前保存' } });
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);

    view.unmount();
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledTimes(2);
    expect(updateSettingsMock).toHaveBeenLastCalledWith({
      refinementInstructions: '离开页面前保存',
    });
    expect(persistedSettings.refinementInstructions).toBe('离开页面前保存');
  });

  it('syncs external updates when clean without overwriting an unsaved local draft', async () => {
    const { textarea } = await renderAndExpandEditor();

    await act(async () => {
      persistedSettings = { ...persistedSettings, refinementInstructions: '外部更新' };
      for (const listener of dataChangedListeners) {
        listener({ settings: persistedSettings, history: [] });
      }
    });
    expect(textarea.value).toBe('外部更新');

    fireEvent.change(textarea, { target: { value: '本地草稿' } });
    await act(async () => {
      persistedSettings = { ...persistedSettings, refinementInstructions: '外部并发更新' };
      for (const listener of dataChangedListeners) {
        listener({ settings: persistedSettings, history: [] });
      }
    });
    expect(textarea.value).toBe('本地草稿');
  });

  it('keeps draft dirty after a failed save so blur and re-entering the same text can retry', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '改为书面语' } });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);

    await rejectNextUpdate('disk full');
    expect(textarea.value).toBe('改为书面语');
    expect(persistedSettings.refinementInstructions).toBe('去掉语气词');

    fireEvent.blur(textarea);
    expect(updateSettingsMock).toHaveBeenCalledTimes(2);
    expect(updateSettingsMock).toHaveBeenLastCalledWith({
      refinementInstructions: '改为书面语',
    });

    await rejectNextUpdate('still failing');
    fireEvent.change(textarea, { target: { value: '' } });
    fireEvent.change(textarea, { target: { value: '改为书面语' } });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(updateSettingsMock).toHaveBeenCalledTimes(3);

    await flushAllUpdates();
    expect(persistedSettings.refinementInstructions).toBe('改为书面语');
  });

  it('flushes cleared or pending drafts on application quit and pagehide before exit completes', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '' } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(updateSettingsMock).not.toHaveBeenCalled();
    expect(flushPendingSettingsListeners.length).toBeGreaterThan(0);

    let quitFlushResolved = false;
    const quitFlushPromise = Promise.all(
      flushPendingSettingsListeners.map((listener) => Promise.resolve(listener())),
    ).then(() => {
      quitFlushResolved = true;
    });

    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '',
    });
    await Promise.resolve();
    expect(quitFlushResolved).toBe(false);

    await flushAllUpdates();
    await quitFlushPromise;
    expect(quitFlushResolved).toBe(true);
    expect(persistedSettings.refinementInstructions).toBe(DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS);

    fireEvent.change(textarea, { target: { value: '窗口关闭前保存' } });
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledTimes(2);
    expect(updateSettingsMock).toHaveBeenLastCalledWith({
      refinementInstructions: '窗口关闭前保存',
    });
    expect(persistedSettings.refinementInstructions).toBe('窗口关闭前保存');
  });

  it('does not flush an outgoing account draft on unmount or timer after owner switches', async () => {
    const { view, textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '旧账号未保存草稿' } });
    expect(updateSettingsMock).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-b', 2);
    view.unmount();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(updateSettingsMock).not.toHaveBeenCalled();
  });

  it('ignores a stale snapshot from an earlier save while a newer flushed save is still in flight', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '去掉语气词A' } });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);

    fireEvent.change(textarea, { target: { value: '去掉语气词AB' } });
    fireEvent.blur(textarea);
    expect(updateSettingsMock).toHaveBeenCalledTimes(2);

    await flushNextUpdate();
    expect(textarea.value).toBe('去掉语气词AB');

    await flushNextUpdate();
    expect(textarea.value).toBe('去掉语气词AB');
    expect(persistedSettings.refinementInstructions).toBe('去掉语气词AB');
  });

  it('reconciles dirty state against the latest persisted value when undoing back to pre-edit text after an external update', async () => {
    const { textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '去掉语气词1' } });
    await act(async () => {
      persistedSettings = { ...persistedSettings, refinementInstructions: '外部新值' };
      for (const listener of dataChangedListeners) {
        listener({ settings: persistedSettings, history: [] });
      }
    });
    expect(textarea.value).toBe('去掉语气词1');

    fireEvent.change(textarea, { target: { value: '去掉语气词' } });
    fireEvent.blur(textarea);
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '去掉语气词',
    });
    expect(persistedSettings.refinementInstructions).toBe('去掉语气词');
  });

  it('continues saving pending and subsequent edits when the same owner bumps generation', async () => {
    const { view, textarea } = await renderAndExpandEditor();
    textarea.focus();

    fireEvent.change(textarea, { target: { value: '代际变更前草稿' } });
    setDataOwnerGeneration('owner-a', 2);

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledExactlyOnceWith({
      refinementInstructions: '代际变更前草稿',
    });
    expect(persistedSettings.refinementInstructions).toBe('代际变更前草稿');

    fireEvent.change(textarea, { target: { value: '代际变更后草稿' } });
    fireEvent.blur(textarea);
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledTimes(2);
    expect(updateSettingsMock).toHaveBeenLastCalledWith({
      refinementInstructions: '代际变更后草稿',
    });
    expect(persistedSettings.refinementInstructions).toBe('代际变更后草稿');

    fireEvent.change(textarea, { target: { value: '换号前残留草稿' } });
    setDataOwnerGeneration('owner-b', 3);
    setDataOwnerGeneration('owner-a', 4);
    view.unmount();

    expect(updateSettingsMock).toHaveBeenCalledTimes(2);
  });

  it('retries a failed collapse save on unmount without duplicating a succeeded collapse save', async () => {
    const first = await renderAndExpandEditor();
    first.textarea.focus();

    fireEvent.change(first.textarea, { target: { value: '收起失败待重试' } });
    const collapseButton = screen
      .getAllByRole('button', { name: 'settings.voiceInput.refinement.instructions.collapse' })
      .find((button) => button.getAttribute('aria-controls') === 'voice-input-refinement-instructions');
    expect(collapseButton).toBeTruthy();
    fireEvent.click(collapseButton!);
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);

    await rejectNextUpdate('transient io error');
    expect(persistedSettings.refinementInstructions).toBe('去掉语气词');

    first.view.unmount();
    await flushAllUpdates();

    expect(updateSettingsMock).toHaveBeenCalledTimes(2);
    expect(updateSettingsMock).toHaveBeenLastCalledWith({
      refinementInstructions: '收起失败待重试',
    });
    expect(persistedSettings.refinementInstructions).toBe('收起失败待重试');

    updateSettingsMock.mockClear();
    const second = await renderAndExpandEditor();
    second.textarea.focus();
    fireEvent.change(second.textarea, { target: { value: '收起已成功' } });
    const secondCollapseButton = screen
      .getAllByRole('button', { name: 'settings.voiceInput.refinement.instructions.collapse' })
      .find((button) => button.getAttribute('aria-controls') === 'voice-input-refinement-instructions');
    fireEvent.click(secondCollapseButton!);
    await flushAllUpdates();
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);

    second.view.unmount();
    await flushAllUpdates();
    expect(updateSettingsMock).toHaveBeenCalledTimes(1);
  });
});
