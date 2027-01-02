// @vitest-environment jsdom
import { useCallback } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { textComposerDocument } from '@/session/composerDocument';
import { useForkRecovery } from '@/session/useForkRecovery';

const { alert, storage } = vi.hoisted(() => ({ alert: vi.fn(), storage: new Map<string, string>() }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => storage.get(key) ?? null,
  setItem: async (key: string, value: string) => { storage.set(key, value); },
  removeItem: async (key: string) => { storage.delete(key); },
} }));
vi.mock('react-native', () => ({ Alert: { alert } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: (error: unknown) => String(error) }));
vi.mock('@/i18n', () => ({ i18n: { exists: () => true, t: (key: string) => key } }));

const capabilities = vi.fn();
const requestFork = vi.fn();
const legacyFork = vi.fn();
const complete = vi.fn();
const picker = vi.fn();
const onError = vi.fn();
function input(scope = 'owner/device/source/generation') {
  return { scope, sessionId: 'source', maker: { getForkCapabilities: capabilities, requestFork, fork: legacyFork } as unknown as MobileMakerTransport,
    storageScope: 'device/source',
    setPickerOpen: picker, onBusy: vi.fn(), onError, onComplete: complete };
}
const press = async (key: string) => {
  const buttons = alert.mock.calls.at(-1)?.[2] as Array<{ text: string; onPress?: () => void }>;
  await act(async () => { buttons.find(button => button.text === key)!.onPress!(); });
};

