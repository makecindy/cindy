// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFeishuBot, type FeishuBotStatus } from '../useFeishuBot';
import { toast } from '@/lib/toast';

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

type StatusListener = (payload: {
  status: FeishuBotStatus;
  error?: string;
  botAppId: string | null;
  ownerOpenId: string | null;
}) => void;

type RegistrationListener = (payload: {
  status: 'success';
  appId: string;
  ownerOpenId: string;
}) => void;

type FeishuState = {
  status: FeishuBotStatus;
  error?: string;
  appId: string | null;
  appSecret: string | null;
  hasSecret: boolean;
  ownerOpenId: string | null;
  lifecycleAnnouncement: boolean;
  service?: 'feishu' | 'lark';
};

function installFeishuApi() {
  const statusListeners = new Set<StatusListener>();
  const registrationListeners = new Set<RegistrationListener>();
  const api = {
    getState: vi.fn(async (): Promise<FeishuState> => ({
      status: 'connected' as const,
      appId: 'cli_test',
      appSecret: null,
      hasSecret: true,
      ownerOpenId: null,
      lifecycleAnnouncement: true,
    })),
    save: vi.fn(),
    reconnect: vi.fn(),
    clear: vi.fn(),
    setLifecycleAnnouncement: vi.fn(),
    registrationBegin: vi.fn(),
    registrationCancel: vi.fn(),
    onStatusChange: vi.fn((listener: StatusListener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    }),
    onConflict: vi.fn(() => () => {}),
    onRegistrationStatus: vi.fn((listener: RegistrationListener) => {
      registrationListeners.add(listener);
      return () => registrationListeners.delete(listener);
    }),
  };
  (window as unknown as { electronAPI: { feishuBot: typeof api } }).electronAPI = {
    feishuBot: api,
  };
  return { api, statusListeners, registrationListeners };
}

