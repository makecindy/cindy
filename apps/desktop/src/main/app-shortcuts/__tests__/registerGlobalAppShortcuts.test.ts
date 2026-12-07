import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppShortcutId, AppShortcutOverrides } from '../../../shared/appShortcuts';
import { getEffectiveAppShortcuts } from '../../../shared/appShortcuts';
import { registerGlobalAppShortcuts } from '../registerGlobalAppShortcuts';

const state = vi.hoisted(() => ({
  keys: new Map<string, () => void>(),
  overrides: {} as AppShortcutOverrides,
  recording: false,
  settingsChanged: undefined as (() => void) | undefined,
  recordingChanged: undefined as (() => void) | undefined,
  reportFailures: vi.fn(),
}));

vi.mock('electron', () => ({
  globalShortcut: {
    register(key: string, callback: () => void) {
      if (state.keys.has(key)) return false;
      state.keys.set(key, callback);
      return true;
    },
    unregister: (key: string) => state.keys.delete(key),
  },
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../index.js', () => {
  return {
    getAppShortcutStore: () => ({
      getEffectiveCombos: (id: AppShortcutId) =>
        getEffectiveAppShortcuts(state.overrides, 'win32').get(id) ?? [],
      subscribe: (fn: () => void) => {
        state.settingsChanged = fn;
        return () => { state.settingsChanged = undefined; };
      },
    }),
    isAppShortcutRecordingActive: () => state.recording,
    subscribeAppShortcutRecording: (fn: () => void) => {
      state.recordingChanged = fn;
      return () => { state.recordingChanged = undefined; };
    },
    setGlobalShortcutRegistrationFailures: state.reportFailures,
  };
});

function key(code: string) {
  return { code, ctrl: false, alt: false, meta: false, shift: false };
}

// Unit: the OS owns a single callback per accelerator. Rebinding two global
// actions in one snapshot or recording their existing key used to be untested.
describe('desktop global shortcuts', () => {
  const showMainWindow = vi.fn();
  const captureRegion = vi.fn();
  let stop: (() => void) | undefined;
  beforeEach(() => {
    vi.stubEnv('XDT_DISABLE_GLOBAL_SHORTCUTS', '');
    vi.clearAllMocks();
    state.keys.clear();
    state.overrides = { 'region-screenshot': key('F18') };
    state.recording = false;
  });
  afterEach(() => {
    stop?.();
    vi.unstubAllEnvs();
  });

  it('claims no show key by default, releases recordings, and routes both keys after a swap', () => {
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    expect([...state.keys.keys()]).toEqual(['F18']);
    state.overrides['show-main-window'] = key('F17');
    state.settingsChanged!();
    state.keys.get('F17')!();
    expect(showMainWindow).toHaveBeenCalledTimes(1);

    state.recording = true;
    state.recordingChanged!();
    expect(state.keys.size).toBe(0);
    state.recording = false;
    state.recordingChanged!();
    expect(state.keys.get('F17')).toBe(showMainWindow);
    state.overrides = { 'show-main-window': key('F18'), 'region-screenshot': key('F17') };
    state.settingsChanged!();
    state.keys.get('F18')!();
    state.keys.get('F17')!();
    expect(showMainWindow).toHaveBeenCalledTimes(2);
    expect(captureRegion).toHaveBeenCalledTimes(1);

    state.overrides['show-main-window'] = null;
    state.settingsChanged!();
    expect([...state.keys.keys()]).toEqual(['F17']);
    stop();
    expect(state.keys.size).toBe(0);
    expect(state.settingsChanged).toBeUndefined();
    expect(state.recordingChanged).toBeUndefined();
  });

  it('reports occupied keys independently and clears a failed binding without releasing its owner', () => {
    const otherApp = vi.fn();
    state.keys.set('F17', otherApp);
    state.keys.set('F18', otherApp);
    state.overrides['show-main-window'] = key('F17');
    stop = registerGlobalAppShortcuts({ showMainWindow, captureRegion });
    expect(state.reportFailures).toHaveBeenLastCalledWith(expect.arrayContaining(['show-main-window', 'region-screenshot']));

    state.overrides['region-screenshot'] = null;
    state.settingsChanged!();
    expect(state.reportFailures).toHaveBeenLastCalledWith(['show-main-window']);
    state.overrides['show-main-window'] = null;
    state.settingsChanged!();
    expect(state.reportFailures).toHaveBeenLastCalledWith([]);
    expect([...state.keys.values()]).toEqual([otherApp, otherApp]);
  });
});