describe('phone fork recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks(); requestFork.mockReset();
    storage.clear();
    capabilities.mockResolvedValue({ forkRequestVersion: 1, historyHandoff: true });
  });
  it.each(['failed', 'not-sent'])('forgets a confirmed %s request before cancellation and starts fresh', async state => {
    requestFork.mockResolvedValueOnce({ state }).mockResolvedValueOnce({ state: 'complete', session: { id: 'fresh' } });
    const first = renderHook(() => useForkRecovery(input()));
    await act(async () => first.result.current.run('anchor'));
    const initial = requestFork.mock.calls[0]![0];
    expect(storage.size).toBe(0);
    first.unmount();
    const reopened = renderHook(() => useForkRecovery(input()));
    await act(async () => reopened.result.current.run('anchor'));
    expect(requestFork.mock.calls[1]![0].requestId).not.toBe(initial.requestId);
    expect(complete).toHaveBeenCalledWith({ id: 'fresh' }, undefined, undefined);
  });
  it.each([false, true])('shows business errors without a recovery alert (v1=%s)', async modern => {
    capabilities.mockResolvedValue(modern ? { forkRequestVersion: 1, historyHandoff: true } : {});
    const error = new Error('[SOURCE_NEVER_RAN] task has never run');
    (modern ? requestFork : legacyFork).mockRejectedValueOnce(error);
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    expect(onError).toHaveBeenCalledWith(error.toString());
    expect(alert).not.toHaveBeenCalled();
    expect(requestFork).toHaveBeenCalledTimes(modern ? 1 : 0);
  });
  it.each(['legacy', 'request', 'receipt'])('explains that Cindy is closed on the Agent computer and keeps the choices (%s)', async (path) => {
    const error = new Error('[PRECONDITION_FAILED] [REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_CODE_APP_NOT_RUNNING] The native history is unavailable');
    if (path === 'legacy') { capabilities.mockResolvedValue({}); legacyFork.mockRejectedValueOnce(error); }
    else if (path === 'request') requestFork.mockRejectedValue(error);
    else requestFork.mockResolvedValueOnce({ state: 'failed', failure: error });
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    expect(alert).toHaveBeenCalledOnce();
    expect(alert.mock.calls[0]!.slice(0, 2)).toEqual(['session.forkRecovery.unavailableTitle', 'deviceLink.remoteError.agentAppNotRunning']);
    expect(alert.mock.calls[0]![2].map((button: { text: string }) => button.text)).toEqual([
      'session.screen.forkCancel', 'session.forkRecovery.retry', path === 'legacy' ? 'session.forkRecovery.update' : 'session.forkRecovery.choose',
    ]);
    expect(onError).not.toHaveBeenCalled();
  });
  it('preserves localized input-projection errors on a legacy host', async () => {
    capabilities.mockResolvedValue({});
    const { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } = await import('@cindy/maker-shared/agent-input-projection');
    legacyFork.mockRejectedValueOnce(new Error(CODEX_RESUME_NOT_READY_WIRE_MESSAGE));
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    expect(onError).toHaveBeenCalledWith('message.queue.codexResumeNotReady');
    expect(alert).not.toHaveBeenCalled();
  });
  it.each(['PERMISSION_DENIED', 'NOT_FOUND', 'INVALID_PARAMS'])('does not query after an explicit %s rejection', async code => {
    const error = new Error(`[${code}] rejected`);
    requestFork.mockRejectedValue(error);
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    expect(requestFork).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error.toString());
    expect(alert).not.toHaveBeenCalled();
    if (code === 'PERMISSION_DENIED') {
      expect(storage.size).toBe(1);
      expect(JSON.parse([...storage.values()][0]!).action).toBe('status');
    } else {
      expect(storage.size).toBe(0);
    }
  });
  it('shows localized Codex preparation error on v1 and releases the request for native retry', async () => {
    const { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } = await import('@cindy/maker-shared/agent-input-projection');
    requestFork
      .mockRejectedValueOnce(new Error(`[CODEX_FORK_STATE_UNAVAILABLE] ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'retried-native' }, outcome: 'native' });
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    expect(onError).toHaveBeenCalledWith('message.queue.codexResumeNotReady');
    expect(alert).not.toHaveBeenCalled();
    expect(storage.size).toBe(0);
    await act(async () => result.current.run('anchor'));
    expect(requestFork.mock.calls[1]![0].action).toBe('create');
    expect(requestFork.mock.calls[1]![0].requestId).not.toBe(requestFork.mock.calls[0]![0].requestId);
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'retried-native' }, undefined, 'native');
  });
  it('clears saved status when the completed child was deleted (NOT_FOUND) so the next tap forks fresh', async () => {
    requestFork
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockRejectedValueOnce(new Error('[NOT_FOUND] Fork result is unavailable'))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'recreated' }, outcome: 'native' });
    const first = renderHook(() => useForkRecovery(input()));
    await act(async () => first.result.current.run('anchor'));
    const initialId = requestFork.mock.calls[0]![0].requestId;
    first.unmount();
    const reopened = renderHook(() => useForkRecovery(input()));
    await act(async () => reopened.result.current.run('anchor'));
    expect(requestFork.mock.calls[1]![0]).toMatchObject({ requestId: initialId, action: 'status' });
    expect(storage.size).toBe(0);
    expect(onError).toHaveBeenCalledWith('Error: [NOT_FOUND] Fork result is unavailable');
    await act(async () => reopened.result.current.run('anchor'));
    expect(requestFork.mock.calls[2]![0].action).toBe('create');
    expect(requestFork.mock.calls[2]![0].requestId).not.toBe(initialId);
    expect(requestFork.mock.calls[2]![0].target).toBeUndefined();
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'recreated' }, undefined, 'native');
  });
  it('keeps the returned API and downstream onForkMessage callback stable across streaming rerenders', async () => {
    const firstError = vi.fn();
    const latestError = vi.fn();
    const { result, rerender } = renderHook(
      ({ onErr }: { tick: number; onErr: (message: string) => void }) => {
        const forkRecovery = useForkRecovery({ ...input(), onError: onErr });
        const performForkAtMessage = useCallback(async (clientId: string) => {
          await forkRecovery.run(clientId);
        }, [forkRecovery]);
        const onForkMessage = useCallback((clientId: string) => {
          void performForkAtMessage(clientId);
        }, [performForkAtMessage]);
        return { forkRecovery, onForkMessage };
      },
      { initialProps: { tick: 0, onErr: firstError } },
    );
    const initialRecovery = result.current.forkRecovery;
    const initialOnForkMessage = result.current.onForkMessage;
    rerender({ tick: 1, onErr: latestError });
    rerender({ tick: 2, onErr: latestError });
    expect(result.current.forkRecovery).toBe(initialRecovery);
    expect(result.current.forkRecovery.run).toBe(initialRecovery.run);
    expect(result.current.forkRecovery.pick).toBe(initialRecovery.pick);
    expect(result.current.forkRecovery.pickerClosed).toBe(initialRecovery.pickerClosed);
    expect(result.current.onForkMessage).toBe(initialOnForkMessage);
    requestFork.mockRejectedValueOnce(new Error('[SOURCE_NEVER_RAN] never ran'));
    await act(async () => result.current.forkRecovery.run('anchor'));
    expect(latestError).toHaveBeenCalledTimes(1);
    expect(firstError).not.toHaveBeenCalled();
  });
  it('keeps an uncertain request but shows a denied lookup instead of inviting repeated queries', async () => {
    requestFork.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] lost reply'))
      .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] status denied'));
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    expect(storage.size).toBe(1);
    expect(onError).toHaveBeenCalledWith('Error: [PERMISSION_DENIED] status denied');
    expect(alert).not.toHaveBeenCalled();
  });
  it('retains a refused handoff until status confirms failure, then ordinary retry is native', async () => {
    requestFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'))
      .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] target refused'))
      .mockResolvedValueOnce({ state: 'failed' }).mockResolvedValueOnce({ state: 'complete', session: { id: 'native' } });
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    await press('session.forkRecovery.choose');
    const target = { agentKind: 'pi' as const, model: 'chosen', providerId: null, agentDeviceId: null };
    act(() => { result.current.pick(target); result.current.pickerClosed(); });
    await press('session.forkRecovery.continue');
    expect(storage.size).toBe(1);
    expect(onError).toHaveBeenCalledWith('Error: [PERMISSION_DENIED] target refused');
    await act(async () => result.current.run('anchor'));
    await press('session.forkRecovery.retry');
    expect(requestFork.mock.calls[2]![0]).toEqual({ ...requestFork.mock.calls[1]![0], action: 'status' });
    expect(requestFork.mock.calls[3]![0].target).toBeUndefined();
    expect(requestFork.mock.calls[3]![0].requestId).not.toBe(requestFork.mock.calls[1]![0].requestId);
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'native' }, undefined, undefined);
  });
  it('finds a lost reply through status with the same request ID', async () => {
    requestFork.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ state: 'complete', session: { id: 'child' }, outcome: 'native' });
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    const [create, lookup] = requestFork.mock.calls.map(call => call[0]);
    expect(lookup).toEqual({ ...create, action: 'status' });
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'child' }, undefined, 'native');
    expect(legacyFork).not.toHaveBeenCalled();
  });
  it('shows a direct provider picker after an offline native history, then confirms the handoff', async () => {
    requestFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'handoff' }, outcome: 'history-handoff' });
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    await press('session.forkRecovery.choose');
    expect(picker).toHaveBeenCalledWith(true);
    const target = { agentKind: 'pi' as const, model: 'chosen', providerId: 'provider', agentDeviceId: null };
    act(() => { expect(result.current.pick(target)).toBe(true); });
    expect(requestFork).toHaveBeenCalledTimes(1);
    act(() => result.current.pickerClosed());
    await press('session.forkRecovery.continue');
    expect(requestFork.mock.calls[1]![0].target).toEqual(target);
    expect(requestFork.mock.calls[1]![0].requestId).not.toBe(requestFork.mock.calls[0]![0].requestId);
    expect(complete).toHaveBeenCalledWith({ id: 'handoff' }, undefined, 'history-handoff');
  });
  it('returns to a native fork after cancelling a definitively failed handoff', async () => {
    requestFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'))
      .mockResolvedValueOnce({ state: 'failed' })
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'native' }, outcome: 'native' });
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    await press('session.forkRecovery.choose');
    const target = { agentKind: 'pi' as const, model: 'chosen', providerId: null, agentDeviceId: null };
    act(() => { result.current.pick(target); result.current.pickerClosed(); });
    await press('session.forkRecovery.continue');
    expect(storage.size).toBe(0);
    await act(async () => result.current.run('anchor'));
    expect(requestFork.mock.calls[1]![0].target).toEqual(target);
    expect(requestFork.mock.calls[2]![0].target).toBeUndefined();
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'native' }, undefined, 'native');
  });
  it('checks an unknown result without replaying the native write', async () => {
    requestFork.mockResolvedValueOnce({ state: 'unknown' }).mockResolvedValueOnce({ state: 'complete', session: { id: 'found' }, outcome: 'native' });
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    await press('session.forkRecovery.check');
    expect(requestFork.mock.calls[1]![0]).toEqual({ ...requestFork.mock.calls[0]![0], action: 'status' });
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it('keeps the request ID after reopening the source task', async () => {
    requestFork.mockResolvedValueOnce({ state: 'unknown' }).mockResolvedValueOnce({ state: 'complete', session: { id: 'found' } });
    const first = renderHook(() => useForkRecovery(input()));
    await act(async () => first.result.current.run('anchor'));
    const initial = requestFork.mock.calls[0]![0];
    first.unmount();
    const reopened = renderHook(() => useForkRecovery(input()));
    await act(async () => reopened.result.current.run('anchor'));
    expect(requestFork.mock.calls[1]![0].requestId).toBe(initial.requestId);
    expect(requestFork.mock.calls[1]![0].action).toBe('status');
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'found' }, undefined, undefined);
  });
  it('does not replace an uncertain v1 request with a legacy native fork after a host downgrade', async () => {
    capabilities.mockResolvedValueOnce({ forkRequestVersion: 1 }).mockResolvedValueOnce({});
    requestFork.mockResolvedValueOnce({ state: 'unknown' });
    const first = renderHook(() => useForkRecovery(input()));
    await act(async () => first.result.current.run('anchor'));
    first.unmount();
    const reopened = renderHook(() => useForkRecovery(input()));
    await act(async () => reopened.result.current.run('anchor'));
    expect(legacyFork).not.toHaveBeenCalled();
    expect(storage.size).toBe(1);
    expect(onError).toHaveBeenCalledWith('session.forkRecovery.update');
  });
  it('keeps old-host choices explicit and never sends an ignored target', async () => {
    capabilities.mockRejectedValue(new Error('[INVALID_PARAMS] old host'));
    legacyFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'));
    const { result } = renderHook(() => useForkRecovery(input()));
    await act(async () => result.current.run('anchor'));
    await press('session.forkRecovery.update');
    expect(onError).toHaveBeenCalledWith('session.forkRecovery.update');
    expect(requestFork).not.toHaveBeenCalled(); expect(picker).not.toHaveBeenCalled();
  });
  it.each(['owner/other-device/source', 'owner/device/other-source', 'owner/device/source/new-generation'])('discards a late result after scope changes to %s', async scope => {
    let finish!: (value: unknown) => void;
    requestFork.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { result, rerender } = renderHook(({ scope }) => useForkRecovery(input(scope)), { initialProps: { scope: 'original' } });
    let running!: Promise<void>;
    await act(async () => { running = result.current.run('anchor'); });
    rerender({ scope });
    await act(async () => { finish({ state: 'complete', session: { id: 'stale' } }); await running; });
    expect(complete).not.toHaveBeenCalled(); expect(alert).not.toHaveBeenCalled();
  });
  it.each(['provider-changed', 'history-cleared'])('releases the busy action after %s without handling the stale reply', async scope => {
    let finish!: (value: unknown) => void;
    requestFork.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ state: 'complete', session: { id: 'found' } });
    const source = input();
    const { result, rerender } = renderHook(useForkRecovery, { initialProps: source });
    let running!: Promise<void>;
    await act(async () => { running = result.current.run('anchor'); });
    const initial = requestFork.mock.calls[0]![0];
    expect(source.onBusy).toHaveBeenLastCalledWith('anchor');
    rerender({ ...source, scope });
    expect(source.onBusy).toHaveBeenLastCalledWith(null);
    await act(async () => { finish({ state: 'complete', session: { id: 'late' } }); await running; });
    expect(complete).not.toHaveBeenCalled();
    expect(storage.size).toBe(1);
    const next = scope === 'history-cleared' ? 'new-anchor' : 'anchor';
    await act(async () => result.current.run(next));
    const retry = requestFork.mock.calls[1]![0];
    if (next === 'anchor') expect(retry).toEqual({ ...initial, action: 'status' });
    else {
      expect(retry).toMatchObject({ action: 'create', messageClientId: next });
      expect(retry.requestId).not.toBe(initial.requestId);
    }
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'found' }, undefined, undefined);
  });

  it('keeps a new check in charge when the original provider returns before the old reply', async () => {
    let finish!: (value: unknown) => void;
    let checked!: (value: unknown) => void;
    requestFork.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { checked = resolve; }));
    const source = input();
    const { result, rerender } = renderHook(useForkRecovery, { initialProps: source });
    const before = { text: 'before', document: textComposerDocument('before'), quotes: [] };
    const now = { text: 'now', document: textComposerDocument('now'), quotes: [] };
    let original!: Promise<void>;
    let checking!: Promise<void>;
    await act(async () => { original = result.current.run('anchor', before); });
    rerender({ ...source, scope: 'another-provider' });
    rerender(source);
    await act(async () => { checking = result.current.run('anchor', now); });
    await act(async () => { finish({ state: 'complete', session: { id: 'late' } }); await original; });
    expect(complete).not.toHaveBeenCalled();
    expect(storage.size).toBe(1);
    expect(source.onBusy).toHaveBeenLastCalledWith('anchor');
    expect(requestFork.mock.calls[1]![0]).toEqual({ ...requestFork.mock.calls[0]![0], action: 'status' });
    await act(async () => { checked({ state: 'complete', session: { id: 'found' } }); await checking; });
    expect(source.onBusy).toHaveBeenLastCalledWith(null);
    expect(complete).toHaveBeenCalledExactlyOnceWith({ id: 'found' }, now, undefined);
  });

  it('closes the old provider picker and rejects its selection after a change and return', async () => {
    requestFork.mockRejectedValueOnce(new Error('[REMOTE_AGENT_UNAVAILABLE] offline'));
    const source = input();
    const { result, rerender } = renderHook(useForkRecovery, { initialProps: source });
    await act(async () => result.current.run('anchor'));
    await press('session.forkRecovery.choose');
    expect(picker).toHaveBeenLastCalledWith(true);
    rerender({ ...source, scope: 'another-provider' });
    expect(picker).toHaveBeenLastCalledWith(false);
    rerender(source);
    expect(result.current.pick({ agentKind: 'pi', model: 'stale', providerId: null, agentDeviceId: null })).toBe(false);
    expect(requestFork).toHaveBeenCalledOnce();
  });

  it('coalesces a duplicate tap and suppresses navigation after leaving the page', async () => {
    let finish!: (value: unknown) => void;
    requestFork.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { result, unmount } = renderHook(() => useForkRecovery(input()));
    let running!: Promise<void>;
    await act(async () => { running = result.current.run('anchor'); await result.current.run('anchor'); });
    expect(requestFork).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => { finish({ state: 'complete', session: { id: 'stale' } }); await running; });
    expect(complete).not.toHaveBeenCalled();
  });
});
