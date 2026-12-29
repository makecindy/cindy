// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { __testing, useWechatBot } from '../useWechatBot';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) =>
      vars?.message ? `${key}:${vars.message}` : key,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}));

function installWechatApi(initial: WechatBotState = disconnectedState()) {
  const listeners = new Set<(state: WechatBotState) => void>();
  const channelState: WechatChannelSettingsState = {
    version: 1,
    workingDir: null,
    workingDirAvailable: true,
    syncDesktopReplies: false,
    longTaskProcessingNotice: true,
  };
  const settingsListeners = new Set<(state: WechatChannelSettingsState) => void>();
  const api = {
    getState: vi.fn(async () => initial),
    authorize: vi.fn(async () => ({ started: true as const })),
    cancelAuthorization: vi.fn(async () => ({ ok: true as const })),
    unbind: vi.fn(async () => ({ ok: true as const })),
    getChannelSettings: vi.fn(async () => channelState),
    chooseWorkingDirectory: vi.fn(async (): Promise<
      | { canceled: true; state?: WechatChannelSettingsState }
      | { canceled: false; state: WechatChannelSettingsState }
    > => ({
      canceled: false,
      state: { ...channelState, workingDir: 'D:/project' },
    })),
    resetWorkingDirectory: vi.fn(async () => channelState),
    setCompanion: vi.fn(async (botId: string | null) => ({ ...channelState, companionBotId: botId })),
    setSyncDesktopReplies: vi.fn(async (enabled: boolean): Promise<WechatChannelSettingsState> => ({ ...channelState, syncDesktopReplies: enabled })),
    setLongTaskProcessingNotice: vi.fn(async (enabled: boolean): Promise<WechatChannelSettingsState> => ({ ...channelState, longTaskProcessingNotice: enabled })),
    onStateChange: vi.fn((callback: (state: WechatBotState) => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    }),
    onChannelSettingsChange: vi.fn((callback: (state: WechatChannelSettingsState) => void) => {
      settingsListeners.add(callback);
      return () => settingsListeners.delete(callback);
    }),
  };
  (
    window as unknown as {
      electronAPI: { wechatBot: typeof api };
    }
  ).electronAPI = { wechatBot: api };
  return {
    api,
    push(state: WechatBotState) {
      for (const listener of listeners) listener(state);
    },
    pushSettings(state: WechatChannelSettingsState) {
      for (const listener of settingsListeners) listener(state);
    },
  };
}

