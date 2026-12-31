// @vitest-environment jsdom

import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';
import type { SessionReference } from '../../shared/sessionReference';

import * as deviceDirectory from '@/features/device-link/useDeviceLinkDeviceList';
import { SchedulerPage } from '@/features/scheduler/SchedulerPage';
import { ScheduleFormDialog } from '@/features/scheduler/components/ScheduleFormDialog';
import { pluginScheduleNavigationState } from '@/features/scheduler/lib/pluginScheduleCreateIntent';

const createSchedule = vi.fn();
const modelFixtures = vi.hoisted(() => ({
  providers: [] as ProviderView[],
  loading: false,
  sessionReferences: new Map<string, SessionReference>(),
}));
const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
const confirmMocks = vi.hoisted(() => ({
  confirm: vi.fn<(options?: { title?: string; description?: string }) => Promise<boolean>>(
    async () => true,
  ),
  confirmThree: vi.fn<() => Promise<'confirm' | 'tertiary' | 'cancel'>>(
    async () => 'cancel',
  ),
}));
const localSchedulesFixture = vi.hoisted(() => ({
  schedules: [] as Schedule[],
  refresh: vi.fn(async () => undefined),
}));
vi.mock('@/lib/toast', () => ({ toast: toastMocks }));
const localStorageData = new Map<string, string>();
const routerMocks = vi.hoisted(() => ({
  location: {
    pathname: '/cc-agent/scheduled',
    search: '',
    state: null as unknown,
  },
  navigate: vi.fn(),
}));

const template: ScheduleTemplate = {
  id: 'review-template',
  name: 'Review Template',
  description: 'Open a prefilled automation form',
  category: 'dev-automation',
  source: 'builtin',
  prompt: 'Check open pull requests',
  cronExpr: '30 10 * * 1',
  timezone: 'Asia/Shanghai',
  recurring: true,
  agentKind: 'claude-code',
  notify: { desktop: true, feishu: false },
};

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn(),
  },
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      if (values?.items != null) return `${key}:${String(values.items)}`;
      if (values?.count != null) return `${key}:${String(values.count)}`;
      return key;
    },
    i18n: { language: 'en', getResource: () => undefined },
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => routerMocks.location,
  useNavigate: () => routerMocks.navigate,
}));

vi.mock('@radix-ui/react-dialog', async () => {
  const React = await import('react');
  const DialogContext = React.createContext(false);

  return {
    Root: ({ open, children }: { open: boolean; children: ReactNode }) =>
      React.createElement(DialogContext.Provider, { value: open }, open ? children : null),
    Portal: ({ children }: { children: ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    Overlay: (props: Record<string, unknown>) => React.createElement('div', props),
    Content: ({
      children,
      ...props
    }: {
      children: ReactNode;
      onPointerDownOutside?: unknown;
      onInteractOutside?: unknown;
      onEscapeKeyDown?: unknown;
    }) => {
      delete props.onPointerDownOutside;
      delete props.onInteractOutside;
      delete props.onEscapeKeyDown;
      return React.createElement('div', { ...props, role: 'dialog' }, children);
    },
    Title: ({ children, ...props }: { children: ReactNode }) =>
      React.createElement('h2', props, children),
  };
});

vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ leadAgentDeviceId: null, devices: [] }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({
    confirm: confirmMocks.confirm,
    confirmThree: confirmMocks.confirmThree,
  }),
}));

