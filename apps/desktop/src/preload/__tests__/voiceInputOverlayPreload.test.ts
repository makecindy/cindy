import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(...args: unknown[]) => void>>(),
  expose: vi.fn(),
  send: vi.fn(),
  sendSync: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: {
    send: mocks.send,
    sendSync: mocks.sendSync,
    invoke: mocks.invoke,
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const listeners = mocks.listeners.get(channel) ?? new Set();
      listeners.add(listener);
      mocks.listeners.set(channel, listeners);
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      mocks.listeners.get(channel)?.delete(listener);
    },
  },
}));

describe('voiceInputOverlayPreload', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    mocks.listeners.clear();
    mocks.expose.mockClear();
    mocks.send.mockReset();
    mocks.invoke.mockReset();
    mocks.sendSync.mockReset().mockImplementation((channel: string) => {
      if (channel === 'appearance-settings:get-sync') return { theme: 'cindy-dark' };
      if (channel === 'voice-input:get-microphone-permission-cached') {
        return { ok: true, status: 'granted' };
      }
      if (channel === 'voice-input:data:get') {
        return {
          settings: { language: 'zh-CN' },
          history: [{ id: 'hist-1', text: 'hello world', createdAt: Date.now() }],
        };
      }
      return null;
    });
    mocks.invoke.mockImplementation(async (channel: string) => {
      if (channel === 'voice-input:get-system-permissions') {
        return {
          microphone: { ok: true, status: 'granted' },
          inputMonitoring: { ok: true, status: 'granted' },
          accessibility: { ok: true, status: 'granted' },
        };
      }
      if (channel === 'voice-input:get-overlay-start-checks') {
        return {
          accessibility: { ok: true, status: 'granted' },
          readiness: { ok: true, provider: 'litellm-volcengine-sauc-asr' },
        };
      }
      return { ok: true };
    });
    process.argv = [
      'electron',
      '--cindy-voice-global-shortcut-supported=1',
      '--cindy-voice-overlay-os-release=25.0.0',
      '--cindy-voice-overlay-preferred-locale=zh-CN',
      '--cindy-voice-overlay-auth-persisted-hint=1',
    ];
  });

  async function checkCaptureBridge(bridge: Pick<Window['electronAPI']['voiceInput'], 'setDictationCapture'>) {
    for (const active of [true, false]) {
      const payload = { captureId: 'capture', active };
      await bridge.setDictationCapture(payload);
      expect(mocks.invoke).toHaveBeenLastCalledWith('voice-input:set-dictation-capture', payload);
    }
  }

  it('forwards capture boundaries from the app window', async () => {
    try {
      const { createVoiceInputBridge } = await import('../voiceInputBridge');
      await checkCaptureBridge(createVoiceInputBridge());
    } finally {
      process.argv = originalArgv;
    }
  });

  it('exposes narrow voice overlay API without extra sync IPCs and replays hidden state', async () => {
    try {
      const invoke = mocks.invoke.getMockImplementation()!;
      const initialThemes = Promise.withResolvers();
      mocks.invoke.mockImplementation((channel: string, ...args: unknown[]) =>
        channel === 'local-themes:list' ? initialThemes.promise : invoke(channel, ...args),
      );
      await import('../voiceInputOverlayPreload');
      await vi.waitFor(() => {
        expect(mocks.invoke).toHaveBeenCalledWith('local-themes:list');
        expect(mocks.invoke).toHaveBeenCalledWith('voice-input:get-system-permissions');
      });

      const api = mocks.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1] as Record<string, any>;
      expect(api).toBeDefined();
      expect(api.osRelease).toBe('25.0.0');
      expect(api.preferredSystemLocale).toBe('zh-CN');
      expect(api.authHasPersistedSessionHintSync()).toBe(true);
      expect(api.voiceInput.supportsGlobalShortcut).toBe(true);
      expect(api.localThemes.listSync().themes).toHaveLength(0);
      const theme = { id: 'custom-local', name: 'Custom', type: 'dark', colors: {} };
      const payload = { success: true, themes: [theme], diagnostics: [] };
      const themesChanged = vi.fn();
      const stopThemes = api.localThemes.onChanged(themesChanged);
      initialThemes.resolve(payload);
      await api.localThemes.whenReady();
      expect(api.localThemes.listSync().themes).toEqual([theme]);
      expect(themesChanged).toHaveBeenCalledExactlyOnceWith(payload);
      stopThemes();
      expect(api.voiceInput.getSystemPermissionsCached().accessibility).toEqual({
        ok: true,
        status: 'granted',
      });
      await api.voiceInput.getOverlayStartChecks();
      expect(api.voiceInput.getReadinessCached()?.provider).toBe('litellm-volcengine-sauc-asr');
      await checkCaptureBridge(api.voiceInput);

      const microphoneChannel = 'voice-input:microphone-permission-changed';
      const denied = { ok: false, status: 'denied', error: 'Microphone denied' };
      for (const listener of mocks.listeners.get(microphoneChannel) ?? []) {
        listener({}, denied);
      }
      expect(api.voiceInput.getSystemPermissionsCached().microphone).toEqual(denied);
      expect(mocks.invoke.mock.calls.filter(([channel]) =>
        channel === 'voice-input:get-system-permissions',
      )).toHaveLength(1);

      const hiddenCb = vi.fn();
      const unsub = api.onWindowHiddenChange(hiddenCb);
      expect(hiddenCb).toHaveBeenLastCalledWith(true);
      for (const listener of mocks.listeners.get('window-hidden-change') ?? []) {
        listener({}, false);
      }
      expect(hiddenCb).toHaveBeenLastCalledWith(false);
      unsub();

      expect(api.voiceInput.getHistoryForRefinement()).toHaveLength(1);
      const receipt = { id: 'existing-main-id', ownerGeneration: 11 };
      mocks.invoke.mockResolvedValueOnce(receipt);
      expect(await api.voiceInput.recordOverlayHistory('new phrase')).toEqual(receipt);
      expect(mocks.invoke).toHaveBeenCalledWith('voice-input:history:record-async', 'new phrase');
      await api.voiceInput.updateOverlayHistory(receipt, 'refined phrase', 'new phrase');
      expect(mocks.invoke).toHaveBeenCalledWith('voice-input:history:update-async', {
        ...receipt, text: 'refined phrase', rawText: 'new phrase',
      });

      for (const listener of mocks.listeners.get('voice-input:data-changed') ?? []) {
        listener({}, { settings: {}, history: [{ id: receipt.id, text: 'new phrase', createdAt: Date.now() }] });
      }
      await Promise.resolve();
      expect(mocks.invoke.mock.calls.filter(([channel]) =>
        channel === 'voice-input:get-readiness',
      )).toHaveLength(1);
      expect(mocks.invoke.mock.calls.filter(([channel]) =>
        channel === 'voice-input:get-overlay-start-checks',
      )).toHaveLength(1);

      mocks.invoke.mockResolvedValueOnce({
        accessibility: denied,
        readiness: { ok: true, provider: 'elevenlabs-scribe-v2' },
      });
      expect(await api.voiceInput.getOverlayStartChecks()).toMatchObject({ accessibility: denied });
      expect(api.voiceInput.getReadinessCached()?.provider).toBe('elevenlabs-scribe-v2');

      const evidence = { source: 'external_overlay', beforeText: 'cindy', afterText: 'Cindy' };
      const onEvidence = vi.fn();
      const unsubscribeEvidence = api.voiceInput.onDictionaryLearningEvidence(onEvidence);
      const emitEvidence = () => {
        for (const listener of mocks.listeners.get('voice-input:dictionary-learning-evidence') ?? []) {
          listener({}, { evidence });
        }
      };
      emitEvidence();
      expect(onEvidence).toHaveBeenCalledExactlyOnceWith({ evidence });
      unsubscribeEvidence();
      emitEvidence();
      expect(onEvidence).toHaveBeenCalledOnce();

      const syncChannels = mocks.sendSync.mock.calls.map(([ch]) => ch);
      expect(syncChannels).toEqual([
        'appearance-settings:get-sync',
        'voice-input:get-microphone-permission-cached',
        'voice-input:data:get',
      ]);
    } finally {
      process.argv = originalArgv;
    }
  });
});
