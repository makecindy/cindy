import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  settings: { wakeWordEnabled: true },
  dbReadyListeners: [] as Array<() => void>,
  invalidatedListeners: [] as Array<() => void>,
  committedListeners: [] as Array<() => void>,
  stableListeners: [] as Array<() => void>,
  applySettings: vi.fn(),
  setPaused: vi.fn(),
  captureFailed: vi.fn(),
  ipcListeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}));

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  ipcMain: {
    handle: vi.fn(),
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      m.ipcListeners.set(channel, listener);
    },
  },
}));

vi.mock('../service.js', () => ({
  getWakeWordService: () => ({
    applySettings: m.applySettings,
    setPaused: m.setPaused,
    getStatus: vi.fn(),
    feed: vi.fn(),
    recordTiming: vi.fn(),
    captureFailed: m.captureFailed,
    shutdown: vi.fn(),
  }),
  isWakeWordMainWindowSender: () => true,
  parseCaptureErrorPayload: (value: unknown) => {
    if (!value || typeof value !== 'object') return null;
    const record = value as { message?: unknown; epoch?: unknown };
    if (typeof record.epoch !== 'number') return null;
    return {
      message: typeof record.message === 'string' ? record.message.slice(0, 200) : 'microphone',
      epoch: record.epoch,
    };
  },
}));
vi.mock('../../../localDb/client/current.js', () => ({
  onCurrentDbClientInstalled: (listener: () => void) => {
    m.dbReadyListeners.push(listener);
    return () => undefined;
  },
}));
vi.mock('../../../maker-ipc/botProfilesChangedSignal.js', () => ({
  subscribeBotProfilesChanged: () => () => undefined,
}));
vi.mock('../../../appSessionState.js', () => ({
  onAppSessionInvalidated: (listener: () => void) => {
    m.invalidatedListeners.push(listener);
    return () => undefined;
  },
  onAppSessionCommitted: (listener: () => void) => {
    m.committedListeners.push(listener);
    return () => undefined;
  },
  onAppSessionStable: (listener: () => void) => {
    m.stableListeners.push(listener);
    return () => undefined;
  },
}));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

import type { VoiceInputSettings } from '../../../../shared/voiceInputData';
import { registerWakeWordIpc } from '../index.js';

describe('registerWakeWordIpc', () => {
  it('refreshes wake word targets when the database client becomes ready', () => {
    registerWakeWordIpc({ getSettings: () => m.settings as VoiceInputSettings });

    expect(m.dbReadyListeners).toHaveLength(1);
    m.applySettings.mockClear();
    m.dbReadyListeners[0]();

    expect(m.applySettings).toHaveBeenCalledWith(m.settings);
  });

  it('keeps the account pause until committed settings trigger a refresh', () => {
    expect(m.invalidatedListeners).toHaveLength(1);
    expect(m.committedListeners).toHaveLength(1);
    expect(m.stableListeners).toHaveLength(1);
    m.applySettings.mockClear();
    m.setPaused.mockClear();

    m.invalidatedListeners[0]();
    expect(m.setPaused).toHaveBeenCalledWith('account', true);

    m.committedListeners[0]();
    expect(m.setPaused).not.toHaveBeenCalledWith('account', false);
    expect(m.applySettings).toHaveBeenCalledWith(m.settings, { resumeAccount: true });
  });

  it('requests a refresh after stable boundary completion for an aborted account transition', () => {
    expect(m.invalidatedListeners).toHaveLength(1);
    expect(m.stableListeners).toHaveLength(1);
    m.applySettings.mockClear();
    m.setPaused.mockClear();

    m.invalidatedListeners[0]();
    expect(m.setPaused).toHaveBeenCalledWith('account', true);
    m.setPaused.mockClear();

    m.stableListeners[0]();
    expect(m.setPaused).not.toHaveBeenCalled();
    expect(m.applySettings).toHaveBeenCalledWith(m.settings, { resumeAccount: true });
  });

  it('forwards capture errors with their capture epoch', () => {
    const listener = m.ipcListeners.get('wake-word:capture-error');
    expect(listener).toEqual(expect.any(Function));
    m.captureFailed.mockClear();

    listener?.({ sender: {} }, { message: 'interrupted', epoch: 4 });
    expect(m.captureFailed).toHaveBeenCalledWith('interrupted', 4);
    listener?.({ sender: {} }, { message: 'missing epoch' });
    expect(m.captureFailed).toHaveBeenCalledTimes(1);
  });
});
