// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bootstrapGitSafetySettingsFromMain,
  getGitSafetyAutoSnapshotEnabled,
  getGitSafetyMode,
  setGitSafetyAutoSnapshotEnabled,
  subscribeGitSafetyAutoSnapshotEnabled,
} from '@/lib/gitSafetySettingsStore';
import {
  useGitSafetyAutoSnapshotEnabled,
  useGitSafetyAutoSnapshotEnabledForDevice,
  useGitSafetySettings,
} from '@/hooks/useGitSafetySettings';
import type { AppPreferenceControlBridge } from '../../shared/appPreferenceControl';

type GitSafetyWire = {
  mode?: 'off' | 'existing-git' | 'all-projects';
  autoSnapshotEnabled: boolean;
  isCustomized: boolean;
  defaultAutoSnapshotEnabled: boolean;
};

function installGitSafetyApi(overrides: {
  gitSafetyGet?: () => Promise<GitSafetyWire>;
  gitSafetySet?: (mode: boolean | 'off' | 'existing-git' | 'all-projects') => Promise<GitSafetyWire>;
  gitSafetyReset?: () => Promise<GitSafetyWire>;
  onSettingsChanged?: AppPreferenceControlBridge['onSettingsChanged'];
  deviceLinkInvoke?: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
}) {
  const api = {
    gitSafetyGet: vi.fn(overrides.gitSafetyGet),
    gitSafetySet: vi.fn(overrides.gitSafetySet),
    gitSafetyReset: vi.fn(overrides.gitSafetyReset),
  };
  const deviceLinkInvoke = vi.fn(overrides.deviceLinkInvoke);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: api,
      appPreferenceControl: { onSettingsChanged: overrides.onSettingsChanged ?? (() => () => {}) },
      deviceLink: { invoke: deviceLinkInvoke },
    } as unknown as Window['electronAPI'],
  });
  return { ...api, deviceLinkInvoke };
}

