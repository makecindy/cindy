// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';

import { useGoalStatus } from '@/hooks/useGoalStatus';
import { GoalIndicator } from '@/components/new-chat/GoalIndicator';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { clearStickySessionOrigin } from '@/features/device-link/stickySessionOrigin';
import type { Session } from '@/lib/ccAgent.types';
import { toast } from '@/lib/toast';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }) }));

function goal(sessionId: string, objective: string): GoalStatusPayload {
  return { sessionId, objective, status: 'active' } as unknown as GoalStatusPayload;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('waiting goal controls', () => {
  const waiting = { ...goal('A', 'Goal A'), waitingSince: 100, startedAt: 10, turnsUsed: 1 };

  function mount(hostClientMode: boolean, resumeGoal = vi.fn(), hasResume = true) {
    let push!: (event: { sessionId: string; goal: GoalStatusPayload }) => void;
    const maker = {
      getGoalStatus: async (sessionId: string) => ({ ...waiting, sessionId }),
      onGoalStatusChanged: (listener: typeof push) => {
        push = listener;
        return () => {};
      },
      ...(hasResume ? { resumeGoal } : {}),
    };
    vi.stubGlobal('window', { electronAPI: { hostClientMode, maker } });
    const view = render(createElement(GoalIndicator, { sessionId: 'A' }));
    return {
      view,
      resumeGoal,
      update: (next: GoalStatusPayload) => act(() => push({ sessionId: 'A', goal: next })),
    };
  }

  it('restricts Host goal resume to trusted local native renderers', () => {
    expect(findHostIpcEntry('maker:goal:resume')).toMatchObject({
      audience: ['local'],
      nativeOnly: true,
      sender: 'trusted-app-renderer',
      access: 'write',
      params: [{ type: 'string', nonBlank: true }],
    });
  });

  it('offers the goal controls in the local client because the Host serves them', async () => {
    for (const channel of ['maker:goal:resume', 'maker:goal:pause', 'maker:goal:clear', 'maker:goal:update']) {
      expect(findHostIpcEntry(channel), channel).toBeDefined();
    }
    const { resumeGoal, update } = mount(true, vi.fn().mockResolvedValue({ ok: true }));
    await act(async () => {});
    expect(screen.getByText('goal.status.waiting')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'goal.clear' })).toBeTruthy();
    expect(resumeGoal).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'goal.wake' })));
    expect(resumeGoal).toHaveBeenCalledExactlyOnceWith('A');
    expect(screen.getByText('goal.status.waiting')).toBeTruthy();
    update({ ...waiting, waitingSince: null });
    expect(screen.queryByRole('button', { name: 'goal.wake' })).toBeNull();
    expect(screen.getByRole('button', { name: 'goal.pause' })).toBeTruthy();
    expect(screen.getByText('goal.status.active')).toBeTruthy();
  });

  it('offers a message instead of unavailable controls only while the local client is waiting', async () => {
    const { resumeGoal, update } = mount(true, vi.fn(), false);
    await act(async () => {});
    expect(screen.getByRole('status').textContent).toBe('goal.wakeByMessage');
    expect(screen.queryByRole('button')).toBeNull();
    expect(resumeGoal).not.toHaveBeenCalled();
    update({ ...waiting, waitingSince: null });
    expect(screen.queryByText('goal.wakeByMessage')).toBeNull();
    expect(screen.getByRole('button', { name: 'goal.pause' })).toBeTruthy();
  });

  it('falls back only for the local wait rejected by an older Host', async () => {
    const { resumeGoal, update } = mount(true, vi.fn().mockRejectedValue(new Error('[UNSUPPORTED_CAPABILITY] unavailable')));
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'goal.wake' })));
    expect(resumeGoal).toHaveBeenCalledExactlyOnceWith('A');
    expect(screen.getByRole('status').textContent).toBe('goal.wakeByMessage');
    expect(screen.queryByRole('button')).toBeNull();
    update({ ...waiting, waitingSince: 200 });
    expect(screen.getByRole('button', { name: 'goal.wake' })).toBeTruthy();
    expect(screen.queryByText('goal.wakeByMessage')).toBeNull();
  });

  it('keeps local wake available after a temporary Host failure', async () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue('error');
    const { resumeGoal } = mount(true, vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue({ ok: true }));
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'goal.wake' })));
    expect(error).toHaveBeenCalledWith('ipcError.INTERNAL');
    expect(screen.queryByText('goal.wakeByMessage')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'goal.wake' })));
    expect(resumeGoal).toHaveBeenCalledTimes(2);
  });

  it('keeps a remote client wake on the device tunnel', async () => {
    const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) =>
      channel === 'maker:goal:resume' ? { ok: true } : { ...waiting, sessionId: 'remote' });
    const resumeGoal = vi.fn();
    vi.stubGlobal('window', {
      electronAPI: { hostClientMode: true, maker: { resumeGoal }, deviceLink: { invoke } },
    });
    remoteProjectsStore.setDeviceSessions('peer', 'Mac', [{ id: 'remote' } as Session]);
    try {
      render(createElement(GoalIndicator, { sessionId: 'remote' }));
      await act(async () => {});
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'goal.wake' })));
      expect(invoke).toHaveBeenCalledWith('peer', 'maker:goal:resume', ['remote']);
      expect(resumeGoal).not.toHaveBeenCalled();
    } finally {
      cleanup();
      remoteProjectsStore.removeDevice('peer');
      clearStickySessionOrigin('remote');
    }
  });

  it('serializes manual wake, reports a rejection, and allows retry until the status changes', async () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue('error');
    const gate = Promise.withResolvers<{ ok: boolean }>();
    const { resumeGoal, update } = mount(
      false,
      vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue({ ok: true }),
    );
    await act(async () => {});
    const wake = screen.getByRole('button', { name: 'goal.wake' });
    fireEvent.click(wake);
    fireEvent.click(wake);
    expect(resumeGoal).toHaveBeenCalledTimes(1);
    expect(resumeGoal).toHaveBeenCalledWith('A');
    await act(async () => gate.reject(new Error('[UNSUPPORTED_CAPABILITY] unavailable')));
    expect(error).toHaveBeenCalledWith('logic.errors.remoteCapabilityUnavailable');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'goal.wake' })));
    expect(resumeGoal).toHaveBeenCalledTimes(2);
    update({ ...waiting, waitingSince: null });
    expect(screen.queryByRole('button', { name: 'goal.wake' })).toBeNull();
  });

  it('ignores a late failure after switching sessions and handles a negative result on the new task', async () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue('error');
    const gate = Promise.withResolvers<{ ok: boolean }>();
    const { view } = mount(
      false,
      vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue({ ok: false }),
    );
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'goal.wake' }));
    view.rerender(createElement(GoalIndicator, { sessionId: 'B' }));
    await act(async () => gate.reject(new Error('late')));
    expect(error).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'goal.wake' })));
    expect(error).toHaveBeenCalledWith('ipcError.INTERNAL');
  });
});

