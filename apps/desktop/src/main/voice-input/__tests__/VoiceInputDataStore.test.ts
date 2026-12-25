import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => {
  const onHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const invokeHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const window = {
    isDestroyed: vi.fn(() => false),
    webContents: { send: vi.fn() },
  };
  const logWarn = vi.fn();
  return {
    dataDir: '',
    window,
    logWarn,
    onHandlers, invokeHandlers, generation: 0,
    appGetPath: vi.fn(() => mocks.dataDir),
  };
});

vi.mock('electron', () => ({
  app: { getPath: mocks.appGetPath },
  BrowserWindow: { getAllWindows: vi.fn(() => [mocks.window]) },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.invokeHandlers.set(channel, handler);
    }),
    on: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.onHandlers.set(channel, handler);
    }),
  },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: mocks.logWarn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedTopLevelCindyRendererEvent: (event: { trusted: boolean }) => event.trusted,
}));
vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return { ...actual, getActiveAppSession: () => ({ ...actual.getActiveAppSession(), generation: mocks.generation }) };
});

import {
  onVoiceInputDictionaryChanged,
  registerVoiceInputDataStoreIpc,
  voiceInputDataStore,
  VoiceInputDataStore,
} from '../VoiceInputDataStore.js';
import { voiceDictionarySyncStore } from '../VoiceDictionarySyncStore.js';
import { addManualEntry, createEmptySyncState, createHlcClock } from '@cindy/voice-input-core';
import { companionVoicePreference, updateCompanionVoicePreference, updateSentencePlaybackPreference } from '../../voice-conversation/preferences.js';
import { createVoiceInputHistoryEntry, getDefaultVoiceInputSettings } from '../../../shared/voiceInputData.js';
import type { WebContents } from 'electron';

const isOverlaySender = (sender: WebContents) => Object.is(sender, mocks.window.webContents);