vi.mock('@/components/ui/tooltip', async () => {
  const React = await import('react');
  return {
    Tip: ({ children }: { children: ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('@/features/scheduler/hooks/useSchedules', () => ({
  useSchedules: () => ({
    schedules: localSchedulesFixture.schedules,
    runningById: {},
    loading: false,
    error: null,
    refresh: localSchedulesFixture.refresh,
  }),
}));

vi.mock('@/features/scheduler/hooks/useDeleteScheduleWithSessions', () => ({
  useDeleteScheduleWithSessions: () => ({
    requestDeleteSchedule: vi.fn(),
    deleteScheduleDialog: null,
  }),
}));

vi.mock('@/features/scheduler/hooks/useScheduleUnreadRunCounts', () => ({
  useScheduleUnreadRunCounts: () => new Map(),
  useMultiDeviceScheduleUnreadRunCounts: () => new Map(),
}));

vi.mock('@/features/scheduler/hooks/useSessionReferences', () => ({
  useSessionReferences: () => modelFixtures.sessionReferences,
}));

vi.mock('@/hooks/useFeishuBot', () => ({
  useFeishuBot: () => ({ status: 'disconnected' }),
}));

vi.mock('@/hooks/useProjectPickerOptions', () => ({
  useProjectPickerOptions: () => [],
}));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  useAgentCapabilities: (agentKind: string) => ({
    capabilities: {
      availableModels: [
        ...(agentKind === 'codex' ? [{
          id: 'gpt-5.5', displayName: 'GPT 5.5', efforts: ['high'], defaultEffort: 'high',
        }] : []),
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6',
          efforts: ['medium', 'high'],
          defaultEffort: 'medium',
        },
        {
          id: 'claude-opus-4-9',
          displayName: 'Claude Opus 4.9',
          efforts: ['medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
      hasFastMode: agentKind === 'codex',
    },
  }),
}));

vi.mock('@/hooks/useAvailableAgents', () => ({
  useAvailableAgents: () => ({ availableVendors: new Set(['cc', 'codex', 'pi']), loaded: true }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: modelFixtures.providers, loading: modelFixtures.loading }),
}));

vi.mock('@/state/newMakerDraft', () => ({
  getPersistedVendorModel: () => '',
  getDraft: () => ({ lastByVendor: {}, modelChosenByVendor: {} }),
}));

const DEFAULT_CLAUDE_PROVIDER = {
  id: 'xd', name: 'Cindy', source: 'builtin', connected: true, agents: ['claude-code'],
  auth: { method: 'oauth' }, access: { kind: 'managed' },
  routing: { 'claude-code': { upstream: 'https://gateway.example', authStrategy: 'none' } },
  models: { 'claude-code': [{
    id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000, sortOrder: 0,
    efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: false, status: 'active',
  }] },
} as unknown as ProviderView;

vi.mock('@/features/scheduler/components/ScheduleChips', async () => {
  const React = await import('react');
  return {
    ModelEffortChip: ({ modelValue, agentKind, fastMode, onChangeFast }: {
      modelValue: string; agentKind: string; fastMode?: boolean; onChangeFast?: (enabled: boolean) => void;
    }) =>
      React.createElement(React.Fragment, null,
        React.createElement('div', { 'data-testid': 'agent-kind' }, agentKind),
        React.createElement('div', { 'data-testid': 'model-value' }, modelValue),
        React.createElement('button', {
          type: 'button', 'aria-label': 'Toggle Fast',
          onClick: () => onChangeFast?.(!fastMode),
        })),
    ProjectChip: ({ value }: { value: string }) =>
      React.createElement('div', { 'data-testid': 'schedule-working-dir' }, value),
    ScheduleChip: ({ cronExpr }: { cronExpr: string }) =>
      React.createElement('div', { 'data-testid': 'cron-expr' }, cronExpr),
    ScheduleSettingsButton: () => React.createElement('button', { type: 'button' }),
    ThreadPickerInline: () => React.createElement('div'),
  };
});

beforeEach(() => {
  modelFixtures.providers = [DEFAULT_CLAUDE_PROVIDER];
  modelFixtures.loading = false;
  modelFixtures.sessionReferences.clear();
  localSchedulesFixture.schedules = [];
  confirmMocks.confirm.mockReset();
  confirmMocks.confirm.mockResolvedValue(true);
  confirmMocks.confirmThree.mockReset();
  confirmMocks.confirmThree.mockResolvedValue('cancel');
  toastMocks.success.mockClear();
  toastMocks.warning.mockClear();
  toastMocks.error.mockClear();
  toastMocks.info.mockClear();
  createSchedule.mockImplementation(async (input) => ({ id: 'created-schedule', ...input }));
  routerMocks.location.pathname = '/cc-agent/scheduled';
  routerMocks.location.search = '';
  routerMocks.location.state = null;
  localStorageData.clear();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: vi.fn((key: string) => localStorageData.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        localStorageData.set(key, value);
      }),
      removeItem: vi.fn((key: string) => {
        localStorageData.delete(key);
      }),
    },
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    wecomGroupNotification: {
      getState: vi.fn(async () => ({ configured: false })),
      saveAndTest: vi.fn(),
      test: vi.fn(),
      clear: vi.fn(),
    },
    maker: {
      schedule: {
        listTemplates: vi.fn(async () => [template]),
        create: createSchedule,
        update: vi.fn(),
        runNow: vi.fn(),
        onEvent: vi.fn(() => vi.fn()),
        webhookReceiver: vi.fn(async () => 'unavailable'),
      },
      projectAutomation: {
        upsertSchedule: vi.fn(),
      },
    },
    openPath: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Scheduler template entry', () => {
  it.each([
    ['blank form', 'scheduler.button.newAutomation'],
    ['template', /Review Template/],
  ] as const)('preserves the workspace from the automation page link for %s', async (_entry, name) => {
    const workingDir = '/projects/partner workspace';
    routerMocks.location.search = `?workingDir=${encodeURIComponent(workingDir)}`;
    render(createElement(SchedulerPage));

    fireEvent.click((await screen.findAllByRole('button', { name }))[0]!);

    await waitFor(() => expect(screen.getByTestId('schedule-working-dir').textContent).toBe(workingDir));
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it('opens a recommended template as a prefilled create form', async () => {
    render(createElement(SchedulerPage));

    fireEvent.click(await screen.findByRole('button', { name: /Review Template/ }));

    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByDisplayValue('Review Template')).toBeTruthy();
    expect(screen.getByDisplayValue('Check open pull requests')).toBeTruthy();
    expect(screen.getByTestId('cron-expr').textContent).toBe('30 10 * * 1');
    expect(screen.getByTestId('agent-kind').textContent).toBe('claude-code');
    expect(screen.getByTestId('model-value').textContent).toBe('claude-sonnet-4-6');

    fireEvent.click(
      screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }),
    );

    await waitFor(() => expect(createSchedule).toHaveBeenCalledTimes(1));
    expect(createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Review Template',
        prompt: 'Check open pull requests',
        cronExpr: '30 10 * * 1',
        timezone: 'Asia/Shanghai',
        recurring: true,
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        providerId: 'xd',
        notify: { desktop: true, feishu: false, wecomGroup: false },
      }),
    );
  });

  it('插件请求打开预填的创建表单,但不创建任务', async () => {
    routerMocks.location.state = pluginScheduleNavigationState({
      kind: 'plugin-schedule-draft',
      requestId: 'plugin-req-1',
      ghostId: 'codex-reset-planner',
      ghostName: 'Codex 重置管家',
      name: 'Codex 重置提醒',
      prompt: '检查本机 Codex 重置时间,快到了就提醒我。',
      intervalMs: 3_600_000,
    });

    render(createElement(SchedulerPage));

    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByDisplayValue('Codex 重置提醒')).toBeTruthy();
    expect(screen.getByDisplayValue('检查本机 Codex 重置时间,快到了就提醒我。')).toBeTruthy();
    expect(createSchedule).not.toHaveBeenCalled();
    expect(routerMocks.navigate).toHaveBeenCalledWith('/cc-agent/scheduled', {
      replace: true,
      state: null,
    });
  });

  it('表单已打开且已修改时,新的插件请求不覆盖用户输入,只提示', async () => {
    routerMocks.location.state = pluginScheduleNavigationState({
      kind: 'plugin-schedule-draft',
      requestId: 'plugin-req-first',
      ghostId: 'sign-board',
      ghostName: '签字门看板',
      name: '插件预填的名字',
      prompt: '第一次请求的提示词。',
    });

    const view = render(createElement(SchedulerPage));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

    const nameInput = screen.getByDisplayValue('插件预填的名字');
    fireEvent.change(nameInput, { target: { value: '用户自己改的名字' } });
    expect(screen.getByDisplayValue('用户自己改的名字')).toBeTruthy();

    routerMocks.location.state = pluginScheduleNavigationState({
      kind: 'plugin-schedule-draft',
      requestId: 'plugin-req-second',
      ghostId: 'codex-reset-planner',
      ghostName: 'Codex 重置管家',
      name: '第二次请求的名字',
      prompt: '第二次请求的提示词。',
    });
    view.rerender(createElement(SchedulerPage));

    await waitFor(() =>
      expect(toastMocks.warning).toHaveBeenCalledWith(
        'scheduler.toast.pluginDraftIgnoredFormOpen',
      ),
    );
    expect(screen.getByDisplayValue('用户自己改的名字')).toBeTruthy();
    expect(screen.queryByDisplayValue('第二次请求的名字')).toBeNull();
    expect(screen.queryByDisplayValue('第二次请求的提示词。')).toBeNull();
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it('插件请求:用户不碰模型 chip 直接保存,存下的模型与表单显示的一致', async () => {
    const REMEMBERED = 'claude-opus-4-9';
    const provider = structuredClone(DEFAULT_CLAUDE_PROVIDER);
    provider.models['claude-code']!.push({ ...provider.models['claude-code']![0], id: REMEMBERED });
    modelFixtures.providers = [provider];
    expect(REMEMBERED).not.toBe('claude-sonnet-4-6');
    localStorageData.set(
      'xdt:scheduleFormPrefs:v1',
      JSON.stringify({
        agentKind: 'claude-code',
        workspaceKind: 'dialogue',
        workingDir: '',
        useWorktree: false,
        lastByAgent: {
          'claude-code': { model: REMEMBERED, providerId: '', effort: '', fastMode: false },
        },
      }),
    );

    routerMocks.location.state = pluginScheduleNavigationState({
      kind: 'plugin-schedule-draft',
      requestId: 'plugin-model-default',
      ghostId: 'codex-reset-planner',
      ghostName: 'Codex 重置管家',
      name: 'Codex 重置提醒',
      prompt: '检查重置时间,快到了提醒我。',
      intervalMs: 3_600_000,
    });

    render(createElement(SchedulerPage));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

    expect(screen.getByTestId('model-value').textContent).toBe(REMEMBERED);

    fireEvent.click(
      screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }),
    );

    await waitFor(() => expect(createSchedule).toHaveBeenCalled());
    expect(createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ model: REMEMBERED, agentKind: 'claude-code' }),
    );
  });
});

