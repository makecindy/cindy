// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { useSessionBackgroundTasks } from '../session/useSessionBackgroundTasks';

const session = { deviceId: 'device', sessionId: 'session', accountGeneration: 1, connectionEpoch: 3, enabled: true };
const two = { tasks: [{ id: 'a' }, { id: 'b' }], pendingContinuations: 4 };
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('session background tasks', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('counts tasks after foreground work ends and removes an empty status after 15 seconds', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(two).mockResolvedValue({ tasks: [] });
    const view = renderHook((enabled: boolean) => useSessionBackgroundTasks({ ...session, enabled, invoke }), { initialProps: false });
    expect(invoke).not.toHaveBeenCalled();
    view.rerender(true);
    await advance(0);
    expect(view.result.current.count).toBe(2);
    expect(invoke).toHaveBeenCalledWith('device', 'maker:session-background-tasks:list', ['session'], expect.objectContaining({ background: true }));
    view.rerender(true);
    await advance(14999);
    expect(invoke).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.result.current.count).toBe(0);
    view.rerender(false);
    await advance(30000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each(['ACCESS_REVOKED', 'CHANNEL_NOT_ALLOWED'] as const)('stops polling on %s', async code => {
    const invoke = vi.fn().mockResolvedValueOnce(two).mockRejectedValue(new DeviceLinkError(code, code));
    const view = renderHook(() => useSessionBackgroundTasks({ ...session, invoke }));
    await advance(0);
    expect(view.result.current.count).toBe(2);
    await advance(60000);
    expect(view.result.current.count).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('does not overlap reads or publish a late result after unmount', async () => {
    let finish!: (snapshot: typeof two) => void;
    const invoke = vi.fn().mockReturnValue(new Promise<typeof two>(resolve => { finish = resolve; }));
    const view = renderHook(() => useSessionBackgroundTasks({ ...session, invoke }));
    await advance(45000);
    expect(invoke).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(invoke.mock.calls[0][3].preSend).toThrow();
    finish(two);
    await advance(30000);
    expect(view.result.current.count).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('ignores a previous session response even while the new one is mounted', async () => {
    let finish!: (snapshot: typeof two) => void;
    const invoke = vi.fn().mockReturnValueOnce(new Promise<typeof two>(resolve => { finish = resolve; }))
      .mockResolvedValue({ tasks: [{ id: 'new' }] });
    const view = renderHook((sessionId: string) => useSessionBackgroundTasks({ ...session, sessionId, invoke }), { initialProps: 'old' });
    view.rerender('new');
    await advance(0);
    expect(view.result.current.count).toBe(1);
    finish(two);
    await advance(15000);
    expect(view.result.current.count).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  describe('stalled commands', () => {
    const quiet = 5 * 60_000;
    const bash = (taskId: string) => ({ taskId, taskType: 'local_bash', backgroundCommandKind: 'work' });
    const host = (tasks: unknown[], ages: Record<string, number | Error>) => vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:session-background-tasks:list') return { tasks };
      if (channel === 'maker:agent-task:stop') return { ok: true };
      const age = ages[String(args[1])];
      if (age instanceof Error) throw age;
      return age === undefined ? { ok: false, reason: 'unavailable' } : { ok: true, ageMs: age };
    });
    const mount = (invoke: ReturnType<typeof host>) => renderHook(() => useSessionBackgroundTasks({ ...session, invoke: invoke as never }));

    it.each([
      ['silent for five minutes', [bash('a')], { a: quiet }, 1],
      ['still printing', [bash('a')], { a: quiet - 1 }, 0],
      ['one of two still printing', [bash('a'), bash('b')], { a: quiet, b: 0 }, 0],
      ['a silent service beside it', [bash('a'), { ...bash('s'), backgroundCommandKind: 'service' }], { a: quiet, s: quiet }, 1],
      ['only a silent service', [{ ...bash('s'), backgroundCommandKind: 'service' }], { s: quiet }, 0],
      ['a subagent still working', [bash('a'), { taskId: 'g', taskType: 'local_agent' }], { a: quiet }, 0],
      ['output unavailable', [bash('a')], {}, 0],
      ['an older computer without output reads', [bash('a')], { a: new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old') }, 0],
    ] as const)('%s', async (_label, tasks, ages, stalled) => {
      const view = mount(host([...tasks], ages));
      await advance(0);
      expect(view.result.current).toMatchObject({ count: tasks.length, stalledCount: stalled });
    });

    it('stops only the stalled commands and updates the status at once', async () => {
      const invoke = host([bash('a'), { ...bash('s'), backgroundCommandKind: 'service' }], { a: quiet });
      const view = mount(invoke);
      await advance(0);
      await act(async () => { await view.result.current.stopStalled(); });
      const stops = invoke.mock.calls.filter(([, channel]) => channel === 'maker:agent-task:stop');
      expect(stops.map(([, , args]) => args)).toEqual([['session', 'a']]);
      expect(view.result.current).toMatchObject({ count: 1, stalledCount: 0 });
    });

    it('still stops the other commands when one stop fails, then reports the failure', async () => {
      const invoke = host([bash('a'), bash('b')], { a: quiet, b: quiet });
      const view = mount(invoke);
      await advance(0);
      invoke.mockRejectedValueOnce(new Error('already ended'));
      let failure: unknown;
      await act(async () => { await view.result.current.stopStalled().catch(error => { failure = error; }); });
      expect(failure).toEqual(new Error('already ended'));
      const stops = invoke.mock.calls.filter(([, channel]) => channel === 'maker:agent-task:stop');
      expect(stops.map(([, , args]) => args[1])).toEqual(['a', 'b']);
      expect(view.result.current).toMatchObject({ count: 1, stalledCount: 1 });
    });

    it('ignores a poll that started before the stop and keeps polling', async () => {
      const tasks = [bash('a')];
      const invoke = host(tasks, { a: quiet });
      const view = mount(invoke);
      await advance(0);
      let finishTail!: (tail: { ok: true; ageMs: number }) => void;
      invoke.mockResolvedValueOnce({ tasks: [...tasks] })
        .mockReturnValueOnce(new Promise(resolve => { finishTail = resolve; }));
      await advance(15_000);
      await act(async () => { await view.result.current.stopStalled(); });
      tasks.length = 0;
      await act(async () => { finishTail({ ok: true, ageMs: quiet }); });
      expect(view.result.current).toMatchObject({ count: 0, stalledCount: 0 });
      const lists = () => invoke.mock.calls.filter(([, channel]) => channel === 'maker:session-background-tasks:list').length;
      expect(lists()).toBe(2);
      await advance(15_000);
      expect(lists()).toBe(3);
    });

    it('keeps the stalled status and reports the error when the stop fails', async () => {
      const invoke = host([bash('a')], { a: quiet });
      const view = mount(invoke);
      await advance(0);
      invoke.mockRejectedValueOnce(new Error('offline'));
      await expect(view.result.current.stopStalled()).rejects.toThrow('offline');
      expect(view.result.current).toMatchObject({ count: 1, stalledCount: 1 });
    });
  });
});
