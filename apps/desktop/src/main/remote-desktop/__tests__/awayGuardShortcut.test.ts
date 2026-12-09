import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEffectiveAppShortcuts, type AppShortcutCombo, type AppShortcutOverrides } from '../../../shared/appShortcuts';
import type { VoiceInputShortcut } from '../../../shared/voiceInputData';
const state = vi.hoisted(() => ({
  combo: { code: 'KeyL', ctrl: true, shift: false, alt: false, meta: true },
  overrides: {} as AppShortcutOverrides,
  voice: null as VoiceInputShortcut | null,
  voiceChanged: () => {},
  ownerCommitted: () => {},
  recording: false,
  enabled: true,
  changed: () => {},
  recordingChanged: () => {},
  callback: () => {},
  register: vi.fn(),
  unregister: vi.fn(),
  report: vi.fn(),
}));
vi.mock('electron', () => ({ globalShortcut: {
  register: (key: string, cb: () => void) => { state.callback = cb; return state.register(key); },
  unregister: state.unregister,
} }));
vi.mock('../../app-shortcuts', () => ({
  getAppShortcutStore: () => ({
    getEffectiveMap: (yieldTo: AppShortcutCombo[] = []) => getEffectiveAppShortcuts(state.overrides, 'darwin', yieldTo),
    subscribe: (cb: () => void) => { state.changed = cb; return () => {}; },
  }),
  isAppShortcutRecordingActive: () => state.recording,
  subscribeAppShortcutRecording: (cb: () => void) => { state.recordingChanged = cb; return () => {}; },
  setGlobalShortcutRegistrationFailures: state.report,
}));
vi.mock('../../voice-input/VoiceInputDataStore', () => ({
  voiceInputDataStore: {
    getSettings: () => ({ shortcut: state.voice }),
    subscribeShortcut: (cb: () => void) => { state.voiceChanged = cb; return () => { state.voiceChanged = () => {}; }; },
  },
}));
vi.mock('../../appSessionState', () => ({
  onAppSessionCommitted: (cb: () => void) => { state.ownerCommitted = cb; return () => { state.ownerCommitted = () => {}; }; },
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
import { installAwayGuardShortcut } from '../awayGuardShortcut';
import { holdSystemLockShortcut, SYSTEM_LOCK_ACCELERATOR } from '../systemLockShortcut';
import { notifyVoiceShortcutRegistrationChanged, withPendingVoiceShortcutCandidate } from '../../voice-input/shortcutRegistrationEvents';
let dispose: (() => void) | undefined;
let handle: ReturnType<typeof installAwayGuardShortcut> | undefined;
function install(activate: () => Promise<void> = async () => {}) {
  handle = installAwayGuardShortcut(() => state.enabled, activate);
  return handle.stop;
}
afterEach(() => {
  dispose?.();
  state.enabled = true;
  vi.clearAllMocks();
  state.overrides = {};
  state.voice = null;
  state.voiceChanged = () => {};
  state.recording = false;
  state.combo = { code: 'KeyL', ctrl: true, shift: false, alt: false, meta: true };
});
describe('away shortcut', () => {
  it('does not install the away shortcut when global shortcuts are disabled', () => {
    vi.stubEnv('XDT_DISABLE_GLOBAL_SHORTCUTS', '1');
    try {
      dispose = install();
      expect(state.register).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it('activates through the registered shortcut and ignores repeats while starting', async () => {
    state.register.mockReturnValue(true);
    let finish = () => {};
    const activate = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    dispose = install(activate);
    state.callback();
    state.callback();
    expect(activate).toHaveBeenCalledTimes(1);
    finish();
    await vi.waitFor(() => { state.callback(); expect(activate).toHaveBeenCalledTimes(2); });
    finish();
  });
  it('rebinds after releasing keys, gives recording the key, and restores registration afterwards', async () => {
    state.register.mockReturnValue(true);
    dispose = install();
    const oldKey = state.register.mock.calls[0][0];
    state.combo = { ...state.combo, code: 'KeyK' };
    state.overrides = { 'away-guard': state.combo };
    state.changed();
    await Promise.resolve();
    expect(state.unregister).toHaveBeenCalledWith(oldKey);
    const newKey = state.register.mock.lastCall?.[0];
    expect(newKey).not.toBe(oldKey);
    state.recording = true;
    state.recordingChanged();
    expect(state.unregister).toHaveBeenCalledWith(newKey);
    state.recording = false;
    state.recordingChanged();
    await Promise.resolve();
    expect(state.register).toHaveBeenCalledTimes(3);
    dispose();
    expect(state.unregister).toHaveBeenLastCalledWith(newKey);
  });
  it('reports registration failure with its own source and clears it after success', async () => {
    state.register.mockReturnValue(false);
    dispose = install();
    expect(state.report).toHaveBeenLastCalledWith(['away-guard'], 'away-guard');
    state.register.mockReturnValue(true);
    state.changed();
    await Promise.resolve();
    expect(state.report).toHaveBeenLastCalledWith([], 'away-guard');
  });
  it('yields to the persisted voice combo before registering and updates when it changes', async () => {
    state.register.mockReturnValue(true);
    state.voice = { trigger: 'keyboard', code: 'KeyL', key: 'l', modifiers: { ...state.combo, fn: false } };
    dispose = install();
    await Promise.resolve();
    expect(state.register).not.toHaveBeenCalled();
    state.voice = null;
    state.voiceChanged();
    await Promise.resolve();
    expect(state.register).toHaveBeenCalledTimes(1);
    const key = state.register.mock.lastCall?.[0];
    state.voice = { trigger: 'keyboard', code: 'KeyL', key: 'l', modifiers: { ...state.combo, fn: false } };
    state.voiceChanged();
    await Promise.resolve();
    expect(state.unregister).toHaveBeenCalledWith(key);
    expect(state.register).toHaveBeenCalledTimes(1);
  });

  it('reclaims the default after a later screenshot listener releases it', async () => {
    state.overrides = { 'region-screenshot': state.combo };
    state.register.mockImplementation(() => !screenshotOwnsKey);
    let screenshotOwnsKey = true;
    dispose = install();
    await Promise.resolve();
    expect(state.register).not.toHaveBeenCalled();
    state.overrides = {};
    state.changed();
    screenshotOwnsKey = false;
    await Promise.resolve();
    expect(state.register).toHaveBeenCalledTimes(1);
    expect(state.report).toHaveBeenLastCalledWith([], 'away-guard');
    state.callback();
  });

  it.each(['recording', 'dispose'] as const)('cancels a queued rebind on %s', async (cancel) => {
    state.register.mockReturnValue(true);
    dispose = install();
    state.overrides = { 'away-guard': { ...state.combo, code: 'KeyK' } };
    state.changed();
    if (cancel === 'recording') {
      state.recording = true;
      state.recordingChanged();
    } else dispose();
    await Promise.resolve();
    expect(state.register).toHaveBeenCalledTimes(1);
  });

  it('re-arbitrates a newly committed owner without a settings write', async () => {
    state.register.mockReturnValue(true);
    dispose = install();
    const oldKey = state.register.mock.lastCall?.[0];
    state.voice = { code: 'KeyL', key: 'l', modifiers: { meta: true, ctrl: true, shift: false, alt: false, fn: false } };
    state.ownerCommitted();
    await Promise.resolve();
    expect(state.unregister).toHaveBeenCalledWith(oldKey);
    expect(state.register).toHaveBeenCalledTimes(1);
    state.voice = null;
    state.ownerCommitted();
    await Promise.resolve();
    expect(state.register).toHaveBeenCalledTimes(2);
  });

  it('reclaims the key when the previous owner voice registration releases it later', async () => {
    let voiceOwnsKey = true;
    state.voice = { code: 'KeyL', key: 'l', modifiers: { meta: true, ctrl: true, shift: false, alt: false, fn: false } };
    state.register.mockImplementation(() => !voiceOwnsKey);
    dispose = install();
    state.voice = null;
    state.ownerCommitted();
    await Promise.resolve();
    expect(state.report).toHaveBeenLastCalledWith(['away-guard'], 'away-guard');
    voiceOwnsKey = false;
    notifyVoiceShortcutRegistrationChanged();
    await Promise.resolve();
    expect(state.report).toHaveBeenLastCalledWith([], 'away-guard');
    dispose();
    const count = state.register.mock.calls.length;
    state.ownerCommitted();
    notifyVoiceShortcutRegistrationChanged();
    await Promise.resolve();
    expect(state.register).toHaveBeenCalledTimes(count);
  });

  it('does not surrender an explicitly customized away binding to a pending voice key', async () => {
    state.overrides = { 'away-guard': state.combo };
    state.register.mockReturnValue(true);
    dispose = install();
    await withPendingVoiceShortcutCandidate({ code: 'KeyL', key: 'l', modifiers: { meta: true, ctrl: true, alt: false, shift: false, fn: false } }, async () => {
      expect(state.unregister).not.toHaveBeenCalled();
    });
    expect(state.unregister).not.toHaveBeenCalled();
  });

  it('only holds the key while the privacy screen is on', async () => {
    state.register.mockReturnValue(true);
    state.enabled = false;
    dispose = install();
    expect(state.register).not.toHaveBeenCalled();
    expect(state.report).toHaveBeenLastCalledWith([], 'away-guard');
    state.changed();
    await Promise.resolve();
    expect(state.register).not.toHaveBeenCalled();
    state.enabled = true;
    handle!.sync();
    expect(state.register).toHaveBeenCalledTimes(1);
    const key = state.register.mock.lastCall?.[0];
    handle!.sync();
    expect(state.register).toHaveBeenCalledTimes(1);
    state.enabled = false;
    handle!.sync();
    expect(state.unregister).toHaveBeenCalledWith(key);
    expect(state.report).toHaveBeenLastCalledWith([], 'away-guard');
  });

  it('releases ⌃⌘Q during a system lock hold when customized to it, without disturbing other bindings', () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    state.register.mockReturnValue(true);
    try {
      dispose = install();
      const releaseOther = holdSystemLockShortcut();
      expect(state.unregister).not.toHaveBeenCalled();
      releaseOther();
      dispose();
      vi.clearAllMocks();

      state.overrides = { 'away-guard': { code: 'KeyQ', ctrl: true, meta: true, alt: false, shift: false } };
      state.register.mockReturnValue(true);
      dispose = install();
      expect(state.register).toHaveBeenLastCalledWith(SYSTEM_LOCK_ACCELERATOR);
      const release = holdSystemLockShortcut();
      expect(state.unregister).toHaveBeenLastCalledWith(SYSTEM_LOCK_ACCELERATOR);
      expect(state.report).toHaveBeenLastCalledWith([], 'away-guard');
      release();
      expect(state.register).toHaveBeenCalledTimes(2);
      expect(state.register).toHaveBeenLastCalledWith(SYSTEM_LOCK_ACCELERATOR);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });
});
