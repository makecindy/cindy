// @vitest-environment jsdom

import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import type { WorkerInfo } from '../hooks/useWorkers';
import { RolePillDropdown, WorkerListToolbar } from '../RolePillDropdown';
import {
  addSessionAttention,
  clearSessionAttention,
  getSessionAttentionKinds,
} from '@/lib/sessionAttentionStore';
import {
  markWorkerAttention,
  __resetWorkerAttentionStoreForTest,
} from '../lib/workerAttentionStore';

const chat = vi.hoisted(() => ({
  statuses: new Map<string, SessionStatusInfo>(),
  listeners: new Set<() => void>(),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getRunningSnapshot: () => chat.statuses,
    subscribeAll: (listener: () => void) => {
      chat.listeners.add(listener);
      return () => chat.listeners.delete(listener);
    },
  },
}));
function setPendingAsk(sessionId: string, pending: boolean) {
  chat.statuses = new Map(chat.statuses).set(sessionId, {
    isRunning: true,
    hasError: false,
    hasPendingAskUser: pending,
    hasPendingPermission: false,
    hasPendingPlanReview: false,
    hasPendingPluginSetup: false,
  });
  for (const listener of chat.listeners) listener();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { totalCount: number; activeCount: number; name?: string }) => {
      if (key === 'orca.rolePill.focusSyncFailed') return `Could not confirm ${values?.name}`;
      if (key === 'orca.createWorker.templates.developer.name') return '开发';
      if (key === 'orca.createWorker.templates.reviewer.name') return '审查';
      return key === 'orca.rolePill.workerCountSummary' && values
        ? `${values.totalCount} workers · ${values.activeCount} running`
        : key;
    },
  }),
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcutDisplay: () => '',
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));

const HOVER_OPEN_DELAY_MS = 60;
const HOVER_CLOSE_DELAY_MS = 160;

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    workerId: 'worker-a',
    sessionId: 'session-a',
    role: 'developer',
    agent: 'codex',
    model: 'gpt-5.4',
    effort: null,
    label: null,
    status: 'idle',
    focused: true,
    idleSince: null,
    ...overrides,
  };
}

function renderToolbar(overrides: Partial<Parameters<typeof WorkerListToolbar>[0]> = {}) {
  const current = worker();
  return render(
    <WorkerListToolbar
      worker={current}
      workers={[current]}
      selectedWorkerId={current.workerId}
      activeWorkerCount={1}
      softLimit={5}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onOpenSettings={vi.fn()}
      onArchiveWorker={vi.fn()}
      {...overrides}
    />,
  );
}

function menuButton(): HTMLElement {
  return screen.getByRole('button', { name: 'orca.rolePill.layoutMenuLabel' });
}

function wrapperOf(element: HTMLElement): HTMLElement {
  return element.parentElement as HTMLElement;
}

it('uses remote activity to breathe on a Worker before the workflow snapshot catches up', () => {
  const current = worker({ status: 'idle' });
  const { container } = renderToolbar({ worker: current, workers: [current], pluginEngineDeviceId: 'host' });
  try {
    expect(container.querySelector('[data-worker-source-mark].session-status-breathing')).toBeNull();
    act(() => applyRemoteSessionActivity('host', { sessionId: current.sessionId, phase: 'running', attention: false, compactDetail: '' }));
    expect(container.querySelector('[data-worker-source-mark].session-status-breathing')).not.toBeNull();
    act(() => applyRemoteSessionActivity('host', { sessionId: current.sessionId, phase: 'completed', attention: false, compactDetail: '' }));
    expect(container.querySelector('[data-worker-source-mark].session-status-breathing')).toBeNull();
  } finally {
    act(() => clearRemoteSessionActivity());
    cleanup();
  }
});