describe('Git safety settings wiring', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    delete (window as Partial<Window>).electronAPI;
  });

  it('mirrors the main-process Git safety setting into the renderer store on boot', async () => {
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        autoSnapshotEnabled: true,
        isCustomized: true,
        defaultAutoSnapshotEnabled: false,
      }),
    });
    const observed: boolean[] = [];
    const unsubscribe = subscribeGitSafetyAutoSnapshotEnabled((next) => observed.push(next));

    await bootstrapGitSafetySettingsFromMain();

    expect(api.gitSafetyGet).toHaveBeenCalledTimes(1);
    expect(getGitSafetyAutoSnapshotEnabled()).toBe(true);
    expect(observed).toEqual([true]);
    unsubscribe();
  });

  it('updates main state and the synchronous renderer mirror from the settings hook', async () => {
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        autoSnapshotEnabled: false,
        isCustomized: false,
        defaultAutoSnapshotEnabled: false,
      }),
      gitSafetySet: async (mode) => ({
        mode: mode === true ? 'all-projects' : mode === false ? 'off' : mode,
        autoSnapshotEnabled: mode !== false && mode !== 'off',
        isCustomized: true,
        defaultAutoSnapshotEnabled: false,
      }),
    });

    const { result } = renderHook(() => useGitSafetySettings());
    await waitFor(() => expect(api.gitSafetyGet).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.setAutoSnapshotEnabled(true);
    });

    expect(api.gitSafetySet).toHaveBeenCalledWith('all-projects');
    expect(result.current.autoSnapshotEnabled).toBe(true);
    expect(result.current.isCustomized).toBe(true);
    expect(getGitSafetyAutoSnapshotEnabled()).toBe(true);
  });

  it('lets render-time consumers follow the synchronous Git safety mirror', () => {
    setGitSafetyAutoSnapshotEnabled(false);
    const { result } = renderHook(() => useGitSafetyAutoSnapshotEnabled());

    expect(result.current).toBe(false);

    act(() => {
      setGitSafetyAutoSnapshotEnabled(true);
    });

    expect(result.current).toBe(true);
  });

  it('uses the local renderer mirror when no remote device is provided', () => {
    const api = installGitSafetyApi({});
    setGitSafetyAutoSnapshotEnabled(false);
    const { result } = renderHook(() => useGitSafetyAutoSnapshotEnabledForDevice());

    expect(result.current).toBe(false);

    act(() => {
      setGitSafetyAutoSnapshotEnabled(true);
    });

    expect(result.current).toBe(true);
    expect(api.deviceLinkInvoke).not.toHaveBeenCalled();
  });

  it('reads remote Git safety from the controlled device', async () => {
    const api = installGitSafetyApi({
      deviceLinkInvoke: async () => ({
        autoSnapshotEnabled: true,
        isCustomized: true,
        defaultAutoSnapshotEnabled: false,
      }),
    });

    const { result } = renderHook(() => useGitSafetyAutoSnapshotEnabledForDevice('remote-git-safety-on'));

    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(api.deviceLinkInvoke).toHaveBeenCalledWith('remote-git-safety-on', 'maker:git-safety:get', []);
    expect(api.gitSafetyGet).not.toHaveBeenCalled();
  });

  it('revalidates cached remote Git safety when the controller window is focused', async () => {
    let remoteEnabled = true;
    const api = installGitSafetyApi({
      deviceLinkInvoke: async () => ({
        autoSnapshotEnabled: remoteEnabled,
        isCustomized: true,
        defaultAutoSnapshotEnabled: false,
      }),
    });

    const { result } = renderHook(() => useGitSafetyAutoSnapshotEnabledForDevice('remote-git-safety-focus'));

    await waitFor(() => expect(result.current).toBe(true));
    expect(api.deviceLinkInvoke).toHaveBeenCalledTimes(1);

    remoteEnabled = false;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(api.deviceLinkInvoke).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('does not let the controller local setting enable remote Codex rewind', async () => {
    setGitSafetyAutoSnapshotEnabled(true);
    const api = installGitSafetyApi({
      deviceLinkInvoke: async () => ({
        autoSnapshotEnabled: false,
        isCustomized: true,
        defaultAutoSnapshotEnabled: true,
      }),
    });

    const { result } = renderHook(() => useGitSafetyAutoSnapshotEnabledForDevice('remote-git-safety-off'));

    await waitFor(() => expect(api.deviceLinkInvoke).toHaveBeenCalledTimes(1));
    expect(api.deviceLinkInvoke).toHaveBeenCalledWith('remote-git-safety-off', 'maker:git-safety:get', []);
    expect(result.current).toBe(false);
  });

  it('migrates a renderer-only legacy opt-out before applying the new default', async () => {
    localStorage.setItem('gitSafety.autoSnapshotEnabled', 'false');
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        mode: 'existing-git',
        autoSnapshotEnabled: true,
        isCustomized: false,
        defaultAutoSnapshotEnabled: true,
      }),
      gitSafetySet: async () => ({
        mode: 'off',
        autoSnapshotEnabled: false,
        isCustomized: true,
        defaultAutoSnapshotEnabled: true,
      }),
    });

    await bootstrapGitSafetySettingsFromMain();

    expect(api.gitSafetySet).toHaveBeenCalledWith('off');
    expect(api.gitSafetyGet).not.toHaveBeenCalled();
    expect(getGitSafetyMode()).toBe('off');
    expect(getGitSafetyAutoSnapshotEnabled()).toBe(false);
  });

  it('does not overwrite a legacy opt-out when migration write fails', async () => {
    localStorage.setItem('gitSafety.autoSnapshotEnabled', 'false');
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        mode: 'existing-git',
        autoSnapshotEnabled: true,
        isCustomized: false,
        defaultAutoSnapshotEnabled: true,
      }),
      gitSafetySet: async () => {
        throw new Error('disk full');
      },
    });

    await bootstrapGitSafetySettingsFromMain();

    expect(api.gitSafetySet).toHaveBeenCalledWith('off');
    expect(api.gitSafetyGet).not.toHaveBeenCalled();
    expect(localStorage.getItem('gitSafety.mode')).toBeNull();
    expect(localStorage.getItem('gitSafety.autoSnapshotEnabled')).toBe('false');
    expect(getGitSafetyMode()).toBe('off');
  });

  it('does not treat never-configured users as an opt-out', async () => {
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        mode: 'existing-git',
        autoSnapshotEnabled: true,
        isCustomized: false,
        defaultAutoSnapshotEnabled: true,
      }),
    });

    await bootstrapGitSafetySettingsFromMain();

    expect(api.gitSafetySet).not.toHaveBeenCalled();
    expect(getGitSafetyMode()).toBe('existing-git');
    expect(getGitSafetyAutoSnapshotEnabled()).toBe(true);
  });

  it('settings refresh does not overwrite a renderer legacy opt-out with the new default', async () => {
    localStorage.setItem('gitSafety.autoSnapshotEnabled', 'false');
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        mode: 'existing-git',
        autoSnapshotEnabled: true,
        isCustomized: false,
        defaultAutoSnapshotEnabled: true,
      }),
      gitSafetySet: async () => ({
        mode: 'off',
        autoSnapshotEnabled: false,
        isCustomized: true,
        defaultAutoSnapshotEnabled: true,
      }),
    });

    const { result } = renderHook(() => useGitSafetySettings());
    await waitFor(() => expect(api.gitSafetySet).toHaveBeenCalledWith('off'));

    expect(result.current.mode).toBe('off');
    expect(result.current.autoSnapshotEnabled).toBe(false);
    expect(getGitSafetyAutoSnapshotEnabled()).toBe(false);
  });

  it('publishes same-mode customization changes after a current-owner main notice', async () => {
    let isCustomized = false;
    let notify!: Parameters<AppPreferenceControlBridge['onSettingsChanged']>[0];
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        mode: 'existing-git',
        autoSnapshotEnabled: true,
        isCustomized,
        defaultAutoSnapshotEnabled: true,
      }),
      onSettingsChanged: (listener) => {
        notify = listener;
        return () => {};
      },
    });
    const { result } = renderHook(() => useGitSafetySettings());
    await waitFor(() => expect(localStorage.getItem('gitSafety.mode')).toBe('existing-git'));

    const notice = { section: 'git-safety', ownerStamp: { dataOwnerId: null, ownerGeneration: 0 } };
    const readAfterNotice = () => act(async () => { notify(notice); });

    act(() => notify({ ...notice, ownerStamp: { ...notice.ownerStamp, ownerGeneration: 1 } }));
    expect(api.gitSafetyGet).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('gitSafety.sync')).toBeNull();

    isCustomized = true;
    await readAfterNotice();
    expect(result.current.isCustomized).toBe(true);
    const overrideSignal = localStorage.getItem('gitSafety.sync');
    expect(overrideSignal).not.toBeNull();

    await readAfterNotice();
    expect(localStorage.getItem('gitSafety.sync')).toBe(overrideSignal);

    isCustomized = false;
    await readAfterNotice();
    expect(result.current.isCustomized).toBe(false);
    expect(localStorage.getItem('gitSafety.sync')).not.toBe(overrideSignal);
    expect(api.gitSafetyGet).toHaveBeenCalledTimes(4);
    expect(api.gitSafetySet).not.toHaveBeenCalled();
    expect(api.gitSafetyReset).not.toHaveBeenCalled();
  });

  it('signals a second window once per customization change without echoing storage events', async () => {
    let isCustomized = false;
    let notifyMain!: Parameters<AppPreferenceControlBridge['onSettingsChanged']>[0];
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        mode: 'existing-git',
        autoSnapshotEnabled: true,
        isCustomized,
        defaultAutoSnapshotEnabled: true,
      }),
      onSettingsChanged: listener => {
        notifyMain ??= listener;
        return () => {};
      },
    });
    const main = renderHook(() => useGitSafetySettings());
    await waitFor(() => expect(localStorage.getItem('gitSafety.mode')).toBe('existing-git'));
    const listeners = vi.spyOn(window, 'addEventListener');
    const secondary = renderHook(() => useGitSafetySettings());
    await waitFor(() => expect(api.gitSafetyGet).toHaveBeenCalledTimes(2));
    const receivers = listeners.mock.calls.filter(([type]) => type === 'storage');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const publish = () => act(async () => {
      notifyMain({ section: 'git-safety', ownerStamp: { dataOwnerId: null, ownerGeneration: 0 } });
    });

    for (const next of [true, false]) {
      isCustomized = next;
      writes.mockClear();
      await publish();
      expect(main.result.current.isCustomized).toBe(next);
      expect(secondary.result.current.isCustomized).toBe(!next);
      expect(writes.mock.calls).toEqual([['gitSafety.sync', expect.any(String)]]);
      writes.mockClear();
      const event = new StorageEvent('storage', { key: 'gitSafety.sync', newValue: localStorage.getItem('gitSafety.sync') });
      await act(async () => {
        for (const [, receive] of receivers) {
          if (typeof receive === 'function') receive.call(window, event);
        }
      });
      expect(secondary.result.current.isCustomized).toBe(next);
      expect(writes).not.toHaveBeenCalled();
      await publish();
      expect(writes).not.toHaveBeenCalled();
    }
    expect(api.gitSafetySet).not.toHaveBeenCalled();
    expect(api.gitSafetyReset).not.toHaveBeenCalled();
  });

  it('reconciles same-mode storage notifications without publishing a reply', async () => {
    let isCustomized = false;
    const api = installGitSafetyApi({
      gitSafetyGet: async () => ({
        mode: 'existing-git',
        autoSnapshotEnabled: true,
        isCustomized,
        defaultAutoSnapshotEnabled: true,
      }),
    });

    const { result } = renderHook(() => useGitSafetySettings());
    await waitFor(() => expect(localStorage.getItem('gitSafety.mode')).toBe('existing-git'));
    expect(result.current.isCustomized).toBe(false);

    for (const next of [true, false]) {
      isCustomized = next;
      const signal = String(next);
      localStorage.setItem('gitSafety.sync', signal);
      act(() => {
        window.dispatchEvent(new StorageEvent('storage', { key: 'gitSafety.sync', newValue: signal }));
      });

      await waitFor(() => expect(result.current.isCustomized).toBe(next));
      expect(localStorage.getItem('gitSafety.sync')).toBe(signal);
    }
    expect(api.gitSafetyGet).toHaveBeenCalledTimes(3);
    expect(api.gitSafetySet).not.toHaveBeenCalled();
    expect(api.gitSafetyReset).not.toHaveBeenCalled();
  });
});
