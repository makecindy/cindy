// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useDingTalkBot } from '../useDingTalkBot';
import { useFeishuBot } from '../useFeishuBot';

const translate = vi.hoisted(() => (key: string) => key);

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

function createPush<T>() {
  const listeners = new Set<(payload: T) => void>();
  return {
    emit: (payload: T) => {
      for (const listener of listeners) listener(payload);
    },
    subscribe: (listener: (payload: T) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function installElectronApi(api: Record<string, unknown>) {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: api });
}

function dingtalkState(kind: 'connected' | 'idle', hasSecret: boolean) {
  return {
    status: kind === 'connected' ? { kind, appId: 'test-app-key' } : { kind },
    appKey: hasSecret ? 'test-app-key' : null,
    hasSecret,
    ownerUserId: hasSecret ? 'test-owner' : null,
  };
}

function installDingTalk(getState: () => Promise<ReturnType<typeof dingtalkState>>) {
  const status = createPush<{ status: { kind: 'idle' | 'connecting' | 'connected'; appId?: string } }>();
  const read = vi.fn(getState);
  installElectronApi({
    dingtalkBot: {
      getState: read,
      onStatusChange: status.subscribe,
      onOwnerChange: () => () => {},
    },
  });
  return { read, status };
}

function feishuState(saved: boolean) {
  return {
    service: 'feishu',
    status: saved ? 'connected' : 'idle',
    appId: saved ? 'cli_0123456789abcdef' : null,
    appSecret: saved ? 'test-app-secret' : null,
    hasSecret: saved,
    ownerOpenId: null,
    lifecycleAnnouncement: true,
  };
}

function installFeishu(isSaved: () => boolean) {
  const status = createPush<{
    status: 'idle' | 'connected';
    botAppId: null;
    ownerOpenId: null;
  }>();
  const read = vi.fn(async () => feishuState(isSaved()));
  installElectronApi({
    feishuBot: {
      getState: read,
      onStatusChange: status.subscribe,
      onRegistrationStatus: () => () => {},
    },
  });
  return { read, status };
}

const dingtalkIdle = { status: { kind: 'idle' as const } };
const feishuIdle = { status: 'idle' as const, botAppId: null, ownerOpenId: null };

describe('personal bot unbind reaches the settings list that stays mounted', () => {
  afterEach(() => {
    cleanup();
    setDataOwnerGeneration(null);
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('clears the saved Feishu binding in the list after the detail page unbinds it', async () => {
    const status = createPush<{
      status: 'idle';
      botAppId: null;
      ownerOpenId: null;
    }>();
    let bound = true;
    installElectronApi({
      feishuBot: {
        getState: async () => ({
          service: 'feishu',
          status: bound ? 'connected' : 'idle',
          appId: bound ? 'cli_0123456789abcdef' : null,
          appSecret: null,
          hasSecret: bound,
          ownerOpenId: bound ? 'ou_test_owner' : null,
          lifecycleAnnouncement: true,
        }),
        clear: async () => {
          bound = false;
          status.emit({ status: 'idle', botAppId: null, ownerOpenId: null });
          return { ok: true };
        },
        onStatusChange: status.subscribe,
        onRegistrationStatus: () => () => {},
      },
    });

    const list = renderHook(() => useFeishuBot());
    await waitFor(() => expect(list.result.current.hasSavedCreds).toBe(true));
    const detail = renderHook(() => useFeishuBot());
    await waitFor(() => expect(detail.result.current.hasLoadedState).toBe(true));

    await act(async () => {
      await detail.result.current.clear();
    });

    expect(detail.result.current.hasSavedCreds).toBe(false);
    expect(list.result.current.status).toBe('idle');
    await waitFor(() => expect(list.result.current.hasSavedCreds).toBe(false));
  });

  it('clears the saved DingTalk binding in the list after the detail page unbinds it', async () => {
    const status = createPush<{ status: { kind: 'idle' } }>();
    let bound = true;
    installElectronApi({
      dingtalkBot: {
        getState: async () => ({
          status: bound ? { kind: 'connected', appId: 'test-app-key' } : { kind: 'idle' },
          appKey: bound ? 'test-app-key' : null,
          hasSecret: bound,
          ownerUserId: bound ? 'test-owner' : null,
        }),
        clear: async () => {
          bound = false;
          status.emit({ status: { kind: 'idle' } });
          return { ok: true };
        },
        onStatusChange: status.subscribe,
        onOwnerChange: () => () => {},
      },
    });

    const list = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(list.result.current.hasSecret).toBe(true));
    const detail = renderHook(() => useDingTalkBot());

    await act(async () => {
      await detail.result.current.clear();
    });

    expect(detail.result.current.hasSecret).toBe(false);
    expect(list.result.current.status.kind).toBe('idle');
    await waitFor(() => expect(list.result.current.hasSecret).toBe(false));
  });

  it('keeps the DingTalk credentials being typed when an idle push refreshes the saved state', async () => {
    let bound = true;
    const { read, status } = installDingTalk(async () =>
      dingtalkState(bound ? 'connected' : 'idle', bound),
    );
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.appKey).toBe('test-app-key'));
    act(() => {
      hook.result.current.setAppKey('typed-app-key');
      hook.result.current.setAppSecret('typed-app-secret');
    });

    bound = false;
    await act(async () => status.emit(dingtalkIdle));

    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.result.current.hasSecret).toBe(false);
    expect(hook.result.current.ownerUserId).toBe('');
    expect(hook.result.current.appKey).toBe('typed-app-key');
    expect(hook.result.current.appSecret).toBe('typed-app-secret');
  });

  it('keeps DingTalk input typed while the idle read is still pending', async () => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    let finish!: (state: ReturnType<typeof dingtalkState>) => void;
    read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));

    await act(async () => status.emit(dingtalkIdle));
    act(() => hook.result.current.setAppKey('typed-app-key'));
    await act(async () => finish(dingtalkState('idle', false)));

    expect(hook.result.current.hasSecret).toBe(false);
    expect(hook.result.current.appKey).toBe('typed-app-key');
  });

  it('clears the saved DingTalk key when only the secret was edited', async () => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    act(() => hook.result.current.setAppSecret('typed-secret'));
    read.mockResolvedValueOnce(dingtalkState('idle', false));
    await act(async () => status.emit(dingtalkIdle));
    expect(hook.result.current.appKey).toBe('');
    expect(hook.result.current.appSecret).toBe('typed-secret');
    expect(hook.result.current.canConnect).toBe(false);
  });

  it.each(['id', 'secret', 'neither'])('keeps only edited Feishu fields on unbind: %s', async (edit) => {
    const { read, status } = installFeishu(() => true);
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasSavedCreds).toBe(true));
    act(() => {
      if (edit === 'id') hook.result.current.setAppId('cli_typed');
      if (edit === 'secret') hook.result.current.setAppSecret('typed-secret');
    });
    read.mockResolvedValueOnce(feishuState(false));
    await act(async () => status.emit(feishuIdle));
    expect(hook.result.current.hasSavedCreds).toBe(false);
    expect(hook.result.current.appId).toBe(edit === 'id' ? 'cli_typed' : '');
    expect(hook.result.current.appSecret).toBe(edit === 'secret' ? 'typed-secret' : '');
  });

  it.each(['initial', 'idle'])('ignores superseded DingTalk load when %s returns first', async (first) => {
    const initial = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const { read, status } = installDingTalk(() => initial.promise);
    const hook = renderHook(() => useDingTalkBot());
    read.mockReturnValueOnce(idle.promise);
    await act(async () => status.emit(dingtalkIdle));
    const finishInitial = () => initial.resolve(dingtalkState('connected', true));
    const finishIdle = () => idle.resolve(dingtalkState('idle', false));
    await act(async () => first === 'initial' ? finishInitial() : finishIdle());
    const interim = hook.result.current.hasSecret;
    await act(async () => first === 'initial' ? finishIdle() : finishInitial());
    expect(hook.result.current.hasSecret).toBe(false);
    expect(hook.result.current.status.kind).toBe('idle');
    expect(hook.result.current.appKey).toBe('');
    expect(interim).toBe(false);
  });

  it.each([false, true])('keeps registration after a late idle read, renewed=%s', async renewed => {
    setDataOwnerGeneration('owner-a', 1);
    const { read, status } = installFeishu(() => true);
    const registration = createPush<{ status: 'success'; appId: string }>();
    installElectronApi({ feishuBot: { ...window.electronAPI.feishuBot, onRegistrationStatus: registration.subscribe } });
    const initial = Promise.withResolvers<ReturnType<typeof feishuState>>();
    const idle = Promise.withResolvers<ReturnType<typeof feishuState>>();
    read.mockReturnValueOnce(initial.promise);
    if (renewed) read.mockReturnValueOnce(initial.promise);
    const hook = renderHook(() => useFeishuBot());
    if (renewed) await act(async () => setDataOwnerGeneration('owner-a', 2));
    read.mockReturnValueOnce(idle.promise);
    await act(async () => status.emit(feishuIdle));
    expect(read).toHaveBeenCalledTimes(renewed ? 3 : 2);
    await act(async () => registration.emit({ status: 'success', appId: 'cli_0123456789abcdef' }));
    expect(hook.result.current.hasSavedCreds).toBe(true);
    await act(async () => idle.resolve(feishuState(false)));
    expect(hook.result.current.hasSavedCreds).toBe(true);
    await act(async () => initial.resolve(feishuState(false)));
    expect(hook.result.current.hasSavedCreds).toBe(true);
  });

  it.each([true, false])('finishes the first Feishu load after renewal, idle push: %s', async (idle) => {
    setDataOwnerGeneration('owner-a', 1);
    const initial = Promise.withResolvers<ReturnType<typeof feishuState>>();
    const { read, status } = installFeishu(() => true);
    read.mockReturnValueOnce(initial.promise);
    const hook = renderHook(() => useFeishuBot());
    act(() => hook.result.current.setAppId('cli_draft'));
    await act(async () => {
      setDataOwnerGeneration('owner-a', 2);
      if (idle) status.emit(feishuIdle);
    });
    await act(async () => initial.resolve(feishuState(false)));
    expect(hook.result.current).toMatchObject({ hasLoadedState: true, hasSavedCreds: true, appId: 'cli_draft' });
    await act(async () => setDataOwnerGeneration('owner-a', 3));
    expect(read).toHaveBeenCalledTimes(idle ? 3 : 2);
  });

  it('finishes the first DingTalk load after renewal without an idle push', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const initial = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const { read } = installDingTalk(async () => dingtalkState('connected', true));
    read.mockReturnValueOnce(initial.promise);
    const hook = renderHook(() => useDingTalkBot());
    act(() => hook.result.current.setAppSecret('typed-secret'));
    await act(async () => setDataOwnerGeneration('owner-a', 2));
    await act(async () => initial.resolve(dingtalkState('idle', false)));
    expect(hook.result.current).toMatchObject({ hasSecret: true, appKey: 'test-app-key', appSecret: 'typed-secret' });
    await act(async () => setDataOwnerGeneration('owner-a', 3));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(['registration', 'unbind'])('does not overwrite a newer Feishu %s with the restarted load', async (event) => {
    setDataOwnerGeneration('owner-a', 1);
    const initial = Promise.withResolvers<ReturnType<typeof feishuState>>();
    const renewed = Promise.withResolvers<ReturnType<typeof feishuState>>();
    const { read, status } = installFeishu(() => event === 'registration');
    const registration = createPush<{ status: 'success'; appId: string }>();
    installElectronApi({
      feishuBot: { ...window.electronAPI.feishuBot, onRegistrationStatus: registration.subscribe },
    });
    read.mockReturnValueOnce(initial.promise).mockReturnValueOnce(renewed.promise);
    const hook = renderHook(() => useFeishuBot());
    await act(async () => setDataOwnerGeneration('owner-a', 2));
    await act(async () => {
      if (event === 'registration') registration.emit({ status: 'success', appId: 'cli_0123456789abcdef' });
      else status.emit(feishuIdle);
    });
    await act(async () => {
      renewed.resolve(feishuState(event !== 'registration'));
      initial.resolve(feishuState(event !== 'registration'));
    });
    expect(hook.result.current).toMatchObject({
      hasLoadedState: true,
      hasSavedCreds: event === 'registration',
      appId: event === 'registration' ? 'cli_0123456789abcdef' : '',
    });
  });

  it('does not retry failed initial reads on a later renewal', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const ding = installDingTalk(async () => { throw new Error('unavailable'); });
    const dingApi = window.electronAPI.dingtalkBot;
    const feishu = installFeishu(() => true);
    feishu.read.mockRejectedValueOnce(new Error('unavailable'));
    installElectronApi({ ...window.electronAPI, dingtalkBot: dingApi });
    renderHook(() => useDingTalkBot());
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasLoadedState).toBe(true));
    await act(async () => setDataOwnerGeneration('owner-a', 2));
    expect(ding.read).toHaveBeenCalledTimes(1);
    expect(feishu.read).toHaveBeenCalledTimes(1);
  });

  it('refreshes DingTalk after same-account renewal without dropping the secret draft', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    act(() => hook.result.current.setAppSecret('typed-secret'));
    setDataOwnerGeneration('owner-a', 2);
    hook.rerender();
    read.mockResolvedValueOnce(dingtalkState('idle', false));
    await act(async () => status.emit(dingtalkIdle));
    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.result.current).toMatchObject({ hasSecret: false, appKey: '', appSecret: 'typed-secret' });
  });

  it('refreshes Feishu after same-account renewal without dropping the app ID draft', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const { read, status } = installFeishu(() => true);
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasSavedCreds).toBe(true));
    act(() => hook.result.current.setAppId('cli_typed'));
    setDataOwnerGeneration('owner-a', 2);
    hook.rerender();
    read.mockResolvedValueOnce(feishuState(false));
    await act(async () => status.emit(feishuIdle));
    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.result.current).toMatchObject({ hasSavedCreds: false, appId: 'cli_typed', appSecret: '' });
  });

  it('ignores a DingTalk initial load that finishes after the renewed account unbinds', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const pending = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const { read, status } = installDingTalk(() => pending.promise);
    const hook = renderHook(() => useDingTalkBot());
    setDataOwnerGeneration('owner-a', 2);
    read.mockResolvedValueOnce(dingtalkState('idle', false));
    await act(async () => status.emit(dingtalkIdle));
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => pending.resolve(dingtalkState('connected', true)));
    expect(hook.result.current).toMatchObject({ hasSecret: false, appKey: '', status: { kind: 'idle' } });
  });

  it('does not wait for a stale Feishu idle read or apply it after renewal', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const { read, status } = installFeishu(() => true);
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasSavedCreds).toBe(true));
    const pending = Promise.withResolvers<ReturnType<typeof feishuState>>();
    read.mockReturnValueOnce(pending.promise);
    await act(async () => status.emit(feishuIdle));
    setDataOwnerGeneration('owner-a', 2);
    await act(async () => status.emit(feishuIdle));
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => pending.resolve(feishuState(false)));
    expect(hook.result.current.hasSavedCreds).toBe(true);
  });

  it('drops an in-flight DingTalk idle read on renewal even before another push', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    const pending = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    read.mockReturnValueOnce(pending.promise);
    await act(async () => status.emit(dingtalkIdle));
    setDataOwnerGeneration('owner-a', 2);
    await act(async () => pending.resolve(dingtalkState('idle', false)));
    expect(hook.result.current.hasSecret).toBe(true);
  });

  const staleReads = [
    { phase: 'initial', action: 'switch' },
    { phase: 'idle', action: 'switch' },
    { phase: 'initial', action: 'unmount' },
    { phase: 'idle', action: 'unmount' },
  ];

  it.each(staleReads)('drops a DingTalk $phase read after $action', async ({ phase, action }) => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const stale = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    if (phase === 'initial') read.mockReturnValueOnce(stale.promise);
    const old = renderHook(() => useDingTalkBot());
    if (phase === 'idle') {
      await waitFor(() => expect(old.result.current.hasSecret).toBe(true));
      read.mockReturnValueOnce(stale.promise);
      await act(async () => status.emit(dingtalkIdle));
    }
    if (action === 'unmount') old.unmount();
    else setDataOwnerGeneration('next-owner');
    const fresh = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(fresh.result.current.hasSecret).toBe(true));
    await act(async () => stale.resolve(dingtalkState('idle', false)));
    read.mockReturnValueOnce(new Promise(() => {}));
    const reopened = renderHook(() => useDingTalkBot());
    expect(reopened.result.current.hasSecret).toBe(true);
    expect(reopened.result.current.appKey).toBe('test-app-key');
  });

  it.each(staleReads)('drops a Feishu $phase read after $action', async ({ phase, action }) => {
    const { read, status } = installFeishu(() => true);
    const stale = Promise.withResolvers<ReturnType<typeof feishuState>>();
    if (phase === 'initial') read.mockReturnValueOnce(stale.promise);
    const old = renderHook(() => useFeishuBot());
    if (phase === 'idle') {
      await waitFor(() => expect(old.result.current.hasSavedCreds).toBe(true));
      read.mockReturnValueOnce(stale.promise);
      await act(async () => status.emit(feishuIdle));
    }
    if (action === 'unmount') old.unmount();
    else setDataOwnerGeneration('next-owner');
    const fresh = renderHook(() => useFeishuBot());
    await waitFor(() => expect(fresh.result.current.hasSavedCreds).toBe(true));
    await act(async () => stale.resolve(feishuState(false)));
    read.mockReturnValueOnce(new Promise(() => {}));
    const reopened = renderHook(() => useFeishuBot());
    expect(reopened.result.current.hasSavedCreds).toBe(true);
    expect(reopened.result.current.appId).toBe('cli_0123456789abcdef');
  });

  it.each([false, true])('drops Feishu initial reads after unmount, switch account: %s', async (swap) => {
    const { read } = installFeishu(() => false);
    const stale = Promise.withResolvers<ReturnType<typeof feishuState>>();
    read.mockReturnValueOnce(stale.promise);
    renderHook(() => useFeishuBot()).unmount();
    if (swap) setDataOwnerGeneration('next-owner');
    await act(async () => stale.resolve(feishuState(true)));
    read.mockReturnValueOnce(new Promise(() => {}));
    const reopened = renderHook(() => useFeishuBot());
    expect(reopened.result.current.hasSavedCreds).toBe(false);
    expect(reopened.result.current.appId).toBe('');
  });

  it('skips queued idle reads if the owner changes before the microtask runs', async () => {
    const ding = installDingTalk(async () => dingtalkState('connected', true));
    const d = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(d.result.current.hasSecret).toBe(true));
    const dingApi = window.electronAPI.dingtalkBot;
    const feishu = installFeishu(() => true);
    installElectronApi({ ...window.electronAPI, dingtalkBot: dingApi });
    const f = renderHook(() => useFeishuBot());
    await waitFor(() => expect(f.result.current.hasSavedCreds).toBe(true));
    await act(async () => {
      ding.status.emit(dingtalkIdle);
      feishu.status.emit(feishuIdle);
      setDataOwnerGeneration(null);
    });
    expect(ding.read).toHaveBeenCalledOnce();
    expect(feishu.read).toHaveBeenCalledOnce();
  });

  it('coalesces idle pushes again during each subsequent read', async () => {
    const { read, status } = installFeishu(() => true);
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasSavedCreds).toBe(true));
    const first = Promise.withResolvers<ReturnType<typeof feishuState>>();
    const second = Promise.withResolvers<ReturnType<typeof feishuState>>();
    read.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(feishuState(false));
    await act(async () => status.emit(feishuIdle));
    for (const [i, pending] of [first, second].entries()) {
      await act(async () => {
        status.emit(feishuIdle);
        status.emit(feishuIdle);
        pending.resolve(feishuState(true));
      });
      expect(read).toHaveBeenCalledTimes(i + 3);
    }
    expect(hook.result.current.hasSavedCreds).toBe(false);
  });

  it('reads DingTalk state once per idle burst and ignores unchanged unbound idle pushes', async () => {
    let bound = true;
    const { read, status } = installDingTalk(async () =>
      dingtalkState(bound ? 'connected' : 'idle', bound),
    );
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));

    bound = false;
    await act(async () => {
      status.emit(dingtalkIdle);
      status.emit(dingtalkIdle);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.result.current.hasSecret).toBe(false);
    expect(hook.result.current.appKey).toBe('');

    await act(async () => status.emit(dingtalkIdle));
    expect(read).toHaveBeenCalledTimes(2);

    hook.unmount();
    status.emit({ status: { kind: 'connecting' } });
    status.emit(dingtalkIdle);
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads Feishu state once per idle burst and stops after unbind or unmount', async () => {
    let bound = true;
    const { read, status } = installFeishu(() => bound);
    const list = renderHook(() => useFeishuBot());
    const closing = renderHook(() => useFeishuBot());
    await waitFor(() => expect(list.result.current.hasSavedCreds).toBe(true));
    await waitFor(() => expect(closing.result.current.hasSavedCreds).toBe(true));
    expect(read).toHaveBeenCalledTimes(2);

    closing.unmount();
    bound = false;
    await act(async () => {
      status.emit(feishuIdle);
      status.emit(feishuIdle);
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(list.result.current.hasSavedCreds).toBe(false);

    await act(async () => status.emit(feishuIdle));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])('keeps a Feishu QR binding when an older idle read returns, renewal: %s', async (renew) => {
    setDataOwnerGeneration('owner-a', 1);
    const { read, status } = installFeishu(() => true);
    const registration = createPush<{ status: 'success'; appId: string }>();
    installElectronApi({ feishuBot: { ...window.electronAPI.feishuBot, onRegistrationStatus: registration.subscribe } });
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasLoadedState).toBe(true));
    if (renew) act(() => setDataOwnerGeneration('owner-a', 2));
    const idle = Promise.withResolvers<ReturnType<typeof feishuState>>();
    read.mockReturnValueOnce(idle.promise);
    await act(async () => status.emit(feishuIdle));
    expect(read).toHaveBeenCalledTimes(2);
    const appId = 'cli_fedcba9876543210';
    read.mockResolvedValueOnce({ ...feishuState(true), appId });
    await act(async () => registration.emit({ status: 'success', appId }));
    expect(hook.result.current.appId).toBe(appId);
    await act(async () => idle.resolve(feishuState(false)));
    expect(hook.result.current).toMatchObject({ hasSavedCreds: true, appId });
  });

  it.each(['connected', 'pending'])('keeps a manual Feishu save after a late idle read (%s)', async verdict => {
    const { read, status } = installFeishu(() => true);
    installElectronApi({ feishuBot: { ...window.electronAPI.feishuBot, save: async () => ({ verdict }) } });
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasLoadedState).toBe(true));
    const idle = Promise.withResolvers<ReturnType<typeof feishuState>>();
    read.mockReturnValueOnce(idle.promise);
    await act(async () => status.emit(feishuIdle));
    expect(read).toHaveBeenCalledTimes(2);
    const appId = 'cli_fedcba9876543210';
    act(() => hook.result.current.setAppId(appId));
    read.mockResolvedValueOnce({ ...feishuState(true), appId });
    await act(async () => { expect(await hook.result.current.save()).toBe(true); });
    await act(async () => idle.resolve(feishuState(false)));
    expect(hook.result.current).toMatchObject({ hasSavedCreds: true, appId });
  });

  it('keeps a manual DingTalk save after a late idle read', async () => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const appKey = 'fixture-next-key';
    installElectronApi({ dingtalkBot: { ...window.electronAPI.dingtalkBot,
      save: async () => ({ ...dingtalkState('connected', true), appKey }),
    } });
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    read.mockReturnValueOnce(idle.promise);
    await act(async () => status.emit(dingtalkIdle));
    expect(read).toHaveBeenCalledTimes(2);
    act(() => {
      hook.result.current.setAppKey(appKey);
      hook.result.current.setAppSecret('fixture-secret');
    });
    await act(async () => { expect(await hook.result.current.connect()).toBe(true); });
    await act(async () => idle.resolve(dingtalkState('idle', false)));
    expect(hook.result.current).toMatchObject({ hasSecret: true, appKey });
  });

  it.each([
    ['idle first', 4],
    ['renewal first', 3],
    ['second renewal', 5],
  ] as const)(
    'tracks the current DingTalk initialization across idle and connecting pushes (%s)',
    async (order, reads) => {
      setDataOwnerGeneration('owner-a', 1);
      const initial = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
      const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
      const renewed = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
      const second = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
      const saved = dingtalkState('connected', true);
      const { read, status } = installDingTalk(async () => saved);
      read.mockReturnValueOnce(initial.promise).mockReturnValueOnce(idle.promise).mockReturnValueOnce(renewed.promise);
      const hook = renderHook(() => useDingTalkBot());
      act(() => hook.result.current.setAppSecret('typed-secret'));
      await act(async () => status.emit(dingtalkIdle));
      await act(async () => setDataOwnerGeneration('owner-a', 2));
      expect(read).toHaveBeenCalledTimes(3);
      if (order === 'second renewal') {
        read.mockReturnValueOnce(second.promise);
        await act(async () => setDataOwnerGeneration('owner-a', 3));
        await act(async () => renewed.resolve(saved));
      }
      if (order === 'renewal first') await act(async () => renewed.resolve(saved));
      else await act(async () => idle.resolve(saved));
      await act(async () => status.emit({ status: { kind: 'connecting' } }));
      await act(async () => {
        idle.resolve(saved);
        renewed.resolve(saved);
        second.resolve(saved);
        initial.resolve(saved);
      });
      expect(hook.result.current).toMatchObject({
        appKey: 'test-app-key', hasSecret: true, ownerUserId: 'test-owner',
        appSecret: 'typed-secret', status: { kind: 'connecting' },
      });
      expect(read).toHaveBeenCalledTimes(reads);
    },
  );

  it('reloads DingTalk credentials when idle becomes connecting before pending reads resolve', async () => {
    const initial = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const replacement = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const { read, status } = installDingTalk(() => replacement.promise);
    read.mockReturnValueOnce(initial.promise).mockReturnValueOnce(idle.promise);
    const hook = renderHook(() => useDingTalkBot());
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => status.emit(dingtalkIdle));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => status.emit({ status: { kind: 'connecting' } }));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      initial.resolve(dingtalkState('connected', true));
      idle.resolve(dingtalkState('connected', true));
    });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await act(async () => replacement.resolve(dingtalkState('connected', true)));
    expect(hook.result.current).toMatchObject({ hasSecret: true, appKey: 'test-app-key', ownerUserId: 'test-owner', status: { kind: 'connecting' } });
  });

  it('does not read DingTalk again while status changes between non-idle states', async () => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const replacement = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    read.mockReturnValueOnce(idle.promise).mockReturnValueOnce(replacement.promise);
    await act(async () => status.emit(dingtalkIdle));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      status.emit({ status: { kind: 'connecting' } });
      status.emit({ status: { kind: 'connected', appId: 'test-app-key' } });
      status.emit({ status: { kind: 'connecting' } });
    });
    await act(async () => idle.resolve(dingtalkState('connected', true)));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await act(async () => {
      status.emit({ status: { kind: 'connected', appId: 'test-app-key' } });
      status.emit({ status: { kind: 'connecting' } });
      status.emit({ status: { kind: 'connected', appId: 'test-app-key' } });
    });
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => replacement.resolve(dingtalkState('connected', true)));
    expect(hook.result.current).toMatchObject({ hasSecret: true, appKey: 'test-app-key', ownerUserId: 'test-owner', status: { kind: 'connected' } });
  });

  it('shows DingTalk as unbound when another idle push unbinds before the replacement read resolves', async () => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const replacement = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const afterIdle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    read.mockReturnValueOnce(idle.promise).mockReturnValueOnce(replacement.promise).mockReturnValueOnce(afterIdle.promise);
    await act(async () => status.emit(dingtalkIdle));
    await act(async () => status.emit({ status: { kind: 'connecting' } }));
    await act(async () => idle.resolve(dingtalkState('connected', true)));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await act(async () => status.emit(dingtalkIdle));
    await act(async () => replacement.resolve(dingtalkState('connected', true)));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(4));
    await act(async () => afterIdle.resolve(dingtalkState('idle', false)));
    expect(hook.result.current).toMatchObject({ hasSecret: false, appKey: '', ownerUserId: '', status: { kind: 'idle' } });
  });

  it('keeps a newly saved DingTalk credential when the replacement read resolves late', async () => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const appKey = 'fixture-next-key';
    installElectronApi({ dingtalkBot: { ...window.electronAPI.dingtalkBot,
      save: async () => ({ ...dingtalkState('connected', true), appKey }),
    } });
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const replacement = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    read.mockReturnValueOnce(idle.promise).mockReturnValueOnce(replacement.promise);
    await act(async () => status.emit(dingtalkIdle));
    await act(async () => status.emit({ status: { kind: 'connecting' } }));
    await act(async () => idle.resolve(dingtalkState('connected', true)));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    act(() => {
      hook.result.current.setAppKey(appKey);
      hook.result.current.setAppSecret('fixture-secret');
    });
    await act(async () => { expect(await hook.result.current.connect()).toBe(true); });
    await act(async () => replacement.resolve(dingtalkState('connected', true)));
    expect(hook.result.current).toMatchObject({ hasSecret: true, appKey, ownerUserId: 'test-owner' });
  });

  it('keeps a typed DingTalk app key when the replacement read resolves', async () => {
    const { read, status } = installDingTalk(async () => dingtalkState('connected', true));
    const hook = renderHook(() => useDingTalkBot());
    await waitFor(() => expect(hook.result.current.hasSecret).toBe(true));
    const idle = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    const replacement = Promise.withResolvers<ReturnType<typeof dingtalkState>>();
    read.mockReturnValueOnce(idle.promise).mockReturnValueOnce(replacement.promise);
    await act(async () => status.emit(dingtalkIdle));
    await act(async () => status.emit({ status: { kind: 'connecting' } }));
    await act(async () => idle.resolve(dingtalkState('connected', true)));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    act(() => hook.result.current.setAppKey('draft-app-key'));
    await act(async () => replacement.resolve(dingtalkState('connected', true)));
    expect(hook.result.current).toMatchObject({ hasSecret: true, appKey: 'draft-app-key', ownerUserId: 'test-owner' });
  });

  it('does not report Feishu as saved from the idle push sent midway through QR registration', async () => {
    let bound = false;
    const { read, status } = installFeishu(() => bound);
    const hook = renderHook(() => useFeishuBot());
    await waitFor(() => expect(hook.result.current.hasLoadedState).toBe(true));
    act(() => hook.result.current.setService('lark'));

    bound = true;
    await act(async () => status.emit(feishuIdle));

    expect(read).toHaveBeenCalledOnce();
    expect(hook.result.current.hasSavedCreds).toBe(false);
    expect(hook.result.current.service).toBe('lark');
  });
});