it('keeps a remote schedule when promotion loads its script execution mode', async ({ onTestFinished }) => {
  vi.stubGlobal('CSS', { escape: String });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const deviceId = 'peer';
  const devices = vi.spyOn(deviceDirectory, 'useDeviceLinkDeviceList').mockReturnValue([{
    deviceId, name: 'Remote desktop', platform: 'linux', appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
  }]);
  onTestFinished(() => devices.mockRestore());
  const schedule: Schedule = {
    id: 'remote-script', name: 'Remote script', prompt: '', source: 'user',
    kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false,
    agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', useWorktree: false,
    notify: { desktop: false, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
  };
  const selected = { ...schedule, id: 'selected', name: 'Selected task' };
  const full: Schedule = {
    ...schedule, prompt: 'Check the project', executionMode: 'script',
    scriptConfig: { command: 'echo ok', capabilities: [] },
  };
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === 'maker:schedule:list') return [selected, { ...schedule, summaryOnly: true }];
    if (channel === 'maker:schedule:get' && args[0] === schedule.id) return full;
    return null;
  });
  Object.assign(window.electronAPI, {
    deviceLink: { invoke },
    localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
  });
  routerMocks.location.search = `?device=${deviceId}&focus=${selected.id}`;
  render(createElement(SchedulerPage));

  fireEvent.contextMenu(await screen.findByText(schedule.name));
  const promote = await screen.findByRole('menuitem', { name: 'scheduler.list.promote.menu' });
  expect(invoke).not.toHaveBeenCalledWith(deviceId, 'maker:schedule:get', [schedule.id]);
  await act(async () => { fireEvent.click(promote); });

  expect(invoke).toHaveBeenCalledWith(deviceId, 'maker:schedule:get', [schedule.id]);
  const channels = invoke.mock.calls.map(([, channel]) => channel);
  expect.soft(channels).not.toContain('maker:project-automation:upsert-schedule');
  expect.soft(channels).not.toContain('maker:schedule:delete');
  expect(toastMocks.warning).toHaveBeenCalledWith('scheduler.list.promote.script');
});

