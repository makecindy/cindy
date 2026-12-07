// @vitest-environment jsdom

import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import { TaskListCell } from '../TaskListCell';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, options?: { reason?: string }) =>
    k === 'scheduler.cell.subtitleDeferredForSession' ? `${k}:${options?.reason}` : k }),
}));

const schedule: Schedule = {
  id: 's1',
  name: 'My task',
  prompt: 'do something',
  kind: 'cron',
  cronExpr: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  recurring: true,
  manual: false,
  agentKind: 'claude-code',
  workspaceKind: 'dialogue',
  useWorktree: false,
  notify: { desktop: false, feishu: false },
  status: 'active',
  createdAt: 0,
  updatedAt: 0,
};

afterEach(cleanup);

describe('TaskListCell 立即运行按钮', () => {
  it('点运行的同时选中该任务(打开其运行历史)并 fire runNow', () => {
    const onSelect = vi.fn();
    const onRunNow = vi.fn();
    render(
      createElement(TaskListCell, {
        schedule,
        selected: false,
        onSelect,
        onRunNow,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'scheduler.button.runNow' }));

    expect(onSelect).toHaveBeenCalledWith(schedule);
    expect(onRunNow).toHaveBeenCalledWith(schedule);
  });

  it('runBusy 时按钮 disabled 且不会再 fire runNow(防双发守卫仍在)', () => {
    const onSelect = vi.fn();
    const onRunNow = vi.fn();
    render(
      createElement(TaskListCell, {
        schedule,
        selected: false,
        onSelect,
        onRunNow,
        runBusy: true,
      }),
    );

    const btn = screen.getByRole('button', {
      name: 'scheduler.button.runNow',
    }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);

    fireEvent.click(btn);
    expect(onRunNow).not.toHaveBeenCalled();
  });
});

describe('TaskListCell 并发等待提示', () => {
  it('仅在运行时快照明确标记等待时替换过期的 Next 文案', () => {
    render(
      createElement(TaskListCell, {
        schedule: { ...schedule, nextFireAt: Date.now() - 60_000 },
        selected: false,
        onSelect: vi.fn(),
        waitingForResources: { inFlight: 4, maxConcurrentRuns: 4 },
      }),
    );

    expect(screen.getByText('scheduler.cell.subtitleWaitingForResources')).toBeTruthy();
    expect(screen.queryByText(/Next less than 1 min/)).toBeNull();
  });

  it('排队等对话空闲优先于「等执行资源」:这一轮已经触发过了', () => {
    render(
      createElement(TaskListCell, {
        schedule: { ...schedule, nextFireAt: Date.now() - 60_000 },
        selected: false,
        onSelect: vi.fn(),
        waitingForResources: { inFlight: 1, maxConcurrentRuns: 8 },
        queuedForSession: true,
      }),
    );

    expect(screen.getByText('scheduler.cell.subtitleQueuedForSession')).toBeTruthy();
    expect(screen.queryByText('scheduler.cell.subtitleWaitingForResources')).toBeNull();
  });

  it('连续顺延时在活跃态展示顺延副标题，排队或暂停时按优先级让位', () => {
    const { rerender } = render(
      createElement(TaskListCell, {
        schedule: { ...schedule, nextFireAt: Date.now() + 60_000 },
        selected: false,
        onSelect: vi.fn(),
        deferredForSession: { count: 3, firstAt: Date.now() - 600_000, lastReason: 'session-running' },
      }),
    );

    expect(screen.getByText('scheduler.cell.subtitleDeferredForSession:scheduler.deferral.busy')).toBeTruthy();

    rerender(
      createElement(TaskListCell, {
        schedule,
        selected: false,
        onSelect: vi.fn(),
        deferredForSession: { count: 3, firstAt: Date.now() - 600_000, lastReason: 'usage-limit-wait' },
      }),
    );
    expect(screen.getByText('scheduler.cell.subtitleDeferredForSession:scheduler.deferral.usage')).toBeTruthy();

    rerender(
      createElement(TaskListCell, {
        schedule,
        selected: false,
        onSelect: vi.fn(),
        deferredForSession: { count: 3, firstAt: Date.now() - 600_000, lastReason: 'routine-permission-unavailable' },
      }),
    );
    expect(screen.getByText('scheduler.cell.subtitleDeferredForSession:scheduler.deferral.permission')).toBeTruthy();

    rerender(
      createElement(TaskListCell, {
        schedule,
        selected: false,
        onSelect: vi.fn(),
        deferredForSession: { count: 3, firstAt: Date.now() - 600_000, lastReason: 'routine-dispatch-invalidated' },
      }),
    );
    expect(screen.getByText('scheduler.cell.subtitleDeferredForSession:scheduler.deferral.other')).toBeTruthy();

    rerender(
      createElement(TaskListCell, {
        schedule: { ...schedule, status: 'paused' },
        selected: false,
        onSelect: vi.fn(),
        deferredForSession: { count: 3, firstAt: Date.now() - 600_000 },
      }),
    );
    expect(screen.getByText('scheduler.cell.subtitlePaused')).toBeTruthy();
    expect(screen.queryByText(/scheduler.cell.subtitleDeferredForSession/)).toBeNull();
  });
});