it('shows the blocked reason and removes it after recovery or switching tasks', async () => {
  const blocked = {
    ...goal('A', 'Goal A'),
    status: 'blocked',
    lastReason: 'Please provide the sample file',
    turnsUsed: 1,
    maxTurns: null,
    budgetTokens: null,
    noProgressLimit: null,
    usageResetAt: null,
  } as GoalStatusPayload;
  let push!: (payload: { sessionId: string; goal: GoalStatusPayload | null }) => void;
  vi.stubGlobal('window', {
    electronAPI: {
      maker: {
        getGoalStatus: vi.fn((id: string) =>
          id === 'A' ? Promise.resolve(blocked) : new Promise(() => {}),
        ),
        onGoalStatusChanged: vi.fn((listener) => {
          push = listener;
          return () => {};
        }),
        resumeGoal: async () => {
          push({ sessionId: 'A', goal: { ...blocked, status: 'active', lastReason: null } });
          return { ok: true };
        },
      },
    },
  });
  const { rerender } = render(createElement(GoalIndicator, { sessionId: 'A' }));
  await act(async () => {});
  expect(screen.getByText('Please provide the sample file')).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'goal.resume' }));
  });
  expect(screen.queryByText('Please provide the sample file')).toBeNull();
  act(() => push({ sessionId: 'A', goal: blocked }));
  expect(screen.getByText('Please provide the sample file')).toBeTruthy();
  rerender(createElement(GoalIndicator, { sessionId: 'B' }));
  expect(screen.queryByText('Please provide the sample file')).toBeNull();
});

it.each([
  [null, 'goal.blockedReasonUnknown'],
  ['agent reported blocked', 'goal.blockedReasonUnknown'],
  ['turn failed: unknown error', 'goal.blockedReasonUnknown'],
  ['tool_use_loop_detected', 'logic.errors.toolUseLoopDetected'],
  ['model service at capacity', 'goal.status.capacityLimited'],
])(
  'explains blocked reason %s without showing internal sentinel text',
  async (reason, expected) => {
    vi.stubGlobal('window', {
      electronAPI: {
        maker: {
          getGoalStatus: async () => ({
            ...goal('A', 'Goal A'),
            status: 'blocked',
            lastReason: reason,
          }),
          onGoalStatusChanged: () => () => {},
        },
      },
    });
    render(createElement(GoalIndicator, { sessionId: 'A' }));
    await act(async () => {});
    expect(screen.getByText(expected)).toBeTruthy();
  },
);

