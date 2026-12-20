import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  settings: { wakeWordEnabled: true },
  dbReadyListeners: [] as Array<() => void>,
  applySettings: vi.fn(),
}));

vi.mock('../service.js', () => ({
  getWakeWordService: () => ({
    applySettings: m.applySettings,
    setPaused: vi.fn(),
    getStatus: vi.fn(),
    feed: vi.fn(),
    recordTiming: vi.fn(),
    captureFailed: vi.fn(),
    shutdown: vi.fn(),
  }),
  isWakeWordMainWindowSender: () => false,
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
  onAppSessionInvalidated: () => () => undefined,
  onAppSessionCommitted: () => () => undefined,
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
});