describe('TaskListCell 通知覆盖轻角标', () => {
  it('仅在单任务显式覆盖与当前全局开关相反时展示轻角标', () => {
    const { rerender } = render(
      createElement(TaskListCell, {
        schedule: { ...schedule, notify: { desktop: true, feishu: false, cindy: 'inherit' } },
        selected: false,
        onSelect: vi.fn(),
        globalAutomationNotifyEnabled: true,
      }),
    );
    expect(screen.queryByText('scheduler.cell.tagNotifyOn')).toBeNull();
    expect(screen.queryByText('scheduler.cell.tagNotifyOff')).toBeNull();

    rerender(
      createElement(TaskListCell, {
        schedule: { ...schedule, notify: { desktop: true, feishu: false, cindy: 'off' } },
        selected: false,
        onSelect: vi.fn(),
        globalAutomationNotifyEnabled: true,
      }),
    );
    expect(screen.getByText('scheduler.cell.tagNotifyOff')).toBeTruthy();

    rerender(
      createElement(TaskListCell, {
        schedule: { ...schedule, notify: { desktop: true, feishu: false, cindy: 'off' } },
        selected: false,
        onSelect: vi.fn(),
        globalAutomationNotifyEnabled: false,
      }),
    );
    expect(screen.queryByText('scheduler.cell.tagNotifyOff')).toBeNull();

    rerender(
      createElement(TaskListCell, {
        schedule: { ...schedule, notify: { desktop: true, feishu: false, cindy: 'on' } },
        selected: false,
        onSelect: vi.fn(),
        globalAutomationNotifyEnabled: false,
      }),
    );
    expect(screen.getByText('scheduler.cell.tagNotifyOn')).toBeTruthy();

    (window as unknown as { electronAPI?: unknown }).electronAPI = undefined;
    rerender(
      createElement(TaskListCell, {
        schedule: { ...schedule, notify: { desktop: false, feishu: false } },
        selected: false,
        onSelect: vi.fn(),
        globalAutomationNotifyEnabled: true,
      }),
    );
    expect(screen.getByText('scheduler.cell.tagNotifyOff')).toBeTruthy();

    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      hostConnection: { client: 'browser' },
    };
    rerender(
      createElement(TaskListCell, {
        schedule: { ...schedule, notify: { desktop: false, feishu: false } },
        selected: false,
        onSelect: vi.fn(),
        globalAutomationNotifyEnabled: true,
      }),
    );
    expect(screen.queryByText('scheduler.cell.tagNotifyOff')).toBeNull();
    (window as unknown as { electronAPI?: unknown }).electronAPI = undefined;
  });
});
