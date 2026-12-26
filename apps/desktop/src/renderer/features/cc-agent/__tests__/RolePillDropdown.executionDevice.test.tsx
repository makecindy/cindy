// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';
import { EditWorkerPopover } from '../EditWorkerPopover';
import type { WorkerInfo } from '../hooks/useWorkers';
import { RolePillDropdown, WorkerListToolbar } from '../RolePillDropdown';

const confirm = vi.hoisted(() => vi.fn(async (_opts: { title: string; description: string }) => false));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, values?: { name?: string; device?: string }) => {
      if (key === 'orca.createWorker.templates.developer.name') return '开发';
      if (key === 'orca.createWorker.templates.reviewer.name') return '审查';
      if (key === 'newChat.collaboration.archiveWorkerConfirmTitleName') return `归档 Worker ${values?.name}？`;
      if (key === 'orca.rolePill.archiveRemoteWorkerConfirmDesc' || key === 'orca.rolePill.archiveRemoteOwnedWorktreeConfirmDesc') {
        return `${key}: ${values?.device}`;
      }
      return key;
    },
  }),
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcutDisplay: () => '',
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
}));

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    workerId: 'worker-a',
    sessionId: 'proxy-a',
    role: 'transcriber',
    agent: 'claude-code',
    model: 'claude-opus-5-5',
    effort: 'high',
    label: null,
    status: 'running',
    focused: true,
    idleSince: null,
    ...overrides,
  };
}

function openMenu(current: WorkerInfo, workers = [current]) {
  render(
    <RolePillDropdown
      worker={current}
      workers={workers}
      selectedWorkerId={current.workerId}
      activeWorkerCount={1}
      onSwitchFocus={vi.fn()}
      onArchiveWorker={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /transcriber/ }));
}

