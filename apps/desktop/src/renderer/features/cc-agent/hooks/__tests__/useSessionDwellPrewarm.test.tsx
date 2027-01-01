// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transportMocks = vi.hoisted(() => ({
  prewarmSessionFor: vi.fn(async (_sessionId: string, _createOpts: unknown) => ({ accepted: true })),
}));

vi.mock('@/lib/makerTransport', () => ({
  prewarmSessionFor: transportMocks.prewarmSessionFor,
  isRemoteSession: vi.fn(() => false),
  isRemoteSessionSticky: vi.fn(() => false),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
  getUserPromptRevision: () => undefined,
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { createAgentPrewarmer } from '../../../../../main/maker-ipc/agentPrewarm';
import { AGENT_PREWARM_DWELL_DELAY_MS } from '../../../../../shared/agentPrewarmPolicy';
import {
  isSessionDwellPrewarmEligible,
  useSessionDwellPrewarm,
  type SessionDwellPrewarmParams,
} from '../useSessionDwellPrewarm';

const GIB = 1024 * 1024 * 1024;
let nativeWindowHiddenListener: ((hidden: boolean) => void) | undefined;
let originalElectronAPI: typeof window.electronAPI | undefined;

function advancePostPaint(ms: number) {
  vi.advanceTimersToNextFrame();
  vi.advanceTimersByTime(ms);
}

function makeSession(patch: Partial<NonNullable<SessionDwellPrewarmParams['session']>> = {}) {
  return {
    id: 'session-1',
    status: 'active' as const,
    source: 'desktop' as const,
    workingDir: '/repo/app',
    model: 'claude-sonnet-4-6',
    effort: 'high' as const,
    permissionMode: 'auto' as const,
    remoteHostId: null,
    agentDeviceId: null,
    deviceLinkDeviceId: undefined,
    orcaRole: null,
    ...patch,
  };
}

function makeParams(
  patch: Partial<SessionDwellPrewarmParams> = {},
  sessionPatch: Partial<NonNullable<SessionDwellPrewarmParams['session']>> = {},
): SessionDwellPrewarmParams {
  const session = patch.session === undefined ? makeSession(sessionPatch) : patch.session;
  return {
    sessionId: session?.id ?? 'session-1',
    session,
    remoteDeviceId: undefined,
    viewVisible: true,
    paneFocused: true,
    readOnly: false,
    cindyMakeInputLocked: false,
    worktreePreparing: false,
    awaitingCreation: false,
    ...patch,
  };
}

function setDocumentVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

describe('useSessionDwellPrewarm', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    transportMocks.prewarmSessionFor.mockClear();
    setDocumentVisibility('visible');
    originalElectronAPI = window.electronAPI;
    nativeWindowHiddenListener = undefined;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ...(originalElectronAPI ?? {}),
        onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
          nativeWindowHiddenListener = listener;
          return () => {
            if (nativeWindowHiddenListener === listener) nativeWindowHiddenListener = undefined;
          };
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    setDocumentVisibility('visible');
    nativeWindowHiddenListener = undefined;
    if (originalElectronAPI === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: originalElectronAPI,
      });
    }
    vi.useRealTimers();
  });

  it('prewarms an idle local session after post-paint 300ms dwell and not before', () => {
    const prewarm = vi.fn();
    renderHook(() => useSessionDwellPrewarm(makeParams({ prewarm })));

    act(() => {
      advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS - 1);
    });
    expect(prewarm).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(prewarm).toHaveBeenCalledWith(
      'session-1',
      'claude-sonnet-4-6',
      'high',
      'auto',
      '/repo/app',
    );
  });

  it('cancels intermediate timers when scanning rapidly across sidebar sessions', () => {
    const prewarm = vi.fn();
    const { rerender } = renderHook(
      ({ props }: { props: SessionDwellPrewarmParams }) => useSessionDwellPrewarm(props),
      { initialProps: { props: makeParams({ prewarm }, { id: 'a' }) } },
    );

    act(() => advancePostPaint(120));
    rerender({ props: makeParams({ prewarm }, { id: 'b' }) });
    act(() => advancePostPaint(150));
    rerender({ props: makeParams({ prewarm }, { id: 'c' }) });
    act(() => advancePostPaint(200));
    rerender({ props: makeParams({ prewarm }, { id: 'd' }) });
    act(() => advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS));

    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(prewarm.mock.calls[0]?.[0]).toBe('d');
  });

  it('does not reset the dwell timer or double-fire when session object refreshes with same fields', () => {
    const prewarm = vi.fn();
    const { rerender } = renderHook(
      ({ props }: { props: SessionDwellPrewarmParams }) => useSessionDwellPrewarm(props),
      { initialProps: { props: makeParams({ prewarm }) } },
    );

    act(() => advancePostPaint(180));
    rerender({ props: makeParams({ prewarm }) });
    act(() => vi.advanceTimersByTime(120));
    expect(prewarm).toHaveBeenCalledTimes(1);

    rerender({ props: makeParams({ prewarm }) });
    act(() => advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS));
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it('re-arms prewarm when model, effort, or permissionMode changes on the open session', () => {
    const prewarm = vi.fn();
    const { rerender } = renderHook(
      ({ props }: { props: SessionDwellPrewarmParams }) => useSessionDwellPrewarm(props),
      { initialProps: { props: makeParams({ prewarm }) } },
    );
    act(() => advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS));
    expect(prewarm).toHaveBeenCalledTimes(1);

    rerender({ props: makeParams({ prewarm }, { model: 'claude-opus-4-7' }) });
    act(() => advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS));
    expect(prewarm).toHaveBeenCalledTimes(2);
    expect(prewarm.mock.calls[1]?.[1]).toBe('claude-opus-4-7');
  });

  it('respects viewVisible and split-pane focus transitions', () => {
    const prewarm = vi.fn();
    const { rerender } = renderHook(
      ({ props }: { props: SessionDwellPrewarmParams }) => useSessionDwellPrewarm(props),
      { initialProps: { props: makeParams({ prewarm, viewVisible: false, paneFocused: true }) } },
    );
    act(() => advancePostPaint(1_000));
    expect(prewarm).not.toHaveBeenCalled();

    rerender({ props: makeParams({ prewarm, viewVisible: true, paneFocused: false }) });
    act(() => advancePostPaint(1_000));
    expect(prewarm).not.toHaveBeenCalled();

    rerender({ props: makeParams({ prewarm, viewVisible: true, paneFocused: true }) });
    act(() => advancePostPaint(150));
    rerender({ props: makeParams({ prewarm, viewVisible: true, paneFocused: false }) });
    act(() => advancePostPaint(500));
    expect(prewarm).not.toHaveBeenCalled();

    rerender({ props: makeParams({ prewarm, viewVisible: true, paneFocused: true }) });
    act(() => advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS));
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it('defers dwell prewarm while window is hidden and arms on visibility restore', async () => {
    const prewarm = vi.fn();
    setDocumentVisibility('hidden');
    renderHook(() => useSessionDwellPrewarm(makeParams({ prewarm })));

    act(() => advancePostPaint(1_000));
    expect(prewarm).not.toHaveBeenCalled();

    await act(async () => {
      setDocumentVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    act(() => advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS - 1));
    expect(prewarm).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it('cancels dwell prewarm when the native window hides and waits again after restore', async () => {
    const prewarm = vi.fn();
    renderHook(() => useSessionDwellPrewarm(makeParams({ prewarm })));

    act(() => advancePostPaint(150));
    await act(async () => {
      nativeWindowHiddenListener?.(true);
      await Promise.resolve();
    });
    act(() => vi.advanceTimersByTime(1_000));
    expect(prewarm).not.toHaveBeenCalled();

    await act(async () => {
      nativeWindowHiddenListener?.(false);
      await Promise.resolve();
    });
    act(() => advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS - 1));
    expect(prewarm).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it('cancels pending dwell prewarm on unmount', () => {
    const prewarm = vi.fn();
    const { unmount } = renderHook(() => useSessionDwellPrewarm(makeParams({ prewarm })));

    act(() => vi.advanceTimersByTime(200));
    unmount();
    act(() => vi.advanceTimersByTime(500));
    expect(prewarm).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'desktop task', sessionPatch: { source: 'desktop' as const } },
    { label: 'plugin task', sessionPatch: { source: 'plugin' as const } },
    { label: 'side-chat task', sessionPatch: { source: 'side-chat' as const } },
    { label: 'legacy task without source', sessionPatch: { source: undefined } },
    { label: 'Orca lead task', sessionPatch: { orcaRole: 'lead' as const } },
  ])('treats $label as dwell-prewarm eligible', ({ sessionPatch }) => {
    expect(isSessionDwellPrewarmEligible(makeParams({}, sessionPatch))).toBe(true);
  });

  it.each([
    { label: 'remote device session', paramsPatch: { remoteDeviceId: 'peer-mac' }, sessionPatch: {} },
    { label: 'device-link session', paramsPatch: {}, sessionPatch: { deviceLinkDeviceId: 'peer-mac' } },
    { label: 'SSH remote session', paramsPatch: {}, sessionPatch: { remoteHostId: 'ssh-prod' } },
    { label: 'remote agent device', paramsPatch: {}, sessionPatch: { agentDeviceId: 'win-box' } },
    { label: 'readOnly view', paramsPatch: { readOnly: true }, sessionPatch: {} },
    { label: 'Cindy Make input locked', paramsPatch: { cindyMakeInputLocked: true }, sessionPatch: {} },
    { label: 'worktree preparing', paramsPatch: { worktreePreparing: true }, sessionPatch: {} },
    { label: 'awaiting creation', paramsPatch: { awaitingCreation: true }, sessionPatch: {} },
    { label: 'archived session', paramsPatch: {}, sessionPatch: { status: 'archived' as const } },
    { label: 'deleted session', paramsPatch: {}, sessionPatch: { status: 'deleted' as const } },
    { label: 'missing workingDir', paramsPatch: {}, sessionPatch: { workingDir: null } },
    { label: 'Orca worker', paramsPatch: {}, sessionPatch: { orcaRole: 'worker' as const } },
    { label: 'bot session', paramsPatch: {}, sessionPatch: { source: 'bot' as const } },
    { label: 'scheduler session', paramsPatch: {}, sessionPatch: { source: 'scheduler' as const } },
    { label: 'review session', paramsPatch: {}, sessionPatch: { source: 'review' as const } },
    { label: 'plugin-page session', paramsPatch: {}, sessionPatch: { source: 'plugin-page' as const } },
    { label: 'feishu IM session', paramsPatch: {}, sessionPatch: { source: 'feishu' as const } },
    { label: 'shared session', paramsPatch: {}, sessionPatch: { source: 'shared' as const } },
    { label: 'cindy-make session', paramsPatch: {}, sessionPatch: { source: 'cindy-make' as const } },
    { label: 'mismatched session snapshot during navigation', paramsPatch: { sessionId: 'other-id' }, sessionPatch: {} },
    { label: 'null session', paramsPatch: { session: null }, sessionPatch: {} },
  ])('skips dwell prewarm for $label', ({ paramsPatch, sessionPatch }) => {
    const prewarm = vi.fn();
    renderHook(() => useSessionDwellPrewarm(makeParams({ ...paramsPatch, prewarm }, sessionPatch)));
    act(() => vi.advanceTimersByTime(1_000));
    expect(prewarm).not.toHaveBeenCalled();
  });

  it('integrates dwell hook, store throttle, and dynamic warm pool across 16 GiB vs 32 GiB hosts', async () => {
    const runScenario = async (totalMemBytes: number, prefix: string) => {
      const started: string[] = [];
      const evicted: string[] = [];
      const live = new Set<string>();
      const prewarmer = createAgentPrewarmer(
        {
          start: async (id) => {
            started.push(id);
            live.add(id);
            return true;
          },
          isLive: (id) => live.has(id),
          closeIfUnused: async (id, stillUnused) => {
            if (!stillUnused()) return;
            evicted.push(id);
            live.delete(id);
          },
          setTimer: (fn, ms) => setTimeout(fn, ms),
          clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
          log: { info: vi.fn(), warn: vi.fn() },
        },
        { totalMemBytes, idleMs: 10 * 60_000 },
      );

      transportMocks.prewarmSessionFor.mockImplementation(async (sessionId, createOpts) => {
        await prewarmer.request(sessionId, createOpts);
        return { accepted: true };
      });

      const idA = `${prefix}-a`;
      const idB = `${prefix}-b`;
      const idC = `${prefix}-c`;
      const { rerender, unmount } = renderHook(
        ({ id }: { id: string }) =>
          useSessionDwellPrewarm(makeParams({}, { id })),
        { initialProps: { id: idA } },
      );

      await act(async () => {
        advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS);
        await Promise.resolve();
      });
      makerChatStore.prewarmSession(idA, 'claude-sonnet-4-6', 'high', 'auto', '/repo/app');
      expect(started).toEqual([idA]);

      rerender({ id: idB });
      await act(async () => {
        advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS);
        await Promise.resolve();
      });

      rerender({ id: idC });
      await act(async () => {
        advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS);
        await Promise.resolve();
      });

      rerender({ id: idA });
      await act(async () => {
        advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS);
        await Promise.resolve();
      });

      const snapshot = {
        maxWarm: prewarmer.maxWarm(),
        started: [...started],
        evicted: [...evicted],
        warm: prewarmer.warmSessionIds(),
      };
      prewarmer.reset();
      unmount();
      return snapshot;
    };

    const lowMem = await runScenario(16 * GIB, 'm16');
    expect(lowMem.maxWarm).toBe(2);
    expect(lowMem.evicted).toEqual(['m16-a', 'm16-b']);
    expect(lowMem.started).toEqual(['m16-a', 'm16-b', 'm16-c', 'm16-a']);
    expect(lowMem.warm).toEqual(['m16-c', 'm16-a']);

    const midMem = await runScenario(32 * GIB, 'm32');
    expect(midMem.maxWarm).toBe(3);
    expect(midMem.evicted).toEqual([]);
    expect(midMem.started).toEqual(['m32-a', 'm32-b', 'm32-c']);
    expect(midMem.warm).toEqual(['m32-b', 'm32-c', 'm32-a']);
  });

  it('keeps the full warm pool intact when a live session is outside the pool', async () => {
    const live = new Set<string>();
    const closeIfUnused = vi.fn(async (sessionId: string, stillUnused: () => boolean) => {
      if (stillUnused()) live.delete(sessionId);
    });
    const prewarmer = createAgentPrewarmer(
      {
        start: async (sessionId) => {
          live.add(sessionId);
          return true;
        },
        isLive: (sessionId) => live.has(sessionId),
        closeIfUnused,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        log: { info: vi.fn(), warn: vi.fn() },
      },
      { maxWarm: 2, idleMs: 10 * 60_000 },
    );

    await prewarmer.request('a', {});
    await prewarmer.request('b', {});
    live.add('c');

    await expect(prewarmer.request('c', {})).resolves.toBe('warm');
    expect(prewarmer.warmSessionIds()).toEqual(['a', 'b']);
    expect(closeIfUnused).not.toHaveBeenCalled();

    prewarmer.reset();
  });

  it('preserves a dwell-prewarmed runtime past idle expiry once send takes it over', async () => {
    const closed: string[] = [];
    const live = new Set<string>();
    const prewarmer = createAgentPrewarmer(
      {
        start: async (id) => {
          live.add(id);
          return true;
        },
        isLive: (id) => live.has(id),
        closeIfUnused: async (id, stillUnused) => {
          if (!stillUnused()) return;
          closed.push(id);
          live.delete(id);
        },
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        log: { info: vi.fn(), warn: vi.fn() },
      },
      { totalMemBytes: 64 * GIB, idleMs: 10 * 60_000 },
    );

    transportMocks.prewarmSessionFor.mockImplementation(async (sessionId, createOpts) => {
      await prewarmer.request(sessionId, createOpts);
      return { accepted: true };
    });

    const { rerender, unmount } = renderHook(
      ({ id }: { id: string }) => useSessionDwellPrewarm(makeParams({}, { id })),
      { initialProps: { id: 'used-after-dwell' } },
    );

    await act(async () => {
      advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS);
      await Promise.resolve();
    });
    expect(prewarmer.maxWarm()).toBe(4);
    expect(prewarmer.warmSessionIds()).toEqual(['used-after-dwell']);

    prewarmer.markUsed('used-after-dwell');

    rerender({ id: 'unused-after-dwell' });
    await act(async () => {
      advancePostPaint(AGENT_PREWARM_DWELL_DELAY_MS);
      await Promise.resolve();
    });
    expect(prewarmer.warmSessionIds()).toEqual(['unused-after-dwell']);

    await act(async () => {
      vi.advanceTimersByTime(10 * 60_000);
      await Promise.resolve();
    });
    expect(closed).toEqual(['unused-after-dwell']);
    expect(live.has('used-after-dwell')).toBe(true);
    expect(live.has('unused-after-dwell')).toBe(false);

    prewarmer.reset();
    unmount();
  });
});