describe('useWechatBot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('owner-a');
    __testing.resetCache();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('subscribes before loading and does not overwrite a newer pushed state', async () => {
    let resolveInitial!: (state: WechatBotState) => void;
    const harness = installWechatApi();
    harness.api.getState.mockReturnValueOnce(
      new Promise<WechatBotState>((resolve) => {
        resolveInitial = resolve;
      }),
    );
    const { result } = renderHook(() => useWechatBot());

    const connected: WechatBotState = {
      phase: 'connected',
      bound: true,
      queuedTasks: 2,
    };
    act(() => harness.push(connected));
    resolveInitial(disconnectedState());

    await waitFor(() => expect(result.current.state).toEqual(connected));
  });

  it.each([
    'unmounted', 'same-owner-repair', 'different-owner',
  ])('handles the initial load after %s', async (boundary) => {
    let resolveState!: (state: WechatBotState) => void;
    let resolveChannelSettings!: (state: WechatChannelSettingsState) => void;
    const harness = installWechatApi();
    harness.api.getState.mockReturnValueOnce(
      new Promise<WechatBotState>((resolve) => {
        resolveState = resolve;
      }),
    );
    harness.api.getChannelSettings.mockReturnValueOnce(
      new Promise<WechatChannelSettingsState>((resolve) => {
        resolveChannelSettings = resolve;
      }),
    );
    const { result, unmount } = renderHook(() => useWechatBot());

    if (boundary === 'unmounted') unmount();
    else setDataOwnerGeneration(boundary === 'same-owner-repair' ? 'owner-a' : 'owner-b');
    await act(async () => {
      resolveState({
        phase: 'connected',
        bound: true,
        queuedTasks: 1,
      });
      resolveChannelSettings({
        version: 1,
        workingDir: 'D:/late-result',
        workingDirAvailable: true,
      });
      await Promise.resolve();
    });

    if (boundary === 'same-owner-repair') {
      expect(result.current.state.phase).toBe('connected');
      expect(result.current.channelSettings?.workingDir).toBe('D:/late-result');
      expect(harness.api.getChannelSettings).toHaveBeenCalledTimes(1);
    } else {
      expect(__testing.getCache()).toEqual({ state: null, channelSettings: null });
    }
    unmount();
  });

  it('starts and cancels authorization through the credential-free bridge', async () => {
    const { api } = installWechatApi();
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(api.getState).toHaveBeenCalled());

    await act(async () => {
      expect(await result.current.authorize()).toBe(true);
      await result.current.cancelAuthorization();
    });

    expect(api.authorize).toHaveBeenCalledTimes(1);
    expect(api.cancelAuthorization).toHaveBeenCalledTimes(1);
  });

  it('updates and resets the user-picked working directory', async () => {
    const { api } = installWechatApi();
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).not.toBeNull());

    await act(async () => {
      await result.current.chooseWorkingDirectory();
    });
    expect(result.current.channelSettings?.workingDir).toBe('D:/project');

    await act(async () => {
      await result.current.resetWorkingDirectory();
    });
    expect(result.current.channelSettings?.workingDir).toBeNull();
    expect(api.resetWorkingDirectory).toHaveBeenCalledTimes(1);
  });

  it('keeps existing settings without showing an error when remote directory picking is canceled without state', async () => {
    const { api } = installWechatApi();
    const initial: WechatChannelSettingsState = {
      version: 1,
      workingDir: 'D:/kept',
      workingDirAvailable: true,
      companionBotId: 'bot-1',
      syncDesktopReplies: true,
    };
    api.getChannelSettings.mockResolvedValueOnce(initial);
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).toEqual(initial));

    api.chooseWorkingDirectory.mockResolvedValueOnce({ canceled: true } as Awaited<ReturnType<typeof api.chooseWorkingDirectory>>);
    await act(async () => {
      await result.current.chooseWorkingDirectory();
    });

    expect(result.current.channelSettings).toEqual(initial);
    expect(__testing.getCache().channelSettings).toEqual(initial);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('toggles desktop reply sync and keeps it across legacy write responses', async () => {
    const { api, pushSettings } = installWechatApi();
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings?.syncDesktopReplies).toBe(false));

    await act(async () => {
      expect(await result.current.setSyncDesktopReplies(true)).toBe(true);
    });
    expect(api.setSyncDesktopReplies).toHaveBeenCalledWith(true);
    expect(result.current.channelSettings?.syncDesktopReplies).toBe(true);

    api.setCompanion.mockResolvedValueOnce({ version: 1, workingDir: null, workingDirAvailable: true, companionBotId: 'bot-1' });
    await act(async () => {
      expect(await result.current.setCompanion('bot-1')).toBe(true);
    });
    expect(result.current.channelSettings).toMatchObject({ companionBotId: 'bot-1', syncDesktopReplies: true });

    api.resetWorkingDirectory.mockResolvedValueOnce({ version: 1, workingDir: null, workingDirAvailable: true });
    await act(async () => {
      await result.current.resetWorkingDirectory();
    });
    expect(result.current.channelSettings?.syncDesktopReplies).toBe(true);

    act(() => pushSettings({ version: 1, workingDir: 'D:/pushed', workingDirAvailable: true }));
    expect(result.current.channelSettings).toMatchObject({ workingDir: 'D:/pushed', syncDesktopReplies: true });
  });

  it.each(['missing setter', 'unsupported channel', 'missing handler', 'legacy reply'])(
    'keeps older WeChat settings intact and explains an unsupported notice save (%s)', async (failure) => {
      const { api } = installWechatApi();
      const older = { version: 1 as const, workingDir: 'D:/old', workingDirAvailable: true, syncDesktopReplies: true };
      api.getChannelSettings.mockResolvedValueOnce(older);
      if (failure === 'missing setter') {
        Reflect.deleteProperty(api, 'setLongTaskProcessingNotice');
      } else if (failure === 'legacy reply') {
        api.setLongTaskProcessingNotice.mockResolvedValueOnce({ ...older, workingDir: null });
      } else {
        api.setLongTaskProcessingNotice.mockRejectedValueOnce(new Error(failure === 'missing handler'
          ? "No handler registered for 'wechatBot:set-long-task-processing-notice'"
          : '[UNSUPPORTED_CAPABILITY] Capability is not supported by this Host'));
      }
      const { result } = renderHook(() => useWechatBot());
      await waitFor(() => expect(result.current.channelSettings).toEqual(older));
      await act(async () => {
        expect(await result.current.setLongTaskProcessingNotice(false)).toBe(false);
      });
      expect(toast.error).toHaveBeenCalledWith('chat.remoteError.REMOTE_AGENT_PEER_TOO_OLD');
      expect(toast.success).not.toHaveBeenCalled();
      expect(result.current.channelSettings).toEqual(older);
      expect(__testing.getCache().channelSettings).toEqual(older);
      expect(result.current.isUpdatingLongTaskProcessingNotice).toBe(false);

      api.setSyncDesktopReplies.mockResolvedValueOnce({ ...older, syncDesktopReplies: false });
      await act(async () => { expect(await result.current.setSyncDesktopReplies(false)).toBe(true); });
      api.chooseWorkingDirectory.mockResolvedValueOnce({
        canceled: false, state: { version: 1, workingDir: 'D:/new', workingDirAvailable: true },
      });
      await act(async () => { await result.current.chooseWorkingDirectory(); });
      expect(result.current.channelSettings).toMatchObject({ workingDir: 'D:/new', syncDesktopReplies: false });
    },
  );

  it('toggles the long-task processing notice and keeps it across legacy write responses', async () => {
    const { api, pushSettings } = installWechatApi();
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(true));

    await act(async () => {
      expect(await result.current.setLongTaskProcessingNotice(false)).toBe(true);
    });
    expect(api.setLongTaskProcessingNotice).toHaveBeenCalledWith(false);
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(false);

    api.setCompanion.mockResolvedValueOnce({ version: 1, workingDir: null, workingDirAvailable: true, companionBotId: 'bot-1' });
    await act(async () => {
      expect(await result.current.setCompanion('bot-1')).toBe(true);
    });
    expect(result.current.channelSettings).toMatchObject({ companionBotId: 'bot-1', longTaskProcessingNotice: false });

    api.resetWorkingDirectory.mockResolvedValueOnce({ version: 1, workingDir: null, workingDirAvailable: true });
    await act(async () => {
      await result.current.resetWorkingDirectory();
    });
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(false);

    api.chooseWorkingDirectory.mockResolvedValueOnce({
      canceled: false,
      state: { version: 1, workingDir: 'D:/new', workingDirAvailable: true },
    });
    await act(async () => {
      await result.current.chooseWorkingDirectory();
    });
    expect(result.current.channelSettings).toMatchObject({ workingDir: 'D:/new', longTaskProcessingNotice: false });

    act(() => pushSettings({ version: 1, workingDir: 'D:/pushed', workingDirAvailable: true }));
    expect(result.current.channelSettings).toMatchObject({ workingDir: 'D:/pushed', longTaskProcessingNotice: false });

    api.setLongTaskProcessingNotice.mockResolvedValueOnce({ version: 1, workingDir: null, workingDirAvailable: true });
    await act(async () => {
      expect(await result.current.setLongTaskProcessingNotice(true)).toBe(true);
    });
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(true);

    api.setLongTaskProcessingNotice.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      expect(await result.current.setLongTaskProcessingNotice(false)).toBe(false);
    });
    expect(toast.error).toHaveBeenCalledWith('settings.wechatBot.toasts.longTaskProcessingNoticeFailed');
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(true);
  });

  it('keeps the enabled processing notice when canceling a directory pick after a save and push', async () => {
    const { api, pushSettings } = installWechatApi();
    const off: WechatChannelSettingsState = {
      version: 1,
      workingDir: null,
      workingDirAvailable: true,
      syncDesktopReplies: false,
      longTaskProcessingNotice: false,
    };
    const on: WechatChannelSettingsState = { ...off, longTaskProcessingNotice: true };
    api.getChannelSettings.mockResolvedValueOnce(off);
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).toEqual(off));

    let finishToggle!: (state: WechatChannelSettingsState) => void;
    api.setLongTaskProcessingNotice.mockReturnValueOnce(new Promise((resolve) => { finishToggle = resolve; }));
    let finishChoose!: (value: Awaited<ReturnType<typeof api.chooseWorkingDirectory>>) => void;
    api.chooseWorkingDirectory.mockReturnValueOnce(new Promise((resolve) => { finishChoose = resolve; }));

    let toggle!: Promise<boolean>;
    let choose!: Promise<void>;
    act(() => {
      toggle = result.current.setLongTaskProcessingNotice(true);
      choose = result.current.chooseWorkingDirectory();
    });

    act(() => pushSettings(on));
    await act(async () => {
      finishToggle(on);
      expect(await toggle).toBe(true);
    });
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(true);

    await act(async () => {
      finishChoose({
        canceled: true,
        state: { version: 1, workingDir: null, workingDirAvailable: true },
      });
      await choose;
    });
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(true);
    expect(__testing.getCache().channelSettings?.longTaskProcessingNotice).toBe(true);
  });

  it('keeps a pushed-off processing notice when canceling an earlier directory pick', async () => {
    const { api, pushSettings } = installWechatApi();
    const on: WechatChannelSettingsState = {
      version: 1,
      workingDir: null,
      workingDirAvailable: true,
      syncDesktopReplies: false,
      longTaskProcessingNotice: true,
    };
    const off: WechatChannelSettingsState = { ...on, longTaskProcessingNotice: false };
    api.getChannelSettings.mockResolvedValueOnce(on);
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).toEqual(on));

    let finishChoose!: (value: Awaited<ReturnType<typeof api.chooseWorkingDirectory>>) => void;
    api.chooseWorkingDirectory.mockReturnValueOnce(new Promise((resolve) => { finishChoose = resolve; }));
    let choose!: Promise<void>;
    act(() => {
      choose = result.current.chooseWorkingDirectory();
    });

    act(() => pushSettings(off));
    await act(async () => {
      finishChoose({
        canceled: true,
        state: { version: 1, workingDir: null, workingDirAvailable: true },
      });
      await choose;
    });
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(false);
    expect(__testing.getCache().channelSettings?.longTaskProcessingNotice).toBe(false);
  });

  it('keeps a newer pushed processing notice when a directory pick succeeds', async () => {
    const { api, pushSettings } = installWechatApi();
    const off: WechatChannelSettingsState = {
      version: 1,
      workingDir: null,
      workingDirAvailable: true,
      syncDesktopReplies: false,
      longTaskProcessingNotice: false,
    };
    const on: WechatChannelSettingsState = { ...off, longTaskProcessingNotice: true };
    api.getChannelSettings.mockResolvedValueOnce(off);
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).toEqual(off));

    let finishChoose!: (value: Awaited<ReturnType<typeof api.chooseWorkingDirectory>>) => void;
    api.chooseWorkingDirectory.mockReturnValueOnce(new Promise((resolve) => { finishChoose = resolve; }));
    let choose!: Promise<void>;
    act(() => { choose = result.current.chooseWorkingDirectory(); });

    act(() => pushSettings(on));
    await act(async () => {
      finishChoose({
        canceled: false,
        state: { version: 1, workingDir: 'D:/picked', workingDirAvailable: true },
      });
      await choose;
    });
    expect(result.current.channelSettings).toMatchObject({
      workingDir: 'D:/picked',
      longTaskProcessingNotice: true,
    });
    expect(__testing.getCache().channelSettings).toMatchObject({
      workingDir: 'D:/picked',
      longTaskProcessingNotice: true,
    });
  });

  it('keeps newer switch pushes when older reset or companion responses arrive', async () => {
    const { api, pushSettings } = installWechatApi();
    const off: WechatChannelSettingsState = {
      version: 1,
      workingDir: null,
      workingDirAvailable: true,
      syncDesktopReplies: false,
      longTaskProcessingNotice: false,
    };
    api.getChannelSettings.mockResolvedValueOnce(off);
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).toEqual(off));

    let finishReset!: (state: WechatChannelSettingsState) => void;
    api.resetWorkingDirectory.mockReturnValueOnce(new Promise((resolve) => { finishReset = resolve; }));
    let reset!: Promise<void>;
    act(() => { reset = result.current.resetWorkingDirectory(); });
    act(() => pushSettings({ ...off, longTaskProcessingNotice: true }));
    await act(async () => {
      finishReset({ version: 1, workingDir: null, workingDirAvailable: true });
      await reset;
    });
    expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(true);

    let finishCompanion!: (state: Awaited<ReturnType<typeof api.setCompanion>>) => void;
    api.setCompanion.mockReturnValueOnce(new Promise((resolve) => { finishCompanion = resolve; }));
    let companion!: Promise<boolean>;
    act(() => { companion = result.current.setCompanion('bot-1'); });
    act(() => pushSettings({ ...off, longTaskProcessingNotice: false }));
    await act(async () => {
      finishCompanion({
        version: 1, workingDir: null, workingDirAvailable: true, companionBotId: 'bot-1',
      } as unknown as Awaited<ReturnType<typeof api.setCompanion>>);
      expect(await companion).toBe(true);
    });
    expect(result.current.channelSettings).toMatchObject({ companionBotId: 'bot-1', longTaskProcessingNotice: false });
    expect(__testing.getCache().channelSettings).toMatchObject({ companionBotId: 'bot-1', longTaskProcessingNotice: false });
  });

  it.each(['setLongTaskProcessingNotice', 'setSyncDesktopReplies'] as const)(
    'keeps both saved switches when %s returns its full snapshot last', async (delayed) => {
      const { api } = installWechatApi();
      const { result } = renderHook(() => useWechatBot());
      await waitFor(() => expect(result.current.channelSettings).not.toBeNull());
      const initial = result.current.channelSettings!;
      const noticeFirst = delayed === 'setLongTaskProcessingNotice';
      const reply = Promise.withResolvers<WechatChannelSettingsState>();
      api[delayed].mockReturnValueOnce(reply.promise);

      let pending!: Promise<boolean>;
      act(() => {
        pending = noticeFirst
          ? result.current.setLongTaskProcessingNotice(false)
          : result.current.setSyncDesktopReplies(true);
      });
      await act(async () => {
        const saved = noticeFirst
          ? await result.current.setSyncDesktopReplies(true)
          : await result.current.setLongTaskProcessingNotice(false);
        expect(saved).toBe(true);
      });
      await act(async () => {
        reply.resolve(noticeFirst
          ? { ...initial, longTaskProcessingNotice: false }
          : { ...initial, syncDesktopReplies: true });
        expect(await pending).toBe(true);
      });

      const expected = { ...initial, syncDesktopReplies: true, longTaskProcessingNotice: false };
      expect(result.current.channelSettings).toEqual(expected);
      expect(__testing.getCache().channelSettings).toEqual(expected);
    },
  );

  it('keeps a newer settings push after the notice was saved and changed again before its reply', async () => {
    const { api, pushSettings } = installWechatApi();
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings?.longTaskProcessingNotice).toBe(true));
    const saved = { ...result.current.channelSettings!, longTaskProcessingNotice: false };
    const latest = { ...saved, workingDir: 'D:/new', syncDesktopReplies: true, longTaskProcessingNotice: true };
    const reply = Promise.withResolvers<WechatChannelSettingsState>();
    api.setLongTaskProcessingNotice.mockReturnValueOnce(reply.promise);

    await act(async () => {
      const pending = result.current.setLongTaskProcessingNotice(false);
      pushSettings(saved);
      pushSettings(latest);
      reply.resolve(saved);
      expect(await pending).toBe(true);
    });

    expect(result.current.channelSettings).toEqual(latest);
    expect(__testing.getCache().channelSettings).toEqual(latest);
  });

  it('keeps newer switch pushes when a toggle response returns a legacy snapshot', async () => {
    const { api, pushSettings } = installWechatApi();
    const initial: WechatChannelSettingsState = {
      version: 1,
      workingDir: null,
      workingDirAvailable: true,
      syncDesktopReplies: false,
      longTaskProcessingNotice: false,
    };
    api.getChannelSettings.mockResolvedValueOnce(initial);
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).toEqual(initial));

    let finishSync!: (state: WechatChannelSettingsState) => void;
    api.setSyncDesktopReplies.mockReturnValueOnce(new Promise((resolve) => { finishSync = resolve; }));
    let sync!: Promise<boolean>;
    act(() => { sync = result.current.setSyncDesktopReplies(true); });
    act(() => pushSettings({ ...initial, longTaskProcessingNotice: true }));
    await act(async () => {
      finishSync({ version: 1, workingDir: null, workingDirAvailable: true });
      expect(await sync).toBe(true);
    });
    expect(result.current.channelSettings).toMatchObject({ syncDesktopReplies: true, longTaskProcessingNotice: true });

    let finishNotice!: (state: WechatChannelSettingsState) => void;
    api.setLongTaskProcessingNotice.mockReturnValueOnce(new Promise((resolve) => { finishNotice = resolve; }));
    let notice!: Promise<boolean>;
    act(() => { notice = result.current.setLongTaskProcessingNotice(false); });
    act(() => pushSettings({ ...initial, syncDesktopReplies: true, longTaskProcessingNotice: true }));
    await act(async () => {
      finishNotice({ version: 1, workingDir: null, workingDirAvailable: true });
      expect(await notice).toBe(true);
    });
    expect(result.current.channelSettings).toMatchObject({ syncDesktopReplies: true, longTaskProcessingNotice: false });
    expect(__testing.getCache().channelSettings).toMatchObject({ syncDesktopReplies: true, longTaskProcessingNotice: false });
  });

  it('isolates cached settings and late mutations across account switches', async () => {
    const a = installWechatApi({ phase: 'connected', bound: true, queuedTasks: 0 });
    const settingsA = { version: 1 as const, workingDir: null, workingDirAvailable: true, companionBotId: 'bot-a' };
    a.api.getChannelSettings.mockResolvedValue(settingsA);
    const first = renderHook(() => useWechatBot());
    await waitFor(() => expect(first.result.current.channelSettings?.companionBotId).toBe('bot-a'));
    const staleUnlink = first.result.current.setCompanion;
    let finishDirectory!: (value: Awaited<ReturnType<typeof a.api.chooseWorkingDirectory>>) => void;
    a.api.chooseWorkingDirectory.mockReturnValueOnce(new Promise((resolve) => { finishDirectory = resolve; }));
    let pending!: Promise<void>;
    act(() => { pending = first.result.current.chooseWorkingDirectory(); });
    first.unmount();

    setDataOwnerGeneration('owner-b');
    const b = installWechatApi();
    let finishSettings!: (value: WechatChannelSettingsState) => void;
    b.api.getChannelSettings.mockReturnValueOnce(new Promise((resolve) => { finishSettings = resolve; }));
    const second = renderHook(() => useWechatBot());
    expect(second.result.current.channelSettings).toBeNull();
    expect(second.result.current.state).toEqual(disconnectedState());
    await act(async () => {
      expect(await staleUnlink(null)).toBe(false);
      expect(await second.result.current.setCompanion(null)).toBe(false);
      finishDirectory({ canceled: false, state: { ...settingsA, workingDir: 'D:/old-owner' } });
      await pending;
    });
    expect(b.api.setCompanion).not.toHaveBeenCalled();
    expect(__testing.getCache().channelSettings).toBeNull();
    await act(async () => { finishSettings({ ...settingsA, companionBotId: 'bot-b' }); });
    expect(second.result.current.channelSettings?.companionBotId).toBe('bot-b');
    await act(async () => { expect(await second.result.current.setCompanion(null)).toBe(true); });
    expect(b.api.setCompanion).toHaveBeenCalledWith(null);
    second.unmount();
  });
});