describe('worker focus feedback', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('marks only the locally selected row current when the server focus is different', () => {
    const current = worker({ workerId: 'local', sessionId: 'local', role: 'reviewer', focused: false });
    const view = render(<RolePillDropdown worker={current} workers={[worker(), current]}
      selectedWorkerId="local" activeWorkerCount={2} onSwitchFocus={vi.fn()} onArchiveWorker={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '审查' }));
    expect([...view.container.querySelectorAll('[aria-current="true"]')].map(node => node.textContent))
      .toEqual([expect.stringContaining('审查')]);
  });

  it.each(['tabs', 'dropdown'])('%s shows a static clock only after 200 ms and immediately after failure', (layout) => {
    const current = worker();
    localStorage.setItem('orca-worker-list-layout-v1', layout);
    const props = {
      worker: current, workers: [current], selectedWorkerId: current.workerId, activeWorkerCount: 1,
      softLimit: 5, hardLimit: 8, onOpenCreate: vi.fn(), onSwitchFocus: vi.fn(), onArchiveWorker: vi.fn(),
    };
    const pending = { workerId: current.workerId, status: 'pending' as const };
    const view = render(<WorkerListToolbar {...props} focusSync={pending} />);
    const icon = () => view.container.querySelector('[data-worker-focus-sync]');
    act(() => { vi.advanceTimersByTime(199); });
    expect(icon()).toBeNull();
    view.rerender(<WorkerListToolbar {...props} focusSync={null} />);
    act(() => { vi.advanceTimersByTime(5); });
    expect(icon()).toBeNull();
    view.rerender(<WorkerListToolbar {...props} focusSync={pending} />);
    act(() => { vi.advanceTimersByTime(200); });
    expect(icon()?.getAttribute('data-worker-focus-sync')).toBe('pending');
    expect(icon()?.classList.contains('animate-spin')).toBe(false);
    const trigger = icon()?.closest('button');
    view.rerender(<WorkerListToolbar {...props} focusSync={{ ...pending, status: 'failed' }} />);
    expect(icon()?.getAttribute('data-worker-focus-sync')).toBe('failed');
    expect(icon()?.closest('button')).toBe(trigger);
    act(() => trigger?.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('Could not confirm 开发');
  });

  it('clears the open tooltip when the sync label disappears and ignores focus while it is absent', () => {
    const current = worker();
    const props = {
      worker: current, workers: [current], selectedWorkerId: current.workerId, activeWorkerCount: 1,
      onSwitchFocus: vi.fn(), onArchiveWorker: vi.fn(),
    };
    const failed = { workerId: current.workerId, status: 'failed' as const };
    const view = render(<RolePillDropdown {...props} focusSync={failed} />);
    const trigger = screen.getByRole('button', { name: '开发' });
    act(() => trigger.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('Could not confirm 开发');

    view.rerender(<RolePillDropdown {...props} focusSync={null} />);
    expect(screen.queryByRole('tooltip')).toBeNull();
    view.rerender(<RolePillDropdown {...props} focusSync={failed} />);
    expect(screen.queryByRole('tooltip')).toBeNull();

    view.rerender(<RolePillDropdown {...props} focusSync={null} />);
    act(() => { trigger.blur(); trigger.focus(); });
    view.rerender(<RolePillDropdown {...props} focusSync={failed} />);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('hides the tooltip while the Worker dropdown is open above its trigger', async () => {
    const current = worker();
    render(<RolePillDropdown worker={current} workers={[current]}
      selectedWorkerId={current.workerId} activeWorkerCount={1}
      onSwitchFocus={vi.fn()} onArchiveWorker={vi.fn()}
      focusSync={{ workerId: current.workerId, status: 'failed' }} />);
    const trigger = screen.getByRole('button', { name: '开发' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, window.innerHeight - 32, 100, 24));
    act(() => trigger.focus());
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.mouseEnter(wrapperOf(trigger));
    await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
    expect(screen.getByText('orca.rolePill.workersHeader').closest('.bottom-full')).toBeTruthy();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('WorkerLayoutMenu hover interaction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it.each(['tabs', 'dropdown'])(
    '%s 标题只数 running，但创建上限仍计入空闲、完成和出错 Worker',
    (layout) => {
      localStorage.setItem('orca-worker-list-layout-v1', layout);
      const workers = (['running', 'running', 'idle', 'done', 'error'] as const).map(
        (status, index) =>
          worker({
            workerId: `worker-${index}`,
            sessionId: `session-${index}`,
            status,
            focused: index === 0,
          }),
      );
      const onOpenCreate = vi.fn();
      const onOpenSettings = vi.fn();
      renderToolbar({
        worker: workers[0],
        workers,
        selectedWorkerId: workers[0].workerId,
        activeWorkerCount: 5,
        softLimit: 3,
        hardLimit: 5,
        onOpenCreate,
        onOpenSettings,
      });
      fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.settingsCollaboration' }));
      expect(onOpenSettings).toHaveBeenCalledOnce();
      expect(onOpenCreate).not.toHaveBeenCalled();
      fireEvent.click(
        layout === 'tabs' ? menuButton() : screen.getByRole('button', { name: /^开发/ }),
      );
      expect(screen.getByText('5 workers · 2 running')).toBeTruthy();
    },
  );

  it('hover 后经打开延迟临时展开菜单', () => {
    renderToolbar();
    const wrapper = wrapperOf(menuButton());
    fireEvent.mouseEnter(wrapper);
    act(() => {
      vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    });
    expect(screen.getByText('orca.rolePill.workersHeader')).toBeTruthy();
  });

  it('鼠标移出后经关闭延迟收起临时展开的菜单', () => {
    renderToolbar();
    const wrapper = wrapperOf(menuButton());
    fireEvent.mouseEnter(wrapper);
    act(() => {
      vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    });
    fireEvent.mouseLeave(wrapper);
    act(() => {
      vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS);
    });
    expect(screen.queryByText('orca.rolePill.workersHeader')).toBeNull();
  });

  it('点击固定菜单，鼠标移出后保持打开', () => {
    renderToolbar();
    const wrapper = wrapperOf(menuButton());
    fireEvent.click(menuButton());
    fireEvent.mouseLeave(wrapper);
    act(() => {
      vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS);
    });
    expect(screen.getByText('orca.rolePill.workersHeader')).toBeTruthy();
  });

  it('再次点击取消固定并关闭菜单', () => {
    renderToolbar();
    fireEvent.click(menuButton());
    expect(screen.getByText('orca.rolePill.workersHeader')).toBeTruthy();
    fireEvent.click(menuButton());
    expect(screen.queryByText('orca.rolePill.workersHeader')).toBeNull();
  });

  it('hover 临时展开后点击可固定，移出不再关闭', () => {
    renderToolbar();
    const wrapper = wrapperOf(menuButton());
    fireEvent.mouseEnter(wrapper);
    act(() => {
      vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    });
    fireEvent.click(menuButton());
    fireEvent.mouseLeave(wrapper);
    act(() => {
      vi.advanceTimersByTime(HOVER_CLOSE_DELAY_MS * 2);
    });
    expect(screen.getByText('orca.rolePill.workersHeader')).toBeTruthy();
  });

  it('点击外部区域关闭菜单', () => {
    renderToolbar();
    fireEvent.click(menuButton());
    expect(screen.getByText('orca.rolePill.workersHeader')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('orca.rolePill.workersHeader')).toBeNull();
  });

  it('按 Escape 关闭菜单', () => {
    renderToolbar();
    fireEvent.click(menuButton());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('orca.rolePill.workersHeader')).toBeNull();
  });

  it('选择布局选项后关闭菜单', () => {
    renderToolbar();
    fireEvent.click(menuButton());
    fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.layoutDropdown' }));
    expect(screen.queryByText('orca.rolePill.workersHeader')).toBeNull();
  });
});

describe('Worker list task attention', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    cleanup();
    for (const id of getSessionAttentionKinds().keys())
      clearSessionAttention(id, { intent: 'explicit' });
    __resetWorkerAttentionStoreForTest();
    chat.statuses = new Map();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
  });

  it.each(['tabs', 'dropdown'] as const)(
    '%s：本机 Worker 关闭任务错误后，运行态仍 error 也清除列表错误并恢复蓝/绿点',
    (layout) => {
      localStorage.setItem('orca-worker-list-layout-v1', layout);
      const current = worker();
      const hidden = worker({
        workerId: 'worker-b',
        sessionId: 'session-b',
        role: 'reviewer',
        focused: false,
        status: 'error',
      });
      addSessionAttention(hidden.sessionId, 'error');
      const view = renderToolbar({ worker: current, workers: [current, hidden] });
      const openList = () =>
        fireEvent.click(
          layout === 'tabs' ? menuButton() : screen.getByRole('button', { name: /^开发/ }),
        );

      expect(screen.getByLabelText('orca.rolePill.errorBadgeAria')).toBeTruthy();
      openList();
      const row = screen.getAllByRole('button', { name: /审查.*GPT-5\.4/ })[0];
      const ordinaryRow = screen.getByRole('button', { name: /开发.*GPT-5\.4/ });
      expect(row.className).toBe(ordinaryRow.className);
      const errorDot = within(row).getByRole('img', { name: 'orca.rolePill.errorBadgeAria' });
      expect(errorDot.textContent).toBe('');
      expect(errorDot.firstElementChild?.className).toContain('var(--card-status-error)');

      act(() => {
        clearSessionAttention(hidden.sessionId, { intent: 'explicit' });
        addSessionAttention(hidden.sessionId, 'awaiting');
        markWorkerAttention(hidden.workerId);
      });
      expect(screen.queryByLabelText('orca.rolePill.errorBadgeAria')).toBeNull();
      expect(within(row).getByLabelText('orca.rolePill.awaitingBadgeAria')).toBeTruthy();
      expect(screen.queryByLabelText('orca.rolePill.unread')).toBeNull();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.getByLabelText('orca.rolePill.awaitingBadgeAria')).toBeTruthy();

      act(() => addSessionAttention(current.sessionId, 'awaiting'));
      expect(screen.getAllByLabelText('orca.rolePill.awaitingBadgeAria').length).toBe(
        layout === 'tabs' ? 2 : 1,
      );
      act(() => addSessionAttention(current.sessionId, 'error'));
      const currentButton = screen.getByRole('button', { name: /^开发/ });
      expect(within(currentButton).getByRole('img', { name: 'orca.rolePill.errorBadgeAria' })).toBeTruthy();
      if (layout === 'dropdown')
        expect(screen.queryByLabelText('orca.rolePill.awaitingBadgeAria')).toBeNull();
      act(() => {
        clearSessionAttention(current.sessionId, { intent: 'explicit' });
        clearSessionAttention(hidden.sessionId, { intent: 'explicit' });
      });
      expect(screen.queryByLabelText('orca.rolePill.errorBadgeAria')).toBeNull();
      expect(screen.queryByLabelText('orca.rolePill.awaitingBadgeAria')).toBeNull();
      const unreadDot = { name: 'orca.rolePill.unread' };
      if (layout === 'dropdown') {
        const trigger = screen.getByRole('button', { name: /^开发/ });
        expect(within(trigger).queryByRole('img', unreadDot)).toBeNull();
      } else {
        expect(screen.getByRole('img', unreadDot).textContent).toBe('');
      }
      openList();
      const unreadRow = screen.getByRole('button', { name: /审查.*GPT-5\.4/ });
      expect(within(unreadRow).getByRole('img', unreadDot).textContent).toBe('');
      view.rerender(
        <WorkerListToolbar
          worker={hidden}
          workers={[
            { ...current, focused: false },
            { ...hidden, focused: true },
          ]}
          selectedWorkerId={hidden.workerId}
          activeWorkerCount={1}
          softLimit={5}
          hardLimit={8}
          onSwitchFocus={vi.fn()}
          onOpenCreate={vi.fn()}
          onOpenSettings={vi.fn()}
          onArchiveWorker={vi.fn()}
        />,
      );
      expect(screen.queryByLabelText('orca.rolePill.unread')).toBeNull();
    },
  );

  it('keeps the current error row distinct from its focusable actions', () => {
    localStorage.setItem('orca-worker-list-layout-v1', 'dropdown');
    const selected = worker();
    const onEditWorker = vi.fn();
    const onSwitchFocus = vi.fn();
    addSessionAttention(selected.sessionId, 'error');
    renderToolbar({ onEditWorker, onSwitchFocus });
    fireEvent.click(screen.getByRole('button', { name: /^(?!.*GPT-5\.4)开发/ }));
    const row = screen.getByRole('button', { name: /^开发.*GPT-5\.4/ });
    expect(row.getAttribute('aria-current')).toBe('true');
    expect(within(row).getByRole('img', { name: 'orca.rolePill.errorBadgeAria' })).toBeTruthy();
    const edit = screen.getByRole('button', { name: 'orca.rolePill.editWorkerAria' });
    const archive = screen.getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' });
    expect(row.contains(edit)).toBe(false);
    expect(row.contains(archive)).toBe(false);
    edit.focus();
    expect(document.activeElement).toBe(edit);
    fireEvent.click(edit);
    expect(onEditWorker).toHaveBeenCalledWith(selected.workerId);
    expect(onSwitchFocus).not.toHaveBeenCalled();
  });

  it.each(['execution-device', 'remote-worker', 'remote-lead'] as const)('%s 不读本机同 id 的任务提醒，仍保留运行态 error；错误压过完成未读', (location) => {
    const remote = worker({
      executionDevice: location === 'execution-device' ? {
        deviceId: 'other-device',
        remoteSessionId: 'remote-session',
        deviceName: 'Other Mac',
        reachable: true,
        workingDir: null,
      } : undefined,
    });
    const leadSessionId = 'remote-lead';
    if (location !== 'execution-device') {
      remoteProjectsStore.pinSessionOrigin('other-device', location === 'remote-lead' ? leadSessionId : remote.sessionId);
    }
    addSessionAttention(remote.sessionId, 'error');
    const view = renderToolbar({ worker: remote, workers: [remote], leadSessionId });
    expect(screen.queryByLabelText('orca.rolePill.errorBadgeAria')).toBeNull();
    act(() => addSessionAttention(remote.sessionId, 'awaiting'));
    expect(screen.queryByLabelText('orca.rolePill.awaitingBadgeAria')).toBeNull();
    view.unmount();
    markWorkerAttention(remote.workerId);
    renderToolbar({
      leadSessionId,
      worker: remote,
      workers: [{ ...remote, focused: false, status: 'error' }],
      selectedWorkerId: null,
      clearAttentionWhenVisible: false,
    });
    expect(screen.getByLabelText('orca.rolePill.errorBadgeAria')).toBeTruthy();
    expect(screen.queryByLabelText('orca.rolePill.unread')).toBeNull();
  });

  it.each(['tabs', 'dropdown'] as const)(
    '%s：切回后任务 awaiting 已清，未处理确认仍亮，处理后消失',
    (layout) => {
      localStorage.setItem('orca-worker-list-layout-v1', layout);
      const current = worker();
      renderToolbar();
      act(() => {
        setPendingAsk(current.sessionId, true);
        addSessionAttention(current.sessionId, 'awaiting');
      });
      act(() => clearSessionAttention(current.sessionId));
      expect(getSessionAttentionKinds().has(current.sessionId)).toBe(false);
      expect(screen.getByLabelText('orca.rolePill.awaitingBadgeAria')).toBeTruthy();
      fireEvent.click(
        layout === 'tabs' ? menuButton() : screen.getByRole('button', { name: /开发/ }),
      );
      expect(screen.getAllByLabelText('orca.rolePill.awaitingBadgeAria').length).toBe(2);
      act(() => setPendingAsk(current.sessionId, false));
      expect(screen.queryByLabelText('orca.rolePill.awaitingBadgeAria')).toBeNull();
    },
  );

  it('其他任务的提醒变化不重新渲染 Worker 列表', () => {
    const onRender = vi.fn();
    const current = worker();
    render(
      <Profiler id="workers" onRender={onRender}>
        <WorkerListToolbar
          worker={current}
          workers={[current]}
          selectedWorkerId={current.workerId}
          activeWorkerCount={1}
          softLimit={5}
          hardLimit={8}
          onSwitchFocus={vi.fn()}
          onOpenCreate={vi.fn()}
          onOpenSettings={vi.fn()}
          onArchiveWorker={vi.fn()}
        />
      </Profiler>,
    );
    onRender.mockClear();
    act(() => addSessionAttention('unrelated-session', 'error'));
    expect(onRender).not.toHaveBeenCalled();
    act(() => {
      setPendingAsk('unrelated-session', true);
      for (let i = 0; i < 100; i++) setPendingAsk(current.sessionId, false);
    });
    expect(onRender).not.toHaveBeenCalled();
    act(() => addSessionAttention(current.sessionId, 'awaiting'));
    expect(onRender).toHaveBeenCalled();
    expect(screen.getByLabelText('orca.rolePill.awaitingBadgeAria')).toBeTruthy();
  });
});