describe('VoiceInputDataStore persistence', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-input-data-store-'));
    mocks.dataDir = dataDir;
    mocks.window.webContents.send.mockClear();
    mocks.logWarn.mockClear();
    const syncInternal = voiceDictionarySyncStore as unknown as {
      data: unknown;
      dataOwnerId: unknown;
      pendingRecovery: unknown;
    };
    syncInternal.data = null;
    syncInternal.dataOwnerId = null;
    syncInternal.pendingRecovery = null;
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reopens per-companion speech preferences and persists reset without freezing a default', () => {
    const store = new VoiceInputDataStore();
    const choice = { providerId: 'tts-connection', agent: 'codex' as const, modelId: 'same-model', voice: 'voice-id', protocol: 'elevenlabs' as const };
    store.updateSettings({ conversationSelections: updateCompanionVoicePreference(store.getSettings(), 'companion', choice) });
    const reopened = new VoiceInputDataStore();
    expect(companionVoicePreference(reopened.getSettings(), 'companion')).toEqual({ selection: choice, customized: true, sentencePlayback: true });
    reopened.updateSettings({ conversationSelections: updateCompanionVoicePreference(reopened.getSettings(), 'companion', null) });
    expect(companionVoicePreference(new VoiceInputDataStore().getSettings(), 'companion')).toEqual({ selection: null, customized: false, sentencePlayback: true });
  });

  it('persists explicit sentence playback choices independently and deletes only the reset override', () => {
    const store = new VoiceInputDataStore();
    store.updateSettings({ conversationSentencePlayback: { companion: false, other: false } });
    const reopened = new VoiceInputDataStore();
    expect(companionVoicePreference(reopened.getSettings(), 'companion').sentencePlayback).toBe(false);
    expect(companionVoicePreference(reopened.getSettings(), 'new-companion').sentencePlayback).toBe(true);
    reopened.updateSettings({ conversationSentencePlayback: updateSentencePlaybackPreference(reopened.getSettings(), 'companion', null) });
    const reset = new VoiceInputDataStore().getSettings();
    expect(reset.conversationSentencePlayback).toEqual({ other: false });
    expect(companionVoicePreference(reset, 'companion').sentencePlayback).toBe(true);
  });

  it('关闭同步开关也会立刻广播,让在线手机清掉旧词典', () => {
    const store = new VoiceInputDataStore();
    const listener = vi.fn();
    const unsubscribe = onVoiceInputDictionaryChanged(listener);
    try {
      store.updateSettings({ dictionarySyncEnabled: false });
      expect(listener).toHaveBeenCalledWith({ immediate: true });
      listener.mockClear();
      store.updateSettings({ dictionarySyncEnabled: true });
      expect(listener).toHaveBeenCalledWith({ immediate: true });
    } finally {
      unsubscribe();
    }
  });

  it('恢复默认跨过开关边界也立刻广播:显式关闭后恢复默认不让在线设备留旧词典', () => {
    const store = new VoiceInputDataStore();
    const listener = vi.fn();
    const unsubscribe = onVoiceInputDictionaryChanged(listener);
    try {
      store.updateSettings({ dictionarySyncEnabled: false });
      expect(listener).toHaveBeenCalledWith({ immediate: true });
      listener.mockClear();
      const next = store.updateSettings({ dictionarySyncEnabled: null });
      expect(next.dictionarySyncEnabled).toBe(
        getDefaultVoiceInputSettings(process.platform).dictionarySyncEnabled,
      );
      expect(listener).toHaveBeenCalledWith({ immediate: true });
      listener.mockClear();
      store.updateSettings({ dictionarySyncEnabled: null });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('notifies shortcut subscribers after persistence and before renderer broadcast', () => {
    const store = new VoiceInputDataStore();
    store.updateSettings({ shortcut: getDefaultVoiceInputSettings('win32').shortcut });
    mocks.window.webContents.send.mockClear();
    const original = store.getSettings().shortcut;
    const changed = vi.fn(() => {
      expect(new VoiceInputDataStore().getSettings().shortcut).toBeNull();
      expect(mocks.window.webContents.send).not.toHaveBeenCalled();
    });
    const unsubscribe = store.subscribeShortcut(changed);
    store.updateSettings({ shortcut: null });
    expect(changed).toHaveBeenCalledTimes(1);
    store.updateSettings({ language: 'ja' });
    expect(changed).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.updateSettings({ shortcut: original });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('writes the candidate before committing state and broadcasting it', () => {
    const store = new VoiceInputDataStore();

    const next = store.updateSettings({ language: 'en' });
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'voice-input-data.v1.json'), 'utf8'),
    ) as { settings: { language: string } };

    expect(next.language).toBe('en');
    expect(persisted.settings.language).toBe('en');
    expect(store.getSettings().language).toBe('en');
    expect(mocks.window.webContents.send).toHaveBeenCalledTimes(1);
    expect(mocks.window.webContents.send).toHaveBeenCalledWith(
      'voice-input:data-changed',
      expect.objectContaining({ settings: expect.objectContaining({ language: 'en' }) }),
    );
  });

  it.each([
    ['writeFileSync', 'disk full'],
    ['renameSync', 'rename denied'],
  ])('keeps the previous state and does not broadcast when %s fails', (_operation, message) => {
    const store = new VoiceInputDataStore();
    store.updateSettings({ language: 'en' });
    mocks.window.webContents.send.mockClear();
    const before = store.getSnapshot();
    const shortcutChanged = vi.fn();
    store.subscribeShortcut(shortcutChanged);
    const failure = new Error(message);

    const method = _operation === 'writeFileSync' ? 'writeFileSync' : 'renameSync';
    vi.spyOn(fs, method).mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => store.updateSettings({ language: 'ja', shortcut: null })).toThrow(
      `voice input data write failed: ${message}`,
    );
    expect(shortcutChanged).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toEqual(before);
    expect(mocks.window.webContents.send).not.toHaveBeenCalled();
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'voice-input-data.v1.json'), 'utf8'),
    ) as { settings: { language: string } };
    expect(persisted.settings.language).toBe('en');
  });

  it('always completes sync history update and delete IPC calls', () => {
    registerVoiceInputDataStoreIpc(isOverlaySender);

    const recordEvent: { returnValue?: unknown } = {};
    mocks.onHandlers.get('voice-input:history:record')?.(recordEvent, '原始语音文本');
    expect(recordEvent.returnValue).toEqual(expect.any(String));

    const updateEvent: { returnValue?: unknown } = {};
    mocks.onHandlers.get('voice-input:history:update')?.(updateEvent, {
      id: recordEvent.returnValue,
      text: '润色后文本',
    });
    expect(updateEvent.returnValue).toBe(true);
    expect(voiceInputDataStore.getHistory()).toEqual([
      expect.objectContaining({ id: recordEvent.returnValue, text: '润色后文本' }),
    ]);

    const deleteEvent: { returnValue?: unknown } = {};
    mocks.onHandlers.get('voice-input:history:delete')?.(deleteEvent, recordEvent.returnValue);
    expect(deleteEvent.returnValue).toBe(true);
    expect(voiceInputDataStore.getHistory()).toEqual([]);

    const invalidUpdateEvent: { returnValue?: unknown } = {};
    mocks.onHandlers.get('voice-input:history:update')?.(invalidUpdateEvent, {});
    expect(invalidUpdateEvent.returnValue).toBe(true);

    const invalidDeleteEvent: { returnValue?: unknown } = {};
    mocks.onHandlers.get('voice-input:history:delete')?.(invalidDeleteEvent, undefined);
    expect(invalidDeleteEvent.returnValue).toBe(true);
  });

  it('uses the stored ID for duplicate history and rejects untrusted or old-account writes', () => {
    registerVoiceInputDataStoreIpc(isOverlaySender);
    const record = mocks.invokeHandlers.get('voice-input:history:record-async')!;
    const update = mocks.invokeHandlers.get('voice-input:history:update-async')!;
    const overlay = { sender: mocks.window.webContents, trusted: true };
    const subframe = { ...overlay, trusted: false };
    const otherWindow = { ...overlay, sender: {} };
    for (const caller of [subframe, otherWindow]) {
      expect(() => record(caller, 'injected')).toThrow('PERMISSION_DENIED');
      expect(() => update(caller, {})).toThrow('PERMISSION_DENIED');
    }
    expect(() => record(overlay, { id: 'caller-selected', text: 'duplicate' })).toThrow('INVALID_PARAMS');
    const originalId = voiceInputDataStore.recordHistory('duplicate');
    const receipt = record(overlay, 'duplicate') as { id: string; ownerGeneration: number };
    expect(receipt.id).toBe(originalId);
    update(overlay, { ...receipt, text: 'refined', rawText: 'duplicate' });
    mocks.generation++;
    try {
      expect(() => update(overlay, { ...receipt, text: 'stale' })).toThrow('PERMISSION_DENIED');
      expect(voiceInputDataStore.getHistory()).toEqual([
        expect.objectContaining({ id: originalId, text: 'refined', rawText: 'duplicate' }),
      ]);
    } finally {
      mocks.generation--;
    }
    expect(mocks.invokeHandlers.has('voice-input:history:delete-async')).toBe(false);
  });

  it('returns a decodable INTERNAL result from sync history IPC on write failure', () => {
    registerVoiceInputDataStoreIpc(isOverlaySender);
    voiceInputDataStore.getSnapshot();
    const longText = '历史记录'.repeat(80);
    const internal = voiceInputDataStore as unknown as {
      state: { history: Array<NonNullable<ReturnType<typeof createVoiceInputHistoryEntry>>> };
    };
    internal.state.history = Array.from({ length: 276 }, (_, index) =>
      createVoiceInputHistoryEntry(`${index} ${longText}`),
    ).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('rename denied');
    });

    const event: { returnValue?: unknown } = {};
    mocks.onHandlers.get('voice-input:history:get-for-refinement')?.(event);

    expect(event.returnValue).toEqual({
      ok: false,
      code: 'INTERNAL',
      message: 'voice input data write failed: rename denied',
    });
  });

  it('migrates legacy Linux shortcut:null once on X11 and preserves subsequent manual clears', () => {
    const prevDisplay = process.env.DISPLAY;
    const prevSessionType = process.env.XDG_SESSION_TYPE;
    const prevWayland = process.env.WAYLAND_DISPLAY;
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    process.env.DISPLAY = ':0';
    process.env.XDG_SESSION_TYPE = 'x11';
    delete process.env.WAYLAND_DISPLAY;

    try {
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      fs.writeFileSync(
        dataFile,
        JSON.stringify({ version: 1, settings: { shortcut: null }, history: [] }),
        'utf-8',
      );

      const firstLoad = new VoiceInputDataStore();
      expect(firstLoad.getSettings().shortcut).toEqual({
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false },
      });

      const persistedAfterMigration = JSON.parse(fs.readFileSync(dataFile, 'utf-8')) as {
        linuxX11DefaultShortcutMigrated?: boolean;
        settings: { shortcut: unknown };
      };
      expect(persistedAfterMigration.linuxX11DefaultShortcutMigrated).toBe(true);
      expect(persistedAfterMigration.settings.shortcut).toEqual({
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false },
      });

      firstLoad.updateSettings({ shortcut: null });
      const reopenedAfterClear = new VoiceInputDataStore();
      expect(reopenedAfterClear.getSettings().shortcut).toBeNull();
      const persistedAfterClear = JSON.parse(fs.readFileSync(dataFile, 'utf-8')) as {
        linuxX11DefaultShortcutMigrated?: boolean;
        settings: { shortcut: unknown };
      };
      expect(persistedAfterClear.linuxX11DefaultShortcutMigrated).toBe(true);
      expect(persistedAfterClear.settings.shortcut).toBeNull();
    } finally {
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
      if (prevSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = prevSessionType;
      if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = prevWayland;
    }
  });

  it('does not stamp X11 shortcut migration on Wayland so a later switch to X11 still migrates once', () => {
    const prevDisplay = process.env.DISPLAY;
    const prevSessionType = process.env.XDG_SESSION_TYPE;
    const prevWayland = process.env.WAYLAND_DISPLAY;
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');

    try {
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      fs.writeFileSync(
        dataFile,
        JSON.stringify({ version: 1, settings: { shortcut: null }, history: [] }),
        'utf-8',
      );

      process.env.DISPLAY = ':0';
      process.env.XDG_SESSION_TYPE = 'wayland';
      process.env.WAYLAND_DISPLAY = 'wayland-0';
      const waylandStore = new VoiceInputDataStore();
      expect(waylandStore.getSettings().shortcut).toBeNull();
      waylandStore.updateSettings({ language: 'en' });
      const persistedWayland = JSON.parse(fs.readFileSync(dataFile, 'utf-8')) as {
        linuxX11DefaultShortcutMigrated?: boolean;
      };
      expect(persistedWayland.linuxX11DefaultShortcutMigrated).toBeUndefined();

      process.env.XDG_SESSION_TYPE = 'x11';
      delete process.env.WAYLAND_DISPLAY;
      const x11Store = new VoiceInputDataStore();
      expect(x11Store.getSettings().shortcut).toEqual({
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false },
      });
    } finally {
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
      if (prevSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = prevSessionType;
      if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = prevWayland;
    }
  });

  it('migrates legacy renderer localStorage shortcut:null when no main data file exists yet on X11', () => {
    const prevDisplay = process.env.DISPLAY;
    const prevSessionType = process.env.XDG_SESSION_TYPE;
    const prevWayland = process.env.WAYLAND_DISPLAY;
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    process.env.DISPLAY = ':0';
    process.env.XDG_SESSION_TYPE = 'x11';
    delete process.env.WAYLAND_DISPLAY;

    try {
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      expect(fs.existsSync(dataFile)).toBe(false);

      const store = new VoiceInputDataStore();
      const snapshot = store.migrateLegacyRendererStorage({
        settingsRaw: JSON.stringify({ shortcut: null, language: 'en' }),
      });

      const expectedDefault = {
        trigger: 'keyboard',
        code: 'Space',
        key: ' ',
        modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false },
      };
      expect(snapshot.settings.language).toBe('en');
      expect(snapshot.settings.shortcut).toEqual(expectedDefault);

      const persisted = JSON.parse(fs.readFileSync(dataFile, 'utf-8')) as {
        legacyRendererStorageMigrated?: boolean;
        linuxX11DefaultShortcutMigrated?: boolean;
        settings: { shortcut: unknown };
      };
      expect(persisted.legacyRendererStorageMigrated).toBe(true);
      expect(persisted.linuxX11DefaultShortcutMigrated).toBe(true);
      expect(persisted.settings.shortcut).toEqual(expectedDefault);

      store.updateSettings({ shortcut: null });
      const reopened = new VoiceInputDataStore();
      expect(reopened.getSettings().shortcut).toBeNull();
    } finally {
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
      if (prevSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = prevSessionType;
      if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = prevWayland;
    }
  });

  it('preserves explicit shortcut:null on fresh X11 install without renderer legacy migration', () => {
    const prevDisplay = process.env.DISPLAY;
    const prevSessionType = process.env.XDG_SESSION_TYPE;
    const prevWayland = process.env.WAYLAND_DISPLAY;
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    process.env.DISPLAY = ':0';
    process.env.XDG_SESSION_TYPE = 'x11';
    delete process.env.WAYLAND_DISPLAY;

    try {
      const store = new VoiceInputDataStore();
      expect(store.getSettings().shortcut).not.toBeNull();
      store.updateSettings({ shortcut: null });

      const reopened = new VoiceInputDataStore();
      expect(reopened.getSettings().shortcut).toBeNull();
    } finally {
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
      if (prevSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = prevSessionType;
      if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = prevWayland;
    }
  });

  describe('读取失败与 JSON 损坏保护', () => {
    function failDataRead(target: string, code: string, message: string, active: () => boolean) {
      const orig = fs.readFileSync.bind(fs);
      return vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
        if (active() && p === target) {
          throw Object.assign(new Error(message), { code });
        }
        return orig(p, opts as never);
      }) as typeof fs.readFileSync);
    }

    it('暂时读不出时使用保守内存设置、拒绝覆盖且不创建损坏备份，恢复后广播一次并正常保存', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      vi.stubEnv('DISPLAY', ':0');
      vi.stubEnv('XDG_SESSION_TYPE', 'x11');
      vi.stubEnv('WAYLAND_DISPLAY', undefined);
      vi.stubEnv('WAYLAND_SOCKET', undefined);
      vi.stubEnv('XWAYLAND_DISPLAY', undefined);

      const seed = new VoiceInputDataStore();
      seed.updateSettings({ language: 'ja', shortcut: null });
      const oldId = seed.recordHistory('previous dictation sentence');
      expect(oldId).toEqual(expect.any(String));

      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      const beforeBytes = fs.readFileSync(dataFile);
      mocks.window.webContents.send.mockClear();

      const reopened = new VoiceInputDataStore();
      const shortcutListener = vi.fn();
      const settingsListener = vi.fn();
      const observedShortcut = vi.fn();
      const dictionaryListener = vi.fn();
      reopened.subscribeShortcut(shortcutListener);
      reopened.onSettingsUpdated(settingsListener);
      const offDictionary = onVoiceInputDictionaryChanged(dictionaryListener);
      let failing = true;
      const spy = failDataRead(dataFile, 'EMFILE', 'EMFILE: too many open files', () => failing);
      const offShortcut = reopened.observeShortcut(observedShortcut);
      expect(observedShortcut).toHaveBeenLastCalledWith(expect.objectContaining({ code: expect.any(String) }));
      expect(reopened.isDataAvailable()).toBe(false);

      const fallbackSettings = reopened.getSettings();
      expect(fallbackSettings.refinementEnabled).toBe(false);
      expect(fallbackSettings.autoDictionaryEnabled).toBe(false);
      expect(fallbackSettings.dictionarySyncEnabled).toBe(false);
      expect(fallbackSettings.offlineAsrEnabled).toBe(true);
      expect(fallbackSettings.offlineAsrAlwaysLocal).toBe(true);
      expect(reopened.getHistory()).toEqual([]);
      expect(reopened.getHistoryForRefinement()).toEqual([]);
      expect(() => reopened.recordHistory('during outage')).toThrow(/EMFILE/);
      expect(() => reopened.updateSettings({ language: 'en' })).toThrow(/EMFILE/);
      expect(() => reopened.deleteHistoryEntry(oldId!)).toThrow(/EMFILE/);
      expect(() => reopened.migrateLegacyRendererStorage({ settingsRaw: '{"language":"en"}' })).toThrow(/EMFILE/);
      expect(mocks.window.webContents.send).not.toHaveBeenCalled();
      expect(shortcutListener).not.toHaveBeenCalled();
      expect(settingsListener).not.toHaveBeenCalled();
      expect(fs.readdirSync(dataDir).filter((name) => name.includes('.corrupt-'))).toEqual([]);
      spy.mockRestore();

      expect(fs.readFileSync(dataFile).equals(beforeBytes)).toBe(true);

      failing = false;
      const recovered = reopened.getSnapshot();
      expect(recovered.settings.language).toBe('ja');
      expect(recovered.settings.shortcut).toBeNull();
      expect(recovered.history.map((entry) => entry.text)).toEqual(['previous dictation sentence']);
      expect(reopened.isDataAvailable()).toBe(true);
      expect(observedShortcut).toHaveBeenLastCalledWith(null);
      expect(dictionaryListener.mock.calls).toEqual([[{ immediate: true }]]);
      offShortcut();
      offDictionary();
      expect(mocks.window.webContents.send).toHaveBeenCalledTimes(1);
      expect(mocks.window.webContents.send).toHaveBeenCalledWith(
        'voice-input:data-changed',
        expect.objectContaining({
          settings: expect.objectContaining({ language: 'ja', shortcut: null }),
        }),
      );
      expect(shortcutListener).toHaveBeenCalledTimes(1);
      expect(settingsListener).not.toHaveBeenCalled();

      reopened.getSnapshot();
      reopened.getSettings();
      reopened.getHistory();
      expect(mocks.window.webContents.send).toHaveBeenCalledTimes(1);
      expect(shortcutListener).toHaveBeenCalledTimes(1);
      expect(settingsListener).not.toHaveBeenCalled();

      const newId = reopened.recordHistory('after recovery sentence');
      expect(newId).toEqual(expect.any(String));
      reopened.updateSettings({ refinementEnabled: false });

      const after = new VoiceInputDataStore();
      expect(after.getSettings().language).toBe('ja');
      expect(after.getSettings().shortcut).toBeNull();
      expect(after.getSettings().refinementEnabled).toBe(false);
      expect(after.getHistory().map((entry) => entry.text)).toEqual([
        'after recovery sentence',
        'previous dictation sentence',
      ]);
    });

    it('暂时读不出时词典增删与远端合并均先拒写，词典同步文件一字节不变', () => {
      const seed = new VoiceInputDataStore();
      const seededSettings = seed.addManualDictionaryEntry('SeedTerm');
      const seedEntryId = seededSettings.dictionaryEntries[0]?.id;
      expect(seedEntryId).toEqual(expect.any(String));

      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      const syncFile = path.join(dataDir, 'voice-dictionary-sync.v1.json');
      expect(fs.existsSync(syncFile)).toBe(true);
      const beforeDataBytes = fs.readFileSync(dataFile);
      const beforeSyncBytes = fs.readFileSync(syncFile);

      const remoteMutation = addManualEntry(
        createEmptySyncState(),
        createHlcClock('remote-peer', Date.now() + 10_000),
        { text: 'RemotePeerTerm', nowMs: Date.now() + 10_000 },
      );

      const reopened = new VoiceInputDataStore();
      let failing = true;
      const spy = failDataRead(dataFile, 'EACCES', 'EACCES: permission denied', () => failing);

      expect(() => reopened.addManualDictionaryEntry('BlockedLocalTerm')).toThrow(/EACCES/);
      expect(() => reopened.deleteDictionaryEntries([seedEntryId!])).toThrow(/EACCES/);
      expect(() => reopened.mergeRemoteDictionaryState(remoteMutation.state)).toThrow(/EACCES/);
      spy.mockRestore();

      expect(fs.readFileSync(syncFile).equals(beforeSyncBytes)).toBe(true);
      expect(fs.readFileSync(dataFile).equals(beforeDataBytes)).toBe(true);

      failing = false;
      expect(reopened.mergeRemoteDictionaryState(remoteMutation.state)).toBe(true);
      expect(reopened.getSettings().dictionaryEntries.map((entry) => entry.text)).toEqual(
        expect.arrayContaining(['SeedTerm', 'RemotePeerTerm']),
      );
    });

    it('词典写入先标记物化再落盘，且首次补存同步标记失败时保留已读状态与 dictionarySyncInitialized=true', () => {
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      fs.writeFileSync(
        dataFile,
        JSON.stringify({
          version: 1,
          settings: { language: 'ja', shortcut: null },
          history: [{ id: 'h-1', text: 'kept entry', createdAt: 100 }],
        }),
        'utf-8',
      );

      const origRename = fs.renameSync.bind(fs);
      const renameFailSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (to === dataFile) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return origRename(from, to);
      }) as typeof fs.renameSync);

      const store = new VoiceInputDataStore();
      expect(store.getSettings().language).toBe('ja');
      expect(store.getHistory().map((entry) => entry.text)).toEqual(['kept entry']);
      expect(
        (store as unknown as { state: { dictionarySyncInitialized?: boolean } | null }).state
          ?.dictionarySyncInitialized,
      ).toBe(true);
      renameFailSpy.mockRestore();

      const order: string[] = [];
      const origMark = voiceDictionarySyncStore.markMaterialized.bind(voiceDictionarySyncStore);
      const markSpy = vi.spyOn(voiceDictionarySyncStore, 'markMaterialized').mockImplementation((materialized) => {
        order.push('markMaterialized');
        return origMark(materialized);
      });
      const renameOrderSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (to === dataFile) order.push('saveDataFile');
        return origRename(from, to);
      }) as typeof fs.renameSync);

      store.addManualDictionaryEntry('OrderCheckTerm');
      markSpy.mockRestore();
      renameOrderSpy.mockRestore();
      expect(order.indexOf('markMaterialized')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('saveDataFile')).toBeGreaterThan(order.indexOf('markMaterialized'));
    });

    it.each([
      ['语法损坏的 JSON', '{"a":SECRET}'],
      ['非对象根 JSON', '[]'],
    ])('%s 读取给保守值且日志不带正文并去重；写入前先复制备份再原子替换，备份失败则拒写', (_label, brokenContent) => {
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      fs.writeFileSync(dataFile, brokenContent, 'utf-8');
      const beforeBytes = fs.readFileSync(dataFile);
      mocks.window.webContents.send.mockClear();
      mocks.logWarn.mockClear();

      const store = new VoiceInputDataStore();
      const fallback = store.getSettings();
      expect(fallback.refinementEnabled).toBe(false);
      expect(fallback.autoDictionaryEnabled).toBe(false);
      expect(fallback.dictionarySyncEnabled).toBe(false);
      expect(fallback.offlineAsrEnabled).toBe(true);
      expect(fallback.offlineAsrAlwaysLocal).toBe(true);
      expect(store.getHistory()).toEqual([]);
      expect(store.getHistoryForRefinement()).toEqual([]);
      expect(mocks.window.webContents.send).not.toHaveBeenCalled();
      expect(mocks.logWarn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain('SECRET');
      expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain('Unexpected token');
      expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain('SyntaxError');
      expect(fs.readFileSync(dataFile).equals(beforeBytes)).toBe(true);

      const origRename = fs.renameSync.bind(fs);
      const blockBackupSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to).includes('.corrupt-')) {
          throw Object.assign(new Error('EACCES: cannot create corrupt backup'), { code: 'EACCES' });
        }
        return origRename(from, to);
      }) as typeof fs.renameSync);

      expect(() => store.updateSettings({ language: 'ja' })).toThrow(/EACCES/);
      blockBackupSpy.mockRestore();
      expect(fs.readFileSync(dataFile).equals(beforeBytes)).toBe(true);
      expect(fs.readdirSync(dataDir).filter((name) => name.includes('.corrupt-'))).toEqual([]);
      expect(mocks.window.webContents.send).not.toHaveBeenCalled();

      const updated = store.updateSettings({ language: 'ja' });
      expect(updated.language).toBe('ja');
      expect(updated.refinementEnabled).toBe(false);
      expect(updated.autoDictionaryEnabled).toBe(false);
      expect(updated.dictionarySyncEnabled).toBe(false);
      expect(updated.offlineAsrEnabled).toBe(true);
      expect(updated.offlineAsrAlwaysLocal).toBe(true);

      const backups = fs.readdirSync(dataDir).filter((name) => /^voice-input-data\.v1\.json\.corrupt-\d+$/.test(name));
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(path.join(dataDir, backups[0]!)).equals(beforeBytes)).toBe(true);

      const reopened = new VoiceInputDataStore();
      const persisted = reopened.getSettings();
      expect(persisted.language).toBe('ja');
      expect(persisted.refinementEnabled).toBe(false);
      expect(persisted.autoDictionaryEnabled).toBe(false);
      expect(persisted.dictionarySyncEnabled).toBe(false);
      expect(persisted.offlineAsrEnabled).toBe(true);
      expect(persisted.offlineAsrAlwaysLocal).toBe(true);
    });

    it('损坏重建写主文件失败时原损坏文件不变、继续返回保守值且不广播，重试不重复备份并可成功（含仅 .bak）', () => {
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      const brokenPrimary = '{"a":CORRUPT_PRIMARY}';
      fs.writeFileSync(dataFile, brokenPrimary, 'utf-8');
      const beforePrimaryBytes = fs.readFileSync(dataFile);
      mocks.window.webContents.send.mockClear();

      const origRename = fs.renameSync.bind(fs);
      let failPrimarySave = true;
      const saveFailSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (failPrimarySave && to === dataFile) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return origRename(from, to);
      }) as typeof fs.renameSync);

      const store = new VoiceInputDataStore();
      expect(() => store.updateSettings({ language: 'ja' })).toThrow(/ENOSPC/);
      expect(fs.readFileSync(dataFile).equals(beforePrimaryBytes)).toBe(true);
      expect(mocks.window.webContents.send).not.toHaveBeenCalled();

      const afterFailSettings = store.getSettings();
      expect(afterFailSettings.refinementEnabled).toBe(false);
      expect(afterFailSettings.autoDictionaryEnabled).toBe(false);
      expect(afterFailSettings.dictionarySyncEnabled).toBe(false);
      expect(afterFailSettings.offlineAsrEnabled).toBe(true);
      expect(afterFailSettings.offlineAsrAlwaysLocal).toBe(true);
      expect(mocks.window.webContents.send).not.toHaveBeenCalled();

      failPrimarySave = false;
      const retried = store.updateSettings({ language: 'ja' });
      saveFailSpy.mockRestore();
      expect(retried.language).toBe('ja');
      expect(retried.refinementEnabled).toBe(false);
      expect(retried.offlineAsrAlwaysLocal).toBe(true);

      const backups = fs.readdirSync(dataDir).filter((name) => /^voice-input-data\.v1\.json\.corrupt-\d+/.test(name));
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(path.join(dataDir, backups[0]!)).equals(beforePrimaryBytes)).toBe(true);

      const bakOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-input-bak-only-'));
      try {
        mocks.dataDir = bakOnlyDir;
        const bakPrimary = path.join(bakOnlyDir, 'voice-input-data.v1.json');
        const bakFile = `${bakPrimary}.bak`;
        const brokenBak = '{"a":CORRUPT_BAK}';
        fs.writeFileSync(bakFile, brokenBak, 'utf-8');
        const beforeBakBytes = fs.readFileSync(bakFile);
        mocks.window.webContents.send.mockClear();

        let failBakSave = true;
        const bakSaveFailSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
          if (failBakSave && to === bakPrimary) {
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          }
          return origRename(from, to);
        }) as typeof fs.renameSync);

        const bakStore = new VoiceInputDataStore();
        expect(() => bakStore.updateSettings({ language: 'en' })).toThrow(/ENOSPC/);
        expect(fs.existsSync(bakPrimary)).toBe(false);
        expect(fs.readFileSync(bakFile).equals(beforeBakBytes)).toBe(true);
        expect(bakStore.getSettings().refinementEnabled).toBe(false);
        expect(mocks.window.webContents.send).not.toHaveBeenCalled();

        failBakSave = false;
        const rebuiltBak = bakStore.updateSettings({ language: 'en' });
        bakSaveFailSpy.mockRestore();
        expect(rebuiltBak.language).toBe('en');
        expect(rebuiltBak.refinementEnabled).toBe(false);
        expect(fs.existsSync(bakPrimary)).toBe(true);
        expect(fs.existsSync(bakFile)).toBe(false);
        const bakBackups = fs.readdirSync(bakOnlyDir).filter((name) => /^voice-input-data\.v1\.json\.corrupt-\d+/.test(name));
        expect(bakBackups).toHaveLength(1);
        expect(fs.readFileSync(path.join(bakOnlyDir, bakBackups[0]!)).equals(beforeBakBytes)).toBe(true);
      } finally {
        mocks.dataDir = dataDir;
        fs.rmSync(bakOnlyDir, { recursive: true, force: true });
      }
    });

    it('同一种读失败只记第一次日志，恢复后再出错会重新记录', () => {
      const seed = new VoiceInputDataStore();
      seed.updateSettings({ language: 'ja' });
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');

      const store = new VoiceInputDataStore();
      let failing = true;
      const spy = failDataRead(dataFile, 'EMFILE', 'EMFILE: too many open files', () => failing);
      mocks.logWarn.mockClear();

      store.getSettings();
      store.getHistory();
      store.getSnapshot();
      expect(mocks.logWarn).toHaveBeenCalledTimes(1);

      failing = false;
      expect(store.getSettings().language).toBe('ja');

      (store as unknown as { state: unknown }).state = null;
      failing = true;
      store.getSettings();
      store.getHistory();
      expect(mocks.logWarn).toHaveBeenCalledTimes(2);
      spy.mockRestore();
    });

    it('通过真实 IPC 入口遇读错时返回可解码错误且不覆盖原文件，恢复后正常落盘', () => {
      registerVoiceInputDataStoreIpc(isOverlaySender);
      const internal = voiceInputDataStore as unknown as { state: unknown };
      internal.state = null;

      voiceInputDataStore.updateSettings({ language: 'ja', shortcut: null });
      voiceInputDataStore.recordHistory('existing ipc history');
      const dataFile = path.join(dataDir, 'voice-input-data.v1.json');
      const beforeBytes = fs.readFileSync(dataFile);
      mocks.window.webContents.send.mockClear();

      internal.state = null;
      let failing = true;
      const spy = failDataRead(dataFile, 'EACCES', 'EACCES: permission denied', () => failing);

      const syncRecordEvent: { returnValue?: unknown } = {};
      mocks.onHandlers.get('voice-input:history:record')?.(syncRecordEvent, 'new while unreadable');
      expect(syncRecordEvent.returnValue).toEqual({
        ok: false,
        code: 'INTERNAL',
        message: expect.stringContaining('EACCES'),
      });

      const refinementEvent: { returnValue?: unknown } = {};
      mocks.onHandlers.get('voice-input:history:get-for-refinement')?.(refinementEvent);
      expect(refinementEvent.returnValue).toEqual([]);

      const overlay = { sender: mocks.window.webContents, trusted: true };
      expect(() =>
        mocks.invokeHandlers.get('voice-input:history:record-async')?.(overlay, 'overlay while unreadable'),
      ).toThrow(/INTERNAL/);

      expect(() =>
        mocks.invokeHandlers.get('voice-input:settings:update')?.({}, { language: 'en' }),
      ).toThrow(/INTERNAL/);

      expect(mocks.window.webContents.send).not.toHaveBeenCalled();
      spy.mockRestore();
      expect(fs.readFileSync(dataFile).equals(beforeBytes)).toBe(true);

      failing = false;
      const recoveredEvent: { returnValue?: unknown } = {};
      mocks.onHandlers.get('voice-input:history:record')?.(recoveredEvent, 'recorded after recovery');
      expect(recoveredEvent.returnValue).toEqual(expect.any(String));

      const after = new VoiceInputDataStore();
      expect(after.getSettings().language).toBe('ja');
      expect(after.getSettings().shortcut).toBeNull();
      expect(after.getHistory().map((entry) => entry.text)).toEqual([
        'recorded after recovery',
        'existing ipc history',
      ]);
    });
  });
});