describe('schedule conversion between personal and project automation', () => {
  const dummySelected: Schedule = {
    id: 'selected-anchor',
    name: 'Selected Anchor',
    prompt: 'Anchor',
    source: 'user',
    kind: 'cron',
    cronExpr: '0 8 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'project',
    workingDir: '/repo',
    useWorktree: false,
    notify: { desktop: false, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  };

  it('asks for confirmation before promoting a personal schedule with unsupported features and aborts on cancel', async ({ onTestFinished }) => {
    vi.stubGlobal('CSS', { escape: String });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const personal: Schedule = {
      id: 'personal-rich',
      name: 'Rich Personal Task',
      prompt: 'Monitor PR and notify group',
      source: 'user',
      kind: 'cron',
      cronExpr: '*/15 * * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'codex',
      workspaceKind: 'project',
      workingDir: '/repo',
      useWorktree: false,
      persistentSession: false,
      targetSessionId: 'bound-sess-1',
      prTrigger: { url: 'https://github.com/org/repo/pull/1', change: 'any' },
      preRunPlugin: { pluginId: 'local/check-plugin', onFailure: 'skip' },
      groupDelivery: { groupId: '11111111-1111-4111-8111-111111111111', sender: 'assistant' },
      notify: { desktop: true, feishu: false },
      status: 'paused',
      createdAt: 1,
      updatedAt: 1,
    };
    localSchedulesFixture.schedules = [dummySelected, personal];
    routerMocks.location.search = `?focus=${dummySelected.id}`;
    const upsertSchedule = vi.fn(async () => ({ workingDir: '/repo', inserted: 1, updated: 0, deleted: 0, skipped: null }));
    const deleteSchedule = vi.fn(async () => undefined);
    const pauseSchedule = vi.fn(async () => ({ ...personal, status: 'paused' }));
    const listSchedules = vi.fn(async () => [dummySelected, personal]);
    Object.assign(window.electronAPI, {
      gitContext: {
        onGithubConnected: vi.fn(() => vi.fn()),
        getGithubStatus: vi.fn(async () => ({ connected: false })),
      },
      maker: {
        ...window.electronAPI.maker,
        schedule: {
          ...window.electronAPI.maker.schedule,
          list: listSchedules,
          delete: deleteSchedule,
          pause: pauseSchedule,
        },
        projectAutomation: {
          upsertSchedule,
          removeSchedule: vi.fn(),
        },
      },
      localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
    });
    confirmMocks.confirm.mockResolvedValueOnce(false);
    render(createElement(SchedulerPage));

    fireEvent.contextMenu(await screen.findByText(personal.name));
    const promote = await screen.findByRole('menuitem', { name: 'scheduler.list.promote.menu' });
    await act(async () => { fireEvent.click(promote); });

    expect(confirmMocks.confirm).toHaveBeenCalledTimes(1);
    const confirmArgs = confirmMocks.confirm.mock.calls[0]?.[0];
    expect(confirmArgs?.description).toContain('scheduler.list.promote.unsupported.prTrigger');
    expect(confirmArgs?.description).toContain('scheduler.list.promote.unsupported.preRunPlugin');
    expect(confirmArgs?.description).toContain('scheduler.list.promote.unsupported.groupDelivery');
    expect(confirmArgs?.description).toContain('scheduler.list.promote.unsupported.targetSession');
    expect(upsertSchedule).not.toHaveBeenCalled();
    expect(deleteSchedule).not.toHaveBeenCalled();
  });

  it('preserves paused state when promoting a personal schedule and keeps the new copy if deleting the original fails', async ({ onTestFinished }) => {
    vi.stubGlobal('CSS', { escape: String });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const personal: Schedule = {
      id: 'personal-paused',
      name: 'Paused Personal Task',
      prompt: 'Check build',
      source: 'user',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/repo',
      useWorktree: false,
      persistentSession: false,
      silentWhenIdle: true,
      preRunHook: { command: 'node gate.mjs', timeoutMs: 10_000 },
      notify: { desktop: true, feishu: false },
      status: 'paused',
      createdAt: 1,
      updatedAt: 1,
    };
    localSchedulesFixture.schedules = [dummySelected, personal];
    routerMocks.location.search = `?focus=${dummySelected.id}`;
    let createdConfigId = '';
    const upsertSchedule = vi.fn(async (params: { workingDir: string; config: { id: string } }) => {
      createdConfigId = params.config.id;
      return { workingDir: params.workingDir, inserted: 1, updated: 0, deleted: 0, skipped: null };
    });
    const removeSchedule = vi.fn(async () => ({ workingDir: '/repo', inserted: 0, updated: 0, deleted: 1, skipped: null }));
    const deleteSchedule = vi.fn(async () => undefined);
    const pauseSchedule = vi.fn(async (id: string) => ({ ...personal, id, status: 'paused' }));
    const listSchedules = vi.fn(async () => [
      dummySelected,
      personal,
      ...(createdConfigId
        ? [{ ...personal, id: 'proj-created-1', source: 'project' as const, projectConfigId: createdConfigId, status: 'active' as const }]
        : []),
    ]);
    Object.assign(window.electronAPI, {
      maker: {
        ...window.electronAPI.maker,
        schedule: {
          ...window.electronAPI.maker.schedule,
          list: listSchedules,
          delete: deleteSchedule,
          pause: pauseSchedule,
        },
        projectAutomation: {
          upsertSchedule,
          removeSchedule,
        },
      },
      localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
    });
    render(createElement(SchedulerPage));

    fireEvent.contextMenu(await screen.findByText(personal.name));
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'scheduler.list.promote.menu' })); });

    expect(confirmMocks.confirm).not.toHaveBeenCalled();
    expect(upsertSchedule).toHaveBeenCalledTimes(1);
    expect(pauseSchedule).toHaveBeenCalledWith('proj-created-1');
    expect(deleteSchedule).toHaveBeenCalledWith(personal.id);
    expect(pauseSchedule.mock.invocationCallOrder[0]).toBeLessThan(deleteSchedule.mock.invocationCallOrder[0]);

    cleanup();
    deleteSchedule.mockRejectedValueOnce(new Error('DELETE_FAILED'));
    render(createElement(SchedulerPage));
    fireEvent.contextMenu(await screen.findByText(personal.name));
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'scheduler.list.promote.menu' })); });

    expect(removeSchedule).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith('scheduler.list.convert.incompleteConversion');
  });

  it('preserves preRunHook, silentWhenIdle, persistent session binding, and paused state when demoting a project schedule', async ({ onTestFinished }) => {
    vi.stubGlobal('CSS', { escape: String });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const projectSchedule: Schedule = {
      id: 'proj-1',
      name: 'Project Nightly',
      prompt: 'Run audit',
      source: 'project',
      projectConfigId: 'auto-nightly',
      kind: 'cron',
      cronExpr: '0 2 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'codex',
      workspaceKind: 'project',
      workingDir: '/repo',
      useWorktree: false,
      persistentSession: true,
      targetSessionId: 'sess-proj-1',
      silentWhenIdle: true,
      preRunHook: { command: 'node scripts/precheck.mjs', timeoutMs: 15_000 },
      notify: { desktop: true, feishu: true, wecomGroup: false },
      status: 'paused',
      createdAt: 1,
      updatedAt: 1,
    };
    localSchedulesFixture.schedules = [dummySelected, projectSchedule];
    routerMocks.location.search = `?focus=${dummySelected.id}`;
    const pauseSchedule = vi.fn(async (id: string) => ({ ...projectSchedule, id, manual: true, preRunHook: undefined, status: 'paused' }));
    const updateSchedule = vi.fn(async (id: string, patch: Record<string, unknown>) => ({
      ...projectSchedule,
      id,
      status: 'paused',
      ...patch,
    }));
    const deleteSchedule = vi.fn(async () => undefined);
    const removeSchedule = vi.fn(async () => ({ workingDir: '/repo', inserted: 0, updated: 0, deleted: 1, skipped: null }));
    Object.assign(window.electronAPI, {
      maker: {
        ...window.electronAPI.maker,
        schedule: {
          ...window.electronAPI.maker.schedule,
          create: createSchedule,
          delete: deleteSchedule,
          pause: pauseSchedule,
          update: updateSchedule,
        },
        projectAutomation: {
          upsertSchedule: vi.fn(),
          removeSchedule,
        },
      },
      localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
    });
    createSchedule.mockResolvedValueOnce({ ...projectSchedule, id: 'created-schedule', manual: true, preRunHook: undefined, status: 'active' });
    confirmMocks.confirmThree.mockResolvedValueOnce('tertiary');
    render(createElement(SchedulerPage));

    fireEvent.contextMenu(await screen.findByText(projectSchedule.name));
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'scheduler.list.removeProject.menu' })); });

    expect(createSchedule).toHaveBeenCalledWith(expect.objectContaining({
      silentWhenIdle: true,
      manual: true,
      preRunHook: undefined,
      persistentSession: true,
      targetSessionId: 'sess-proj-1',
    }));
    expect(pauseSchedule).toHaveBeenCalledWith('created-schedule');
    expect(updateSchedule).toHaveBeenCalledWith('created-schedule', {
      preRunHook: { command: 'node scripts/precheck.mjs', timeoutMs: 15_000 },
      manual: false,
    });
    expect(removeSchedule).toHaveBeenCalledWith({ workingDir: '/repo', id: 'auto-nightly' });
    expect(pauseSchedule.mock.invocationCallOrder[0]).toBeLessThan(updateSchedule.mock.invocationCallOrder[0]);
    expect(updateSchedule.mock.invocationCallOrder[0]).toBeLessThan(removeSchedule.mock.invocationCallOrder[0]);
  });

  it('clones a paused project schedule paused with its preRunHook restored, and leaves active cloning direct', async ({ onTestFinished }) => {
    vi.stubGlobal('CSS', { escape: String });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const pausedProject: Schedule = {
      id: 'proj-clone-paused',
      name: 'Paused Project Hook',
      prompt: 'Run audit',
      source: 'project',
      projectConfigId: 'auto-clone-paused',
      kind: 'cron',
      cronExpr: '0 2 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'codex',
      workspaceKind: 'project',
      workingDir: '/repo',
      useWorktree: false,
      persistentSession: false,
      silentWhenIdle: false,
      preRunHook: { command: 'node scripts/precheck.mjs', timeoutMs: 15_000 },
      notify: { desktop: true, feishu: false },
      status: 'paused',
      createdAt: 1,
      updatedAt: 1,
    };
    const activeProject: Schedule = {
      ...pausedProject,
      id: 'proj-clone-active',
      name: 'Active Project Hook',
      projectConfigId: 'auto-clone-active',
      status: 'active',
    };
    localSchedulesFixture.schedules = [dummySelected, pausedProject, activeProject];
    routerMocks.location.search = `?focus=${dummySelected.id}`;
    const pauseSchedule = vi.fn(async (id: string) => ({ ...pausedProject, id, manual: true, preRunHook: undefined, status: 'paused' }));
    const updateSchedule = vi.fn(async (id: string, patch: Record<string, unknown>) => ({
      ...pausedProject,
      id,
      status: 'paused',
      ...patch,
    }));
    const deleteSchedule = vi.fn(async () => undefined);
    Object.assign(window.electronAPI, {
      maker: {
        ...window.electronAPI.maker,
        schedule: {
          ...window.electronAPI.maker.schedule,
          create: createSchedule,
          pause: pauseSchedule,
          update: updateSchedule,
          delete: deleteSchedule,
        },
      },
      localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
    });
    createSchedule
      .mockResolvedValueOnce({ ...pausedProject, id: 'cloned-paused', manual: true, preRunHook: undefined, status: 'active' })
      .mockResolvedValueOnce({ ...activeProject, id: 'cloned-active', status: 'active' });
    render(createElement(SchedulerPage));

    fireEvent.contextMenu(await screen.findByText(pausedProject.name));
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'scheduler.list.cloneToUser.menu' })); });
    expect(createSchedule.mock.calls[0][0]).toMatchObject({ manual: true, preRunHook: undefined });
    expect(pauseSchedule).toHaveBeenCalledWith('cloned-paused');
    expect(updateSchedule).toHaveBeenCalledWith('cloned-paused', {
      preRunHook: { command: 'node scripts/precheck.mjs', timeoutMs: 15_000 },
      manual: false,
    });
    expect(pauseSchedule.mock.invocationCallOrder[0]).toBeLessThan(updateSchedule.mock.invocationCallOrder[0]);

    fireEvent.contextMenu(await screen.findByText(activeProject.name));
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'scheduler.list.cloneToUser.menu' })); });
    expect(createSchedule.mock.calls[1][0]).toMatchObject({
      manual: false,
      preRunHook: { command: 'node scripts/precheck.mjs', timeoutMs: 15_000 },
    });
    expect(pauseSchedule).toHaveBeenCalledTimes(1);
    expect(updateSchedule).toHaveBeenCalledTimes(1);
  });

  it('refreshes the list and shows incompleteConversion when clone rollback delete fails', async ({ onTestFinished }) => {
    vi.stubGlobal('CSS', { escape: String });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const pausedProject: Schedule = {
      id: 'proj-clone-fail',
      name: 'Paused Clone Fail',
      prompt: 'Run audit',
      source: 'project',
      projectConfigId: 'auto-clone-fail',
      kind: 'cron',
      cronExpr: '0 2 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      manual: false,
      agentKind: 'codex',
      workspaceKind: 'project',
      workingDir: '/repo',
      useWorktree: false,
      persistentSession: false,
      silentWhenIdle: false,
      preRunHook: { command: 'node scripts/precheck.mjs', timeoutMs: 15_000 },
      notify: { desktop: true, feishu: false },
      status: 'paused',
      createdAt: 1,
      updatedAt: 1,
    };
    localSchedulesFixture.schedules = [dummySelected, pausedProject];
    routerMocks.location.search = `?focus=${dummySelected.id}`;
    const pauseSchedule = vi.fn(async () => { throw new Error('PAUSE_BOOM'); });
    const deleteSchedule = vi.fn(async () => { throw new Error('DEL_BOOM'); });
    Object.assign(window.electronAPI, {
      maker: {
        ...window.electronAPI.maker,
        schedule: {
          ...window.electronAPI.maker.schedule,
          create: createSchedule,
          pause: pauseSchedule,
          update: vi.fn(),
          delete: deleteSchedule,
        },
      },
      localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
    });
    createSchedule.mockResolvedValueOnce({ ...pausedProject, id: 'cloned-stuck', manual: true, preRunHook: undefined, status: 'active' });
    localSchedulesFixture.refresh.mockClear();
    toastMocks.error.mockClear();
    render(createElement(SchedulerPage));

    fireEvent.contextMenu(await screen.findByText(pausedProject.name));
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: 'scheduler.list.cloneToUser.menu' })); });

    expect(localSchedulesFixture.refresh).toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith('scheduler.list.convert.incompleteConversion');
  });
});

