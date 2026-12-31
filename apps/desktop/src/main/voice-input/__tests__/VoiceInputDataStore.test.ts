import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => {
  const onHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const invokeHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const quitDisposers: Array<{ name: string; fn: () => void | Promise<void>; phase?: string }> = [];
  const window = {
    isDestroyed: vi.fn(() => false),
    webContents: { send: vi.fn() },
  };
  return {
    dataDir: '',
    window,
    onHandlers, invokeHandlers, quitDisposers, generation: 0,
    appGetPath: vi.fn(() => mocks.dataDir),
    onQuit: vi.fn((name: string, fn: () => void | Promise<void>, phase?: string) => {
      quitDisposers.push({ name, fn, phase });
    }),
  };
});

class MockMessagePort {
  private peer: MockMessagePort | null = null;
  private listeners = new Set<(event: { data: unknown }) => void>();
  closed = false;
  connect(peer: MockMessagePort) {
    this.peer = peer;
  }
  once(_event: string, listener: (event: { data: unknown }) => void) {
    const wrapped = (payload: { data: unknown }) => {
      this.listeners.delete(wrapped);
      listener(payload);
    };
    this.listeners.add(wrapped);
  }
  start() {}
  postMessage(data: unknown) {
    if (!this.peer) return;
    for (const listener of [...this.peer.listeners]) {
      listener({ data });
    }
  }
  close() {
    this.closed = true;
    this.listeners.clear();
  }
}

vi.mock('electron', () => ({
  app: { getPath: mocks.appGetPath },
  BrowserWindow: { getAllWindows: vi.fn(() => [mocks.window]) },
  MessageChannelMain: class {
    port1 = new MockMessagePort();
    port2 = new MockMessagePort();
    constructor() {
      this.port1.connect(this.port2);
      this.port2.connect(this.port1);
    }
  },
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
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../lifecycle.js', () => ({
  onQuit: mocks.onQuit,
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
  flushPendingVoiceInputRendererEdits,
  onVoiceInputDictionaryChanged,
  registerVoiceInputDataStoreIpc,
  voiceInputDataStore,
  VoiceInputDataStore,
} from '../VoiceInputDataStore.js';
import { companionVoicePreference, updateCompanionVoicePreference, updateSentencePlaybackPreference } from '../../voice-conversation/preferences.js';
import {
  DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS,
  createVoiceInputHistoryEntry,
  getDefaultVoiceInputSettings,
} from '../../../shared/voiceInputData.js';
import type { WebContents } from 'electron';

const isOverlaySender = (sender: WebContents) => Object.is(sender, mocks.window.webContents);

describe('VoiceInputDataStore persistence', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-input-data-store-'));
    mocks.dataDir = dataDir;
    mocks.window.webContents.send.mockClear();
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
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

  it('distinguishes a failed preferences read from a new account without a selection', () => {
    expect(new VoiceInputDataStore().getSettings().voiceReplyModel).toBeUndefined();
    fs.writeFileSync(path.join(dataDir, 'voice-input-data.v1.json'), '{', 'utf8');
    expect(new VoiceInputDataStore().getSettings().voiceReplyModel).toEqual({ pin: '' });
  });

  it('reloads independent speech reply selections and keeps corrupt explicit pins blocked until cleared', () => {
    const global = { pin: 'cat:global:codex:fast', reasoningEffort: 'low' };
    const bot = { pin: 'cat:buddy:pi:fast' };
    new VoiceInputDataStore().updateSettings({
      voiceReplyModel: global, companionReplyModels: { bot, broken: { pin: 'bad' } },
    });
    const reopened = new VoiceInputDataStore();
    expect(reopened.getSettings()).toMatchObject({
      voiceReplyModel: global, companionReplyModels: { bot, broken: { pin: '' } },
    });
    reopened.updateSettings({ companionReplyModels: {} });
    expect(new VoiceInputDataStore().getSettings().voiceReplyModel).toEqual(global);
    reopened.updateSettings({ voiceReplyModel: null });
    const cleared = new VoiceInputDataStore().getSettings();
    expect(cleared.voiceReplyModel).toBeUndefined();
    expect(cleared.companionReplyModels).toBeUndefined();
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

  it('registers an async quit disposer that flushes pending settings edits from live non-overlay renderers before exit', async () => {
    registerVoiceInputDataStoreIpc(isOverlaySender);
    const disposer = mocks.quitDisposers.find((item) => item.name === 'voice-input-pending-settings');
    expect(disposer?.phase).toBe('async');

    voiceInputDataStore.updateSettings({ refinementInstructions: '自定义要求' });

    const destroyedListeners = new Set<() => void>();
    const mainSender = {
      isDestroyed: vi.fn(() => false),
      once: vi.fn((event: string, listener: () => void) => {
        if (event === 'destroyed') destroyedListeners.add(listener);
      }),
      removeListener: vi.fn((event: string, listener: () => void) => {
        if (event === 'destroyed') destroyedListeners.delete(listener);
      }),
      postMessage: vi.fn((channel: string, _message: unknown, ports: MockMessagePort[]) => {
        expect(channel).toBe('voice-input:flush-pending-settings');
        mocks.invokeHandlers.get('voice-input:settings:update')?.({}, { refinementInstructions: '' });
        ports[0]?.postMessage('done');
      }),
    };
    const overlayEvent: { sender: unknown; returnValue?: unknown } = {
      sender: mocks.window.webContents,
    };
    mocks.onHandlers.get('voice-input:data:get')?.(overlayEvent);

    const mainEvent: { sender: unknown; returnValue?: unknown } = {
      sender: mainSender,
    };
    mocks.onHandlers.get('voice-input:data:get')?.(mainEvent);

    await flushPendingVoiceInputRendererEdits();

    expect(mainSender.postMessage).toHaveBeenCalledTimes(1);
    expect(voiceInputDataStore.getSettings().refinementInstructions).toBe(
      DEFAULT_VOICE_INPUT_REFINEMENT_INSTRUCTIONS,
    );

    mainSender.isDestroyed.mockReturnValue(true);
    for (const listener of [...destroyedListeners]) listener();
    await flushPendingVoiceInputRendererEdits();
    expect(mainSender.postMessage).toHaveBeenCalledTimes(1);
  });
});