it.each([
  'turn failed: fixture connection closed',
  'turn dispatch failed: unable to restore the agent session',
])(
  'expands technical failure details and clears the goal through the existing control: %s',
  async (reason) => {
    let push!: (payload: { sessionId: string; goal: null }) => void;
    vi.stubGlobal('window', {
      electronAPI: {
        maker: {
          getGoalStatus: async () => ({
            ...goal('A', 'Goal A'),
            status: 'blocked',
            lastReason: reason,
          }),
          onGoalStatusChanged: (listener: typeof push) => {
            push = listener;
            return () => {};
          },
          clearGoal: async () => {
            push({ sessionId: 'A', goal: null });
          },
        },
      },
    });
    render(createElement(GoalIndicator, { sessionId: 'A' }));
    await act(async () => {});
    expect(screen.getByText('goal.blockedTurnFailed')).toBeTruthy();
    expect(screen.queryByText(reason)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    expect(screen.getByText(reason)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'goal.clear' }));
    });
    expect(screen.queryByText(reason)).toBeNull();
    expect(screen.queryByText('goal.status.blocked')).toBeNull();
  },
);

it.each([
  ['goal.pause', 'pauseGoal', 'goal.status.paused'],
  ['goal.clear', 'clearGoal', null],
] as const)('%s changes the goal before the host answers and brings it back when refused', async (button, action, shown) => {
  vi.spyOn(toast, 'error').mockReturnValue('error');
  const gate = Promise.withResolvers<{ ok: boolean }>();
  const running = goal('A', 'Goal A');
  let stored: GoalStatusPayload | null = running;
  const change = vi.fn().mockReturnValueOnce(gate.promise).mockImplementationOnce(async () => {
    stored = shown ? { ...running, status: 'paused' } : null;
    return { ok: true };
  });
  vi.stubGlobal('window', { electronAPI: { maker: {
    getGoalStatus: async () => stored, onGoalStatusChanged: () => () => {}, [action]: change,
  } } });
  render(createElement(GoalIndicator, { sessionId: 'A' }));
  await act(async () => {});
  const expectChanged = () => {
    expect(screen.queryByText('goal.status.active')).toBeNull();
    if (shown) expect(screen.getByText(shown)).toBeTruthy();
  };
  fireEvent.click(screen.getByRole('button', { name: button }));
  expectChanged();
  await act(async () => gate.reject(new Error('offline')));
  expect(screen.getByText('goal.status.active')).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: button })));
  expectChanged();
  expect(change).toHaveBeenCalledTimes(2);
});

describe('useGoalStatus session switch', () => {
  it('clears the previous goal synchronously when sessionId changes, before the new fetch resolves', async () => {
    const goalA = goal('A', '整理 A');
    const goalB = goal('B', '整理 B');
    let resolveB: ((g: GoalStatusPayload | null) => void) | null = null;
    const getGoalStatus = vi.fn((sid: string) => {
      if (sid === 'A') return Promise.resolve(goalA);
      return new Promise<GoalStatusPayload | null>((res) => {
        resolveB = res;
      });
    });
    const onGoalStatusChanged = vi.fn(() => () => {});
    vi.stubGlobal('window', { electronAPI: { maker: { getGoalStatus, onGoalStatusChanged } } });

    const { result, rerender } = renderHook(({ sid }) => useGoalStatus(sid), {
      initialProps: { sid: 'A' as string | null },
    });
    await act(async () => {});
    expect(result.current).toBe(goalA);

    rerender({ sid: 'B' });
    expect(result.current).toBeNull();

    await act(async () => {
      resolveB?.(goalB);
    });
    expect(result.current).toBe(goalB);
  });

  it('clears the goal when sessionId becomes null', async () => {
    const goalA = goal('A', '整理 A');
    const getGoalStatus = vi.fn(() => Promise.resolve(goalA));
    const onGoalStatusChanged = vi.fn(() => () => {});
    vi.stubGlobal('window', { electronAPI: { maker: { getGoalStatus, onGoalStatusChanged } } });

    const { result, rerender } = renderHook(({ sid }) => useGoalStatus(sid), {
      initialProps: { sid: 'A' as string | null },
    });
    await act(async () => {});
    expect(result.current).toBe(goalA);

    rerender({ sid: null });
    expect(result.current).toBeNull();
  });
});