describe('editing legacy bound automations', () => {
  it.each([true, false])('persists Fast=%s and the Harness without reselecting the model', async (fastMode) => {
    const initial: Schedule = {
      id: 'legacy-bound', name: 'Legacy automation', prompt: 'Continue the task',
      kind: 'cron', cronExpr: '0 * * * *', timezone: 'UTC', recurring: true, manual: false,
      agentKind: 'codex', model: 'gpt-5.5', providerId: 'custom-fast', effort: 'high',
      fastMode: !fastMode, targetSessionId: 'bound-task', workspaceKind: 'dialogue', useWorktree: false,
      notify: { desktop: true, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
    };
    expect(initial.modelAgentKind).toBeUndefined();
    modelFixtures.providers = [{
      id: 'custom-fast', name: 'Custom Fast', source: 'user', connected: true, agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: { codex: { upstream: 'https://custom.example/v1', authStrategy: 'api-key-header' } },
      models: { codex: [{
        id: 'gpt-5.5', name: 'GPT 5.5', contextWindow: 200_000,
        efforts: ['high'], defaultEffort: 'high', supportsFastMode: true,
      }] },
    }];
    modelFixtures.sessionReferences.set('bound-task', {
      sessionId: 'bound-task', state: 'available', status: 'active', agentKind: 'codex',
    });
    const onSubmit = vi.fn(async () => undefined);
    render(createElement(ScheduleFormDialog, {
      open: true, onOpenChange: vi.fn(), initial, onSubmit,
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Fast' }));
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'bound-task', agentKind: 'codex', modelAgentKind: 'codex',
      model: 'gpt-5.5', providerId: 'custom-fast', effort: 'high', fastMode,
    }), true);
  });
});

it.each([
  {providerId:'xd',agentKind:'claude-code' as const,expected:'claude-sonnet-4-6'},
  {providerId:'missing-source',agentKind:'claude-code' as const,expected:''},
  {providerId:'xd',agentKind:'codex' as const,expected:''},
])('resolves model-less templates within $agentKind / $providerId after loading', async ({providerId,agentKind,expected}) => {
  modelFixtures.loading = true;
  modelFixtures.providers = [];
  localStorageData.set('xdt:scheduleFormPrefs:v1', JSON.stringify({agentKind:'claude-code',
    lastByAgent:{'claude-code':{model:'removed-model',providerId:'xd',effort:'ultra'}}}));
  const initialTemplate = {...template, providerId, agentKind};
  const onSubmit = vi.fn(async () => {});
  const element = () => createElement(ScheduleFormDialog, {open:true, initial:null, initialTemplate,
    onOpenChange:()=>{}, onSubmit});
  const view = render(element());
  modelFixtures.providers = [DEFAULT_CLAUDE_PROVIDER];
  modelFixtures.loading = false;
  view.rerender(element());
  expect(screen.getByTestId('model-value').textContent).toBe(expected);
  await act(async () => { fireEvent.click(screen.getByRole('button', {name:'scheduler.editor.promptDialog.createAria'})); });
  if(expected) await waitFor(()=>expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind:'claude-code',model:'claude-sonnet-4-6',providerId:'xd',effort:'medium',
  }),false));
  else expect(onSubmit).not.toHaveBeenCalled();
});