describe('useWechatBot for another computer', () => {
  it("serves that computer's WeChat through the given API and leaves this window's own cache alone", async () => {
    setDataOwnerGeneration('owner-a');
    __testing.resetCache();
    const own = installWechatApi();
    const other = installWechatApi({ phase: 'connected', bound: true, queuedTasks: 0 });
    const { result } = renderHook(() => useWechatBot(other.api as never));
    await waitFor(() => expect(result.current.state.phase).toBe('connected'));
    await act(async () => { expect(await result.current.setCompanion('bot-1')).toBe(true); });
    expect(other.api.setCompanion).toHaveBeenCalledWith('bot-1');
    expect(own.api.getState).not.toHaveBeenCalled();
    expect(own.api.setCompanion).not.toHaveBeenCalled();
    expect(__testing.getCache()).toEqual({ state: null, channelSettings: null });
  });
});

describe('useWechatBot with a window API that is not identity-stable', () => {
  it('loads once instead of re-subscribing on every render', async () => {
    setDataOwnerGeneration('owner-a');
    __testing.resetCache();
    const getState = vi.fn(async () => disconnectedState());
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      get wechatBot() {
        return {
          getState,
          getChannelSettings: async () => ({ version: 1, workingDir: null, workingDirAvailable: true }),
          onStateChange: () => () => undefined,
          onChannelSettingsChange: () => () => undefined,
        };
      },
    };
    const { result } = renderHook(() => useWechatBot());
    await waitFor(() => expect(result.current.channelSettings).not.toBeNull());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); // real-wait: let a would-be render loop show itself
    expect(getState).toHaveBeenCalledTimes(1);
  });
});

function disconnectedState(): WechatBotState {
  return {
    phase: 'disconnected',
    bound: false,
    queuedTasks: 0,
  };
}