describe('RolePillDropdown worker on another computer', () => {
  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each(['0', '1'])('shows the same localized member name with team mode %s', async (flag) => {
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', flag);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    confirm.mockClear();
    const developer = worker({
      role: 'developer',
      label: 'developer-2',
      executionDevice: { deviceId: 'studio', remoteSessionId: 'task-studio', deviceName: 'Mac Studio', reachable: false, workingDir: null },
    });
    const buddy = worker({
      workerId: 'worker-buddy',
      sessionId: 'proxy-buddy',
      role: 'developer',
      label: 'developer-3',
      bot: { id: 'review-buddy', name: '审阅伙伴', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet' },
    });
    const custom = worker({ workerId: 'worker-custom', sessionId: 'proxy-custom', role: '调研', label: 'researcher' });
    render(<WorkerListToolbar
      worker={developer}
      workers={[developer, buddy, custom]}
      selectedWorkerId={developer.workerId}
      activeWorkerCount={3}
      softLimit={4}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    const trigger = screen.getByRole('button', { name: '开发 2' });
    expect(screen.getByRole('button', { name: '审阅伙伴' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '调研' })).toBeTruthy();
    vi.useFakeTimers();
    try {
      fireEvent(trigger, Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' }));
      act(() => vi.advanceTimersByTime(250));
    } finally {
      vi.useRealTimers();
    }
    expect(within(screen.getByRole('dialog', { name: '开发 2' })).getByText('#developer-2')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'orca.rolePill.archiveWorkerAria' })[0]!);
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '归档 Worker 开发 2？',
      description: 'orca.rolePill.archiveRemoteWorkerConfirmDesc: Mac Studio',
    })));
  });

  it.each(['tabs', 'dropdown'])('keeps edited labels visible for two Workers with the same built-in role in %s', async (layout) => {
    localStorage.setItem('orca-worker-list-layout-v1', layout);
    onTestFinished(() => { localStorage.removeItem('orca-worker-list-layout-v1'); });
    confirm.mockClear();
    const frontend = worker({ role: 'developer', label: 'frontend' });
    const backend = worker({
      workerId: 'worker-backend', sessionId: 'proxy-backend', role: 'developer', label: 'backend', focused: false,
    });
    render(<WorkerListToolbar
      worker={frontend}
      workers={[frontend, backend]}
      selectedWorkerId={frontend.workerId}
      activeWorkerCount={2}
      softLimit={4}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    const frontendTrigger = screen.getByRole('button', { name: '开发 #frontend' });
    if (layout === 'dropdown') fireEvent.click(frontendTrigger);
    const frontendRow = layout === 'dropdown'
      ? screen.getByRole('button', { name: /^开发\s*#frontend.*Opus 5\.5/ })
      : frontendTrigger;
    expect(screen.getByRole('button', { name: /^开发\s*#backend/ })).toBeTruthy();
    expect(within(frontendTrigger).getByText('frontend', { selector: '[aria-hidden="true"] > span' })).toBeTruthy();
    fireEvent.click(within(frontendRow.parentElement!).getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '归档 Worker 开发 #frontend？',
    })));
  });

  it('keeps the built-in role name from shrinking beside a long identifier', () => {
    localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
    onTestFinished(() => { localStorage.removeItem('orca-worker-list-layout-v1'); });
    const label = 'frontend-component-documentation';
    const developer = worker({ role: 'developer', label });
    const first = worker({ workerId: 'custom-a', sessionId: 'custom-a', role: '前端开发', label: 'frontend', focused: false });
    const second = worker({ workerId: 'custom-b', sessionId: 'custom-b', role: '前端开发', label: 'frontend-2', focused: false });
    render(<WorkerListToolbar
      worker={developer}
      workers={[developer, first, second]}
      selectedWorkerId={developer.workerId}
      activeWorkerCount={3}
      softLimit={4}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    const builtin = within(screen.getByRole('button', { name: `开发 #${label}` }));
    expect(builtin.getByText('开发').classList.contains('shrink-0')).toBe(true);
    expect(Array.from(builtin.getByText(label).classList)).toEqual(expect.arrayContaining(['min-w-0', 'truncate']));
    for (const name of ['前端开发 #frontend', '前端开发 #frontend-2']) {
      const role = within(screen.getByRole('button', { name })).getByText('前端开发');
      expect(role.classList.contains('shrink-0')).toBe(false);
    }
  });

  it('shows the short pill label and one full identifier in the details, and copies the raw value', async () => {
    localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
    onTestFinished(() => { localStorage.removeItem('orca-worker-list-layout-v1'); });
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    onTestFinished(() => {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    });
    const member = worker({ role: 'developer', label: 'developer-4-next' });
    render(<WorkerListToolbar
      worker={member}
      workers={[member]}
      selectedWorkerId={member.workerId}
      activeWorkerCount={1}
      softLimit={4}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    const name = '开发 #developer-4-next';
    const tab = screen.getByRole('button', { name });
    const visibleSuffix = within(tab).getByText('4-next');
    expect(visibleSuffix.parentElement?.getAttribute('aria-hidden')).toBe('true');
    vi.useFakeTimers();
    try {
      fireEvent(tab, Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' }));
      act(() => vi.advanceTimersByTime(250));
    } finally {
      vi.useRealTimers();
    }
    const details = within(screen.getByRole('dialog', { name }));
    expect(details.getByRole('heading', { name }).textContent).toBe('开发');
    expect(details.getAllByText('#developer-4-next')).toHaveLength(1);
    fireEvent.click(details.getByRole('button', { name: 'orca.rolePill.copyIdentifier' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('developer-4-next'));
  });

  it('retains a companion role in details when there is no Worker identifier', () => {
    const bot = { id: 'review-buddy', name: '审阅伙伴', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet' };
    const developer = worker({ role: 'developer', bot });
    const reviewer = worker({ workerId: 'b', sessionId: 'b', role: 'reviewer', focused: false, bot });
    render(<WorkerListToolbar
      worker={developer}
      workers={[developer, reviewer]}
      selectedWorkerId={developer.workerId}
      activeWorkerCount={2}
      softLimit={4}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    const name = '审阅伙伴 · 审查';
    const tab = screen.getByRole('button', { name });
    vi.useFakeTimers();
    try {
      fireEvent(tab, Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' }));
      act(() => vi.advanceTimersByTime(250));
    } finally {
      vi.useRealTimers();
    }
    const details = within(screen.getByRole('dialog', { name }));
    expect(details.getByRole('heading', { name }).textContent).toBe(name);
    expect(details.queryByText('orca.rolePill.identifier')).toBeNull();
  });

  it('shows distinct dropdown labels for the same Bot, model and execution computer', async () => {
    const bot = { id: 'review-buddy', name: '审阅伙伴', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet' };
    const executionDevice = {
      deviceId: 'studio', remoteSessionId: 'task-a', deviceName: 'Mac Studio', reachable: true, workingDir: null,
    };
    const first = worker({ role: 'developer', label: 'developer', bot, executionDevice });
    const second = worker({
      workerId: 'worker-b', sessionId: 'proxy-b', role: 'developer', label: 'developer-2', bot,
      executionDevice: { ...executionDevice, remoteSessionId: 'task-b' }, focused: false,
    });
    render(<RolePillDropdown
      worker={first}
      workers={[first, second]}
      selectedWorkerId={first.workerId}
      activeWorkerCount={2}
      onSwitchFocus={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `${bot.name} #developer` })); });
    const firstRow = screen.getByRole('button', { name: /^审阅伙伴\s*#developer\s*Mac Studio\s*Opus 5\.5/ });
    const secondRow = screen.getByRole('button', { name: /^审阅伙伴\s*#developer-2\s*Mac Studio\s*Opus 5\.5/ });
    expect(within(firstRow).getByText('#developer', { selector: '[aria-hidden="true"]' })).toBeTruthy();
    expect(within(secondRow).getByText('-2', { selector: '[aria-hidden="true"]' })).toBeTruthy();
  });

  it.each([
    { layout: 'tabs', isBot: true, labels: ['developer', 'reviewer'], names: ['#developer', '#reviewer'] },
    { layout: 'dropdown', isBot: true, labels: ['developer', 'reviewer'], names: ['#developer', '#reviewer'] },
    { layout: 'dropdown', isBot: true, labels: [null, null], names: ['开发', '审查'] },
    { layout: 'tabs', isBot: false, labels: ['developer', 'worker'], names: ['#developer', '#worker'] },
    { layout: 'dropdown', isBot: false, labels: ['developer', 'worker'], names: ['#developer', '#worker'] },
  ])('distinguishes same-name members using $names in $layout and in archive confirmations', async ({ layout, isBot, labels, names }) => {
    localStorage.setItem('orca-worker-list-layout-v1', layout);
    onTestFinished(() => { localStorage.removeItem('orca-worker-list-layout-v1'); });
    confirm.mockClear();
    const bot = isBot ? { id: 'review-buddy', name: '审阅伙伴', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet' } : undefined;
    const displayName = bot?.name ?? '开发';
    const executionDevice = {
      deviceId: 'studio', remoteSessionId: 'task-a', deviceName: 'Mac Studio', reachable: true, workingDir: null,
    };
    const developer = worker({ role: 'developer', label: labels[0] ?? null, bot, executionDevice });
    const reviewer = worker({
      workerId: 'worker-b', sessionId: 'proxy-b', role: isBot ? 'reviewer' : '开发', label: labels[1] ?? null, bot,
      executionDevice: { ...executionDevice, remoteSessionId: 'task-b' }, focused: false,
    });
    render(<WorkerListToolbar
      worker={developer}
      workers={[developer, reviewer]}
      selectedWorkerId={developer.workerId}
      activeWorkerCount={2}
      softLimit={4}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    const expectedNames = names.map((name) => `${displayName}${name.startsWith('#') ? ' ' : ' · '}${name}`);
    if (layout === 'tabs') {
      for (const name of expectedNames) expect(screen.getByRole('button', { name })).toBeTruthy();
      const tab = screen.getByRole('button', { name: expectedNames[1] });
      vi.useFakeTimers();
      try {
        fireEvent(tab, Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' }));
        act(() => vi.advanceTimersByTime(250));
      } finally {
        vi.useRealTimers();
      }
      const details = screen.getByRole('dialog', { name: expectedNames[1] });
      expect(within(details).getByText(`#${labels[1]}`)).toBeTruthy();
      fireEvent.keyDown(details, { key: 'Escape' });
    }
    const triggerName = layout === 'tabs' ? 'orca.rolePill.layoutMenuLabel' : expectedNames[0];
    for (const name of names) {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: triggerName })); });
      const row = screen.getByRole('button', { name: new RegExp(`^${displayName}\\s*${name}\\s*Mac Studio\\s*Opus 5\\.5`) });
      fireEvent.click(within(row.parentElement!).getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' }));
    }
    expect(confirm.mock.calls.map(([options]) => options.title)).toEqual(expectedNames.map((name) => `归档 Worker ${name}？`));
    expect(confirm.mock.calls.map(([options]) => options.description)).toEqual([
      'orca.rolePill.archiveRemoteWorkerConfirmDesc: Mac Studio',
      'orca.rolePill.archiveRemoteWorkerConfirmDesc: Mac Studio',
    ]);
  });

  it.each([
    {
      computer: 'the local computer',
      executionDevice: undefined,
      worktreeBranch: 'cindy/local',
      description: 'newChat.collaboration.archiveWorkerConfirmDesc',
    },
    {
      computer: 'Mac Studio',
      executionDevice: { deviceId: 'studio', remoteSessionId: 'task-studio', deviceName: 'Mac Studio', reachable: false, workingDir: null },
      worktreeBranch: undefined,
      description: 'orca.rolePill.archiveRemoteWorkerConfirmDesc: Mac Studio',
    },
    {
      computer: 'Mac Studio with an owned worktree',
      executionDevice: { deviceId: 'studio', remoteSessionId: 'task-studio', deviceName: 'Mac Studio', reachable: false, workingDir: null },
      worktreeBranch: 'cindy/remote',
      description: 'orca.rolePill.archiveRemoteOwnedWorktreeConfirmDesc: Mac Studio',
    },
  ])('distinguishes two Bot instances with the same name on $computer when archiving', async ({ executionDevice, worktreeBranch, description }) => {
    localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
    onTestFinished(() => { localStorage.removeItem('orca-worker-list-layout-v1'); });
    confirm.mockClear();
    const bot = { id: 'review-buddy', name: '审阅伙伴', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet' };
    const first = worker({ role: bot.name, label: 'worker', bot, executionDevice, worktreeBranch });
    const second = worker({
      workerId: 'worker-b', sessionId: 'proxy-b', role: bot.name, label: 'worker-2', bot, executionDevice, worktreeBranch, focused: false,
    });
    render(<WorkerListToolbar
      worker={first}
      workers={[first, second]}
      selectedWorkerId={first.workerId}
      activeWorkerCount={2}
      softLimit={4}
      hardLimit={8}
      onSwitchFocus={vi.fn()}
      onOpenCreate={vi.fn()}
      onArchiveWorker={vi.fn()}
    />);
    const tabs = screen.getAllByRole('button', { name: /^审阅伙伴 #worker(?:-2)?$/ });
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) {
      fireEvent.click(within(tab.parentElement!).getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' }));
    }
    await waitFor(() => expect(confirm.mock.calls.map(([options]) => ({
      title: options.title,
      description: options.description,
    }))).toEqual([
      { title: '归档 Worker 审阅伙伴 #worker？', description },
      { title: '归档 Worker 审阅伙伴 #worker-2？', description },
    ]));
  });

  it('lists the remote project, execution device and model on separate lines', async () => {
    const invoke = vi.fn(async () => ({
      id: 'remote-a', workspaceKind: 'project', projectDir: '/projects/transcription', workingDir: '/scratch/checkout',
    }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { deviceLink: { invoke } };
    const current = worker({
      label: 'transcriber-2',
      executionDevice: {
        deviceId: 'mac-mini',
        remoteSessionId: 'remote-a',
        deviceName: 'Mac mini',
        reachable: true,
        workingDir: '/scratch/checkout',
      },
    });
    openMenu(current, [current, worker({ workerId: 'worker-b', sessionId: 'session-b', label: 'transcriber' })]);
    const project = await screen.findByText('transcription', { exact: true });
    const row = project.closest('button')!;
    const metadata = row.querySelector('[data-worker-metadata]')!;
    expect([...metadata.children].map((line) => line.textContent?.trim())).toEqual([
      'transcription', 'Mac mini', expect.stringContaining('Opus 5.5'),
    ]);
    expect(within(row).getByText('#transcriber-2')).toBeTruthy();
    expect(within(row).getByRole('img', { name: 'Claude' })).toBeTruthy();
    expect(screen.queryByText('orca.rolePill.deviceUnreachable')).toBeNull();
  });

  it('shows that status is unavailable instead of the model while unreachable', () => {
    const invoke = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = { deviceLink: { invoke } };
    openMenu(
      worker({
        executionDevice: {
          deviceId: 'mac-mini',
          remoteSessionId: 'remote-a',
          deviceName: null,
          reachable: false,
          workingDir: '/workspaces/former-project',
        },
      }),
    );
    const unavailable = screen.getByText('orca.rolePill.deviceUnreachable');
    expect(unavailable.textContent).toBe('orca.rolePill.deviceUnreachable');
    expect(unavailable.previousElementSibling?.textContent).toBe('orca.rolePill.unknownDevice');
    expect(screen.queryByText('Opus 5.5')).toBeNull();
    expect(screen.queryByText(/effortLevels\.high/)).toBeNull();
    expect(screen.queryByText('former-project')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('removes the remote project label on reopen when the task keeps its directory but leaves the project', async () => {
    const workingDir = '/workspaces/former-project';
    const getSession = vi.fn()
      .mockResolvedValueOnce({ id: 'remote-a', workspaceKind: 'project', workingDir })
      .mockResolvedValueOnce({ id: 'remote-a', workspaceKind: 'dialogue', workingDir });
    const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown) => {
      if (channel === 'local-db:sessions:get') return getSession(deviceId, channel, args);
      return { providers: [] };
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = { deviceLink: { invoke } };
    openMenu(worker({
      modelGroupRouteName: 'Transcription route',
      executionDevice: {
        deviceId: 'mac-mini', remoteSessionId: 'remote-a', deviceName: 'Mac mini', reachable: true, workingDir,
      },
    }));
    expect(await screen.findByText('former-project')).toBeTruthy();
    const trigger = screen.getByRole('button', { name: 'transcriber' });
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    await act(async () => {});
    expect(getSession.mock.calls).toEqual([
      ['mac-mini', 'local-db:sessions:get', ['remote-a']],
      ['mac-mini', 'local-db:sessions:get', ['remote-a']],
    ]);
    expect(screen.queryByText('former-project')).toBeNull();
    expect(screen.getByText('Mac mini')).toBeTruthy();
  });

  it('explains that archiving keeps the task on the execution device', async () => {
    openMenu(
      worker({
        executionDevice: {
          deviceId: 'mac-mini',
          remoteSessionId: 'remote-a',
          deviceName: 'Mac mini',
          reachable: true,
          workingDir: null,
        },
      }),
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'orca.rolePill.archiveWorkerAria' })[0]!);
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls.at(-1)![0].description).toBe(
      'orca.rolePill.archiveRemoteWorkerConfirmDesc: Mac mini',
    );
  });

  it('leaves local workers unchanged', () => {
    openMenu(worker());
    expect(screen.queryByText('orca.rolePill.unknownDevice')).toBeNull();
    expect(screen.getAllByText('Opus 5.5').length).toBeGreaterThan(0);
  });
  it('navigates the detail pencil and copy action before returning to the stable capsule', () => {
    localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
    onTestFinished(() => { localStorage.removeItem('orca-worker-list-layout-v1'); });
    const member = worker({ role: 'developer', label: 'developer-2' });
    const onEdit = vi.fn(() => expect(document.activeElement).toBe(tab));
    const toolbar = (canEdit: boolean) => <WorkerListToolbar worker={member} workers={[member]}
      selectedWorkerId={member.workerId} activeWorkerCount={1} softLimit={4} hardLimit={8}
      onSwitchFocus={vi.fn()} onOpenCreate={vi.fn()} onArchiveWorker={vi.fn()} onEditWorker={canEdit ? onEdit : undefined} />;
    const view = render(toolbar(true));
    const tab = screen.getByRole('button', { name: '开发 2' });
    const hover = () => {
      vi.useFakeTimers();
      try {
        fireEvent(tab, Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' }));
        act(() => vi.advanceTimersByTime(250));
      } finally {
        vi.useRealTimers();
      }
    };
    hover();
    const dialog = within(screen.getByRole('dialog', { name: '开发 2' }));
    const edit = dialog.getByRole('button', { name: 'orca.rolePill.editWorkerAria' });
    const copy = dialog.getByRole('button', { name: 'orca.rolePill.copyIdentifier' });
    fireEvent.keyDown(tab, { key: 'Tab' });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(edit, { key: 'Tab' });
    expect(document.activeElement).toBe(copy);
    fireEvent.keyDown(copy, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(edit, { key: 'Escape' });
    expect(document.activeElement).toBe(tab);
    expect(screen.queryByRole('dialog')).toBeNull();
    hover();
    fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.editWorkerAria' }));
    expect(onEdit).toHaveBeenCalledWith(member.workerId, expect.any(Function));
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(toolbar(false));
    hover();
    expect(screen.queryByRole('button', { name: 'orca.rolePill.editWorkerAria' })).toBeNull();
  });

  it('restores the pencil opener after closing in a hidden window without an animation event', async () => {
    localStorage.setItem('orca-worker-list-layout-v1', 'tabs');
    onTestFinished(() => { localStorage.removeItem('orca-worker-list-layout-v1'); });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const getComputedStyle = window.getComputedStyle.bind(window);
    const styles = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
      const style = getComputedStyle(element, pseudoElement);
      if (element.matches('.modal-scrim, .modal-panel')) {
        Object.defineProperty(style, 'animationName', {
          get: () => element.getAttribute('data-state') === 'closed' ? 'modal-fade-out' : 'modal-panel-in',
        });
      }
      return style;
    });
    onTestFinished(() => { visibility.mockRestore(); styles.mockRestore(); });

    const member = worker({ role: 'developer', label: 'developer-2' });
    function Harness() {
      const [restoreFocus, setRestoreFocus] = useState<(() => void) | undefined>();
      return <>
        <WorkerListToolbar worker={member} workers={[member]} selectedWorkerId={member.workerId}
          activeWorkerCount={1} softLimit={4} hardLimit={8} onSwitchFocus={vi.fn()}
          onOpenCreate={vi.fn()} onArchiveWorker={vi.fn()} onEditWorker={(_, restore) => setRestoreFocus(() => restore)} />
        <EditWorkerPopover open={!!restoreFocus} worker={member} restoreFocus={restoreFocus}
          onClose={() => setRestoreFocus(undefined)} onSave={async () => true} />
      </>;
    }

    render(<Harness />);
    const tab = screen.getByRole('button', { name: '开发 2' });
    const matches = tab.matches.bind(tab);
    const focusVisible = vi.spyOn(tab, 'matches').mockImplementation(selector => selector === ':focus-visible' || matches(selector));
    onTestFinished(() => { focusVisible.mockRestore(); });
    act(() => tab.focus());
    const pencil = within(screen.getByRole('dialog', { name: '开发 2' })).getByRole('button', { name: 'orca.rolePill.editWorkerAria' });
    pencil.focus();
    fireEvent.click(pencil);
    const dialog = await screen.findByRole('dialog', { name: 'orca.editWorker.title' });
    const scrim = dialog.closest('.modal-scrim');
    expect(scrim).toBeTruthy();
    const close = within(dialog).getByRole('button', { name: 'orca.editWorker.closeAria' });
    close.focus();
    expect(document.activeElement).toBe(close);
    fireEvent.click(close);

    expect(scrim?.isConnected).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(tab));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

});

describe('Worker project badge device boundary', () => {
  afterEach(() => {
    cleanup();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });
  it.each(['controlled-lead', 'execution-device', 'local'])(
    'reads the project from the right computer for %s',
    async (location) => {
      const projectLabel = vi
        .fn()
        .mockResolvedValue({ name: 'other-project', path: '/other-project' });
      const invoke = vi.fn(async (device: string, channel: string, _args: unknown[]) => {
        switch (channel) {
          case 'local-db:sessions:get':
            return device === 'execution-pc'
              ? { id: 'remote-worker', workspaceKind: 'project', projectDir: '/remote-project' }
              : { id: 'proxy-a', workspaceKind: 'project', projectDir: '/projects/lead-project', workingDir: '/scratch/worker-checkout' };
          case 'maker:get-capabilities':
            return { availableModels: [], effortLevels: [], permissionModes: [], hasFastMode: false };
          case 'maker:provider:list':
            return { providers: [], order: [] };
          default:
            throw new Error(`Unexpected channel: ${channel}`);
        }
      });
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        localDb: { orcaWorkflows: { projectLabel } },
        deviceLink: { invoke },
      };
      const current = worker(
        location === 'execution-device'
          ? {
              executionDevice: {
                deviceId: 'execution-pc',
                remoteSessionId: 'remote-worker',
                deviceName: 'Execution PC',
                reachable: true,
                workingDir: '/remote-project',
              },
            }
          : {},
      );
      if (location === 'controlled-lead') {
        remoteProjectsStore.pinSessionOrigin('controlled-pc', 'lead');
        remoteProjectsStore.pinSessionOrigin('controlled-pc', current.sessionId);
      }
      openMenu(current);
      await act(async () => {});
      if (location === 'local') {
        expect(projectLabel).toHaveBeenCalledWith(current.sessionId);
        expect(screen.getAllByText('other-project').length).toBeGreaterThan(0);
        expect(invoke).not.toHaveBeenCalled();
      } else {
        expect(projectLabel).not.toHaveBeenCalled();
        expect(screen.queryByText('other-project')).toBeNull();
        expect(screen.getAllByText('Opus 5.5').length).toBeGreaterThan(0);
        if (location === 'controlled-lead') {
          expect(invoke).toHaveBeenCalledExactlyOnceWith('controlled-pc', 'local-db:sessions:get', [current.sessionId]);
          expect(screen.getByText('lead-project')).toBeTruthy();
        } else {
          const projectReads = invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get');
          expect(projectReads).toEqual([['execution-pc', 'local-db:sessions:get', ['remote-worker']]]);
          expect(invoke.mock.calls.map(([device, channel]) => [device, channel]).sort()).toEqual([
            ['execution-pc', 'local-db:sessions:get'],
            ['execution-pc', 'maker:get-capabilities'],
            ['execution-pc', 'maker:provider:list'],
          ]);
          expect(screen.getByText('remote-project')).toBeTruthy();
        }
      }
    },
  );

  it('uses the engine icon and name from the Lead computer under Device Link', async () => {
    const REMOTE_ICON = 'data:image/png;base64,UkVNT1RF';
    const engines = (name: string, iconDataUrl: string) => [{
      key: 'dsh-acp:dsh', providerId: 'acp-plugin:dsh-acp:dsh', ghostId: 'dsh-acp', harnessId: 'dsh', name,
      availability: { state: 'available' }, models: [], iconDataUrl,
    }];
    const invoke = vi.fn(async () => engines('Remote DSH', REMOTE_ICON));
    const listPluginEngines = vi.fn(async () => engines('Local DSH', 'data:image/png;base64,TE9DQUw='));
    const host = window as unknown as { electronAPI?: unknown };
    host.electronAPI = {
      deviceLink: { invoke },
      maker: { listPluginEngines, onPluginEnginesChanged: () => () => {} },
    };
    onTestFinished(() => {
      delete host.electronAPI;
      resetPluginEnginesStoreForTests();
    });
    const toolbar = (current: WorkerInfo) => (
      <WorkerListToolbar
        worker={current}
        workers={[current]}
        selectedWorkerId={current.workerId}
        activeWorkerCount={1}
        softLimit={4}
        hardLimit={8}
        onSwitchFocus={vi.fn()}
        onOpenCreate={vi.fn()}
        onArchiveWorker={vi.fn()}
        pluginEngineDeviceId="controlled-pc"
      />
    );
    const current = worker({ agent: 'acp', providerId: 'acp-plugin:dsh-acp:dsh' });
    const { rerender } = render(toolbar(current));
    await waitFor(() => {
      const icons = [...document.querySelectorAll('img[alt=""]')];
      expect(icons.length).toBeGreaterThan(0);
      expect(icons.map((icon) => icon.getAttribute('src'))).toEqual(icons.map(() => REMOTE_ICON));
    });
    const trigger = screen.getByRole('button', { name: 'transcriber' });
    vi.useFakeTimers();
    try {
      const hover = Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' });
      fireEvent(trigger, hover);
      act(() => vi.advanceTimersByTime(250));
    } finally {
      vi.useRealTimers();
    }
    const details = within(screen.getByRole('dialog', { name: 'transcriber' }));
    expect(details.getByText('Remote DSH')).toBeTruthy();
    rerender(toolbar({ ...current, providerId: 'acp-plugin:uninstalled:engine' }));
    expect(details.getByText('orca.rolePill.status.running').parentElement?.textContent).toBe(
      'orca.rolePill.status.running',
    );
    expect(invoke).toHaveBeenCalledExactlyOnceWith('controlled-pc', 'maker:list-plugin-engines', []);
    expect(listPluginEngines).not.toHaveBeenCalled();
  });
});
