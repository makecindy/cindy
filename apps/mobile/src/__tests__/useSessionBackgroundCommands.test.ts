// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { classifyBackgroundCommandsFailure } from '../session/backgroundCommands';
import { useSessionBackgroundCommands } from '../session/useSessionBackgroundCommands';

const session = { deviceId: 'device', sessionId: 'session', accountGeneration: 1, connectionEpoch: 3, enabled: true };
const bash = (taskId: string, extra: Record<string, unknown> = {}) => ({ taskId, taskType: 'local_bash', provider: 'claude-code', ...extra });
const two = { tasks: [bash('a', { title: 'npm run dev', backgroundCommandKind: 'service' }), bash('b')], pendingContinuations: 4 };
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const ids = (view: { result: { current: { commands: readonly { taskId: string }[] } } }) => view.result.current.commands.map(c => c.taskId);

describe('session background commands', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('lists commands after foreground work ends and removes an empty list after 15 seconds', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(two).mockResolvedValue({ tasks: [] });
    const view = renderHook((enabled: boolean) => useSessionBackgroundCommands({ ...session, enabled, invoke }), { initialProps: false });
    expect(invoke).not.toHaveBeenCalled();
    view.rerender(true);
    await advance(0);
    expect(view.result.current.commands).toEqual([
      { taskId: 'a', title: 'npm run dev', service: true },
      { taskId: 'b', service: false },
    ]);
    expect(invoke).toHaveBeenCalledWith('device', 'maker:session-background-tasks:list', ['session'], expect.objectContaining({ background: true }));
    view.rerender(true);
    await advance(14999);
    expect(invoke).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(ids(view)).toEqual([]);
    view.rerender(false);
    await advance(30000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('only lists Claude Code background commands, like the desktop panel, and keeps no computer paths', async () => {
    const invoke = vi.fn().mockResolvedValue({ tasks: [
      bash('cmd', { outputFile: '/private/tmp/cmd.output' }),
      bash('cmd'),
      { taskId: 'agent', taskType: 'local_agent' },
      bash('pi-cmd', { provider: 'pi' }),
      { title: 'no id', taskType: 'local_bash' },
    ] });
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, invoke }));
    await advance(0);
    expect(view.result.current.commands).toEqual([{ taskId: 'cmd', service: false }]);
  });

  it.each([['ACCESS_REVOKED', 'revoked'], ['CHANNEL_NOT_ALLOWED', 'unsupported']] as const)('stops polling on %s and reports %s', async (code, failure) => {
    const invoke = vi.fn().mockResolvedValueOnce(two).mockRejectedValue(new DeviceLinkError(code, code));
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, interactive: true, invoke }));
    await advance(0);
    expect(ids(view)).toEqual(['a', 'b']);
    await advance(5000);
    expect(view.result.current).toMatchObject({ commands: [], failure });
    await advance(60000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('reports an unreachable computer, backs off to 15 seconds and recovers on its own', async () => {
    const invoke = vi.fn().mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'offline')).mockResolvedValue(two);
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, interactive: true, invoke }));
    await advance(0);
    expect(view.result.current).toMatchObject({ commands: [], failure: 'unreachable' });
    await advance(14999);
    expect(invoke).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(view.result.current.failure).toBeNull();
    expect(ids(view)).toEqual(['a', 'b']);
  });

  it('polls every 5 seconds without the background flag while the panel is open, and refresh reads immediately', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(two).mockResolvedValueOnce({ tasks: [bash('b')] }).mockResolvedValue({ tasks: [] });
    const view = renderHook((interactive: boolean) => useSessionBackgroundCommands({ ...session, interactive, invoke }), { initialProps: true });
    await advance(0);
    expect(invoke.mock.calls[0][3].background).toBe(false);
    await advance(5000);
    expect(ids(view)).toEqual(['b']);
    let refreshed: unknown;
    await act(async () => { refreshed = await view.result.current.refresh(); });
    expect(refreshed).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(ids(view)).toEqual([]);
    view.rerender(false);
    await advance(0);
    expect(invoke.mock.calls.at(-1)![3].background).toBe(true);
  });

  it('resumes polling when a manual refresh succeeds after an old computer refused the channel', async () => {
    const invoke = vi.fn().mockRejectedValueOnce(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old'))
      .mockResolvedValue(two);
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, invoke }));
    await advance(0);
    expect(view.result.current.failure).toBe('unsupported');
    await advance(60000);
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { await view.result.current.refresh(); });
    expect(view.result.current.failure).toBeNull();
    await advance(15000);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('does not overlap reads or publish a late result after unmount', async () => {
    let finish!: (snapshot: typeof two) => void;
    const invoke = vi.fn().mockReturnValue(new Promise<typeof two>(resolve => { finish = resolve; }));
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, invoke }));
    await advance(45000);
    expect(invoke).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(invoke.mock.calls[0][3].preSend).toThrow();
    finish(two);
    await advance(30000);
    expect(ids(view)).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('ignores a previous session response even while the new one is mounted', async () => {
    let finish!: (snapshot: typeof two) => void;
    const invoke = vi.fn().mockReturnValueOnce(new Promise<typeof two>(resolve => { finish = resolve; }))
      .mockResolvedValue({ tasks: [bash('new')] });
    const view = renderHook((sessionId: string) => useSessionBackgroundCommands({ ...session, sessionId, invoke }), { initialProps: 'old' });
    view.rerender('new');
    await advance(0);
    expect(ids(view)).toEqual(['new']);
    finish(two);
    await advance(15000);
    expect(ids(view)).toEqual(['new']);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('recognizes serialized IPC error prefixes like [UNSUPPORTED_CAPABILITY] and [CHANNEL_NOT_ALLOWED]', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('[UNSUPPORTED_CAPABILITY] stopTask unavailable'));
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, invoke }));
    await advance(0);
    expect(view.result.current.failure).toBe('unsupported');
    await advance(60000);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps the previous session snapshot while reconnecting on a new connectionEpoch', async () => {
    let finishReconnect!: (snapshot: { tasks: ReturnType<typeof bash>[] }) => void;
    const invoke = vi.fn()
      .mockResolvedValueOnce(two)
      .mockReturnValueOnce(new Promise<{ tasks: ReturnType<typeof bash>[] }>(resolve => { finishReconnect = resolve; }));
    const view = renderHook(
      (connectionEpoch: number) => useSessionBackgroundCommands({ ...session, connectionEpoch, invoke }),
      { initialProps: 3 },
    );
    await advance(0);
    expect(ids(view)).toEqual(['a', 'b']);
    expect(view.result.current.hasSnapshot).toBe(true);

    view.rerender(4);
    expect(ids(view)).toEqual(['a', 'b']);
    expect(view.result.current.hasSnapshot).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);

    finishReconnect({ tasks: [bash('b')] });
    await advance(0);
    expect(ids(view)).toEqual(['b']);
  });

  it('cancels the scheduled poll when manual refresh is revoked and resumes polling on explicit recovery', async () => {
    const invoke = vi.fn()
      .mockResolvedValueOnce(two)
      .mockRejectedValueOnce(new DeviceLinkError('ACCESS_REVOKED', 'revoked'))
      .mockResolvedValueOnce({ tasks: [bash('a')] })
      .mockResolvedValue({ tasks: [bash('b')] });
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, interactive: true, invoke }));
    await advance(0);
    expect(ids(view)).toEqual(['a', 'b']);

    await act(async () => { await view.result.current.refresh(); });
    expect(view.result.current).toMatchObject({ commands: [], failure: 'revoked' });

    await advance(30000);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({ commands: [], failure: 'revoked' });

    await act(async () => { await view.result.current.refresh(); });
    expect(view.result.current.failure).toBeNull();
    expect(ids(view)).toEqual(['a']);

    await advance(5000);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(ids(view)).toEqual(['b']);
  });

  it('does not let a stale response re-arm or terminate polling after a newer result was accepted', async () => {
    let finishFirstPoll!: (snapshot: typeof two) => void;
    let rejectStaleRefresh!: (error: Error) => void;
    const invoke = vi.fn()
      .mockReturnValueOnce(new Promise<typeof two>(resolve => { finishFirstPoll = resolve; }))
      .mockRejectedValueOnce(new DeviceLinkError('ACCESS_REVOKED', 'revoked'))
      .mockReturnValueOnce(new Promise<typeof two>((_resolve, reject) => { rejectStaleRefresh = reject; }))
      .mockResolvedValue({ tasks: [bash('recovered')] });
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, interactive: true, invoke }));
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => { await view.result.current.refresh(); });
    expect(view.result.current.failure).toBe('revoked');

    finishFirstPoll(two);
    await advance(30000);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.result.current.failure).toBe('revoked');

    const staleRefresh = view.result.current.refresh();
    await act(async () => { await view.result.current.refresh(); });
    expect(view.result.current.failure).toBeNull();
    expect(ids(view)).toEqual(['recovered']);

    rejectStaleRefresh(new DeviceLinkError('ACCESS_REVOKED', 'late revoke'));
    await act(async () => { await staleRefresh; });
    expect(view.result.current.failure).toBeNull();
    await advance(5000);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it('resumes polling when a newer overlapping poll succeeds after an older refresh fails terminally', async () => {
    let rejectRefresh!: (error: Error) => void;
    let resolveOverlappingPoll!: (snapshot: { tasks: ReturnType<typeof bash>[] }) => void;
    const invoke = vi.fn()
      .mockResolvedValueOnce(two)
      .mockReturnValueOnce(new Promise<typeof two>((_resolve, reject) => { rejectRefresh = reject; }))
      .mockReturnValueOnce(new Promise<{ tasks: ReturnType<typeof bash>[] }>(resolve => { resolveOverlappingPoll = resolve; }))
      .mockResolvedValue({ tasks: [bash('b')] });
    const view = renderHook(() => useSessionBackgroundCommands({ ...session, interactive: true, invoke }));
    await advance(0);
    expect(ids(view)).toEqual(['a', 'b']);

    const olderRefresh = view.result.current.refresh();
    await advance(5000);
    expect(invoke).toHaveBeenCalledTimes(3);

    rejectRefresh(new DeviceLinkError('ACCESS_REVOKED', 'revoked'));
    await act(async () => { await olderRefresh; });
    expect(view.result.current.failure).toBe('revoked');

    resolveOverlappingPoll({ tasks: [bash('a')] });
    await advance(0);
    expect(view.result.current.failure).toBeNull();
    expect(ids(view)).toEqual(['a']);

    await advance(5000);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(ids(view)).toEqual(['b']);
  });

  it('prefers structured error codes over bracketed tokens in message bodies and ignores plain bracketed text', () => {
    expect(classifyBackgroundCommandsFailure(
      new DeviceLinkError('ACCESS_REVOKED', 'permission denied [CHANNEL_NOT_ALLOWED]'),
    )).toBe('revoked');
    expect(classifyBackgroundCommandsFailure({
      code: 'NOT_CONNECTED',
      message: 'peer offline [UNSUPPORTED_CAPABILITY]',
    })).toBe('unreachable');
    expect(classifyBackgroundCommandsFailure(
      new Error('Command failed with [UNSUPPORTED_CAPABILITY] in output'),
    )).toBe('unreachable');
    expect(classifyBackgroundCommandsFailure(
      new Error('detail: [ACCESS_REVOKED] in log'),
    )).toBe('unreachable');
    expect(classifyBackgroundCommandsFailure(
      new Error('[UNSUPPORTED_CAPABILITY] stopTask unavailable'),
    )).toBe('unsupported');
    expect(classifyBackgroundCommandsFailure(
      new Error("Error invoking remote method 'device-link:invoke': Error: [CHANNEL_NOT_ALLOWED] denied"),
    )).toBe('unsupported');
    expect(classifyBackgroundCommandsFailure({
      code: 'IPC_ERROR',
      message: '[IPC_ERROR] [ACCESS_REVOKED] revoked',
    })).toBe('revoked');
  });
});