describe('useFeishuBot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('keeps the Feishu lifecycle setting when a new value is refused', async () => {
    const { api } = installFeishuApi();
    const { result } = renderHook(() => useFeishuBot());
    await waitFor(() => expect(result.current.hasLoadedState).toBe(true));
    api.setLifecycleAnnouncement.mockRejectedValueOnce(new Error('fixture save failed'));
    await act(async () => result.current.setLifecycleAnnouncement(false));
    expect(api.setLifecycleAnnouncement).toHaveBeenCalledExactlyOnceWith(false);
    expect(result.current.lifecycleAnnouncement).toBe(true);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('ipcError.INTERNAL');
  });

  it.each(['error', 'connected'] as const)(
    'uses the latest %s state and reason after a failed reconnect verdict',
    async (status) => {
      const { api } = installFeishuApi();
      const hook = renderHook(() => useFeishuBot());
      await waitFor(() => expect(hook.result.current.hasLoadedState).toBe(true));
      api.reconnect.mockResolvedValueOnce({ verdict: 'error' });
      api.getState.mockResolvedValueOnce({
        status,
        error: status === 'error' ? 'connect ETIMEDOUT' : undefined,
        appId: 'cli_test',
        appSecret: null,
        hasSecret: true,
        ownerOpenId: null,
        lifecycleAnnouncement: true,
      });
      await act(async () => {
        await hook.result.current.reconnect();
      });
      expect(hook.result.current.status).toBe(status);
      expect(hook.result.current.errorMessage).toBe(
        status === 'error' ? 'connect ETIMEDOUT' : null,
      );
      expect(hook.result.current.hasSavedCreds).toBe(true);
    },
  );

  it.each([false, true])(
    'keeps a rejected reconnect visible (connecting push: %s)',
    async (pushConnecting) => {
      const { api, statusListeners } = installFeishuApi();
      const hook = renderHook(() => useFeishuBot());
      await waitFor(() => expect(hook.result.current.hasLoadedState).toBe(true));
      api.reconnect.mockImplementationOnce(async () => {
        if (pushConnecting) {
          for (const listener of statusListeners)
            listener({
              status: 'testing',
              botAppId: 'cli_test',
              ownerOpenId: null,
            });
        }
        throw new Error('connection failed');
      });
      await act(async () => {
        await hook.result.current.reconnect();
      });
      expect(hook.result.current.status).toBe('error');
      expect(hook.result.current.errorMessage).toBe('logic.toasts.feishuBotReconnectFailed');
      expect(hook.result.current.isReconnecting).toBe(false);
      act(() => {
        for (const listener of statusListeners)
          listener({
            status: 'connected',
            botAppId: 'cli_test',
            ownerOpenId: null,
          });
      });
      expect(hook.result.current.status).toBe('connected');
      expect(hook.result.current.errorMessage).toBeNull();
    },
  );

  it('updates the live owner and module cache when main claims the first sender', async () => {
    const { api, statusListeners } = installFeishuApi();
    api.getState.mockResolvedValueOnce({
      status: 'connected',
      appId: 'cli_hydrated_owner_test',
      appSecret: null,
      hasSecret: true,
      ownerOpenId: null,
      lifecycleAnnouncement: true,
    });
    const first = renderHook(() => useFeishuBot());

    await waitFor(() => expect(first.result.current.appId).toBe('cli_hydrated_owner_test'));
    expect(first.result.current.ownerOpenId).toBeNull();

    act(() => {
      for (const listener of statusListeners) {
        listener({
          status: 'connected',
          botAppId: 'cli_hydrated_owner_test',
          ownerOpenId: 'ou_new_owner',
        });
      }
    });

    expect(first.result.current.ownerOpenId).toBe('ou_new_owner');
    first.unmount();

    api.getState.mockImplementationOnce(() => new Promise(() => {}));
    const second = renderHook(() => useFeishuBot());
    expect(second.result.current.ownerOpenId).toBe('ou_new_owner');
  });

  it('rejects an invalid App ID before saving the selected Lark service', async () => {
    const { api } = installFeishuApi();
    api.getState.mockResolvedValueOnce({
      status: 'idle',
      appId: null,
      appSecret: null,
      hasSecret: false,
      ownerOpenId: null,
      lifecycleAnnouncement: true,
      service: 'lark',
    });
    api.save.mockResolvedValueOnce({ verdict: 'connected' });
    const hook = renderHook(() => useFeishuBot());

    await waitFor(() => expect(hook.result.current.service).toBe('lark'));
    expect(hook.result.current.hasLoadedState).toBe(true);
    act(() => {
      hook.result.current.setAppId('cli_0123456789AbCdEz');
      hook.result.current.setAppSecret('sec_test');
    });
    await act(async () => {
      expect(await hook.result.current.save()).toBe(false);
    });
    expect(hook.result.current.validationError).toBe('logic.validation.feishuAppIdFormat');
    expect(api.save).not.toHaveBeenCalled();

    act(() => hook.result.current.setAppId('cli_0123456789AbCdEf'));
    await act(async () => {
      await hook.result.current.save();
    });

    expect(api.save).toHaveBeenCalledExactlyOnceWith({
      appId: 'cli_0123456789AbCdEf',
      appSecret: 'sec_test',
      service: 'lark',
    });
  });

  it('does not let an older getState response overwrite a newer owner push', async () => {
    let resolveState!: (state: {
      status: 'connected';
      appId: string;
      appSecret: null;
      hasSecret: true;
      ownerOpenId: null;
      lifecycleAnnouncement: true;
    }) => void;
    const staleState = new Promise<Parameters<typeof resolveState>[0]>((resolve) => {
      resolveState = resolve;
    });
    const { api, statusListeners } = installFeishuApi();
    api.getState.mockReturnValueOnce(staleState);

    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(statusListeners.size).toBe(1));

    act(() => {
      for (const listener of statusListeners) {
        listener({
          status: 'connected',
          botAppId: 'cli_test',
          ownerOpenId: 'ou_race_owner',
        });
      }
    });

    resolveState({
      status: 'connected',
      appId: 'cli_test',
      appSecret: null,
      hasSecret: true,
      ownerOpenId: null,
      lifecycleAnnouncement: true,
    });

    expect(api.getState).toHaveBeenCalledOnce();
    await waitFor(() => expect(hook.result.current.ownerOpenId).toBe('ou_race_owner'));
  });

  it('subscribes before the initial state read so a synchronous push is not lost', async () => {
    const { api, statusListeners } = installFeishuApi();
    api.getState.mockImplementationOnce(async () => {
      for (const listener of statusListeners) {
        listener({
          status: 'connected',
          botAppId: 'cli_test',
          ownerOpenId: 'ou_mount_race_owner',
        });
      }
      return {
        status: 'connected',
        appId: 'cli_test',
        appSecret: null,
        hasSecret: true,
        ownerOpenId: null,
        lifecycleAnnouncement: true,
      };
    });

    const hook = renderHook(() => useFeishuBot());

    await waitFor(() => expect(hook.result.current.ownerOpenId).toBe('ou_mount_race_owner'));
  });

  it('does not let an older reload overwrite a newer registration reload', async () => {
    type State = Awaited<ReturnType<ReturnType<typeof installFeishuApi>['api']['getState']>>;
    let resolveOlder!: (state: State) => void;
    let resolveNewer!: (state: State) => void;
    const olderState = new Promise<State>((resolve) => {
      resolveOlder = resolve;
    });
    const newerState = new Promise<State>((resolve) => {
      resolveNewer = resolve;
    });
    const { api, registrationListeners } = installFeishuApi();
    api.getState.mockReturnValueOnce(olderState).mockReturnValueOnce(newerState);

    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(api.getState).toHaveBeenCalledOnce());

    act(() => {
      for (const listener of registrationListeners) {
        listener({
          status: 'success',
          appId: 'cli_registered',
          ownerOpenId: 'ou_registered_owner',
        });
      }
    });
    await waitFor(() => expect(api.getState).toHaveBeenCalledTimes(2));

    resolveNewer({
      status: 'connected',
      appId: 'cli_registered',
      appSecret: null,
      hasSecret: true,
      ownerOpenId: 'ou_registered_owner',
      lifecycleAnnouncement: true,
    });
    await waitFor(() => expect(hook.result.current.ownerOpenId).toBe('ou_registered_owner'));

    resolveOlder({
      status: 'connected',
      appId: 'cli_stale',
      appSecret: null,
      hasSecret: true,
      ownerOpenId: null,
      lifecycleAnnouncement: true,
    });
    await act(async () => {
      await olderState;
    });

    expect(hook.result.current.appId).toBe('cli_registered');
    expect(hook.result.current.ownerOpenId).toBe('ou_registered_owner');
  });

  it('propagates manual save and clear configured state across sibling mounted hook instances', async () => {
    const { api } = installFeishuApi();
    api.getState.mockResolvedValue({
      status: 'idle',
      appId: null,
      appSecret: null,
      hasSecret: false,
      ownerOpenId: null,
      lifecycleAnnouncement: true,
      service: 'feishu',
    });
    api.save.mockResolvedValueOnce({ verdict: 'connected' });
    api.clear.mockResolvedValueOnce(undefined);

    const listHook = renderHook(() => useFeishuBot());
    const formHook = renderHook(() => useFeishuBot());

    await waitFor(() => {
      expect(listHook.result.current.hasLoadedState).toBe(true);
      expect(formHook.result.current.hasLoadedState).toBe(true);
    });
    expect(listHook.result.current.hasSavedCreds).toBe(false);

    act(() => {
      formHook.result.current.setService('lark');
      formHook.result.current.setAppId('cli_0123456789abcdef');
      formHook.result.current.setAppSecret('sec_manual');
    });
    await act(async () => {
      await formHook.result.current.save();
    });

    expect(formHook.result.current.hasSavedCreds).toBe(true);
    expect(listHook.result.current.hasSavedCreds).toBe(true);
    expect(listHook.result.current.status).toBe('connected');
    expect(listHook.result.current.service).toBe('lark');

    await act(async () => {
      await formHook.result.current.clear();
    });

    expect(formHook.result.current.hasSavedCreds).toBe(false);
    expect(listHook.result.current.hasSavedCreds).toBe(false);
    expect(listHook.result.current.status).toBe('idle');
  });
});
