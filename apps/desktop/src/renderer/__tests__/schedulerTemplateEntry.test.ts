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
  schedules: [] as Schedule[],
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
    t: (key: string, values?: Record<string, unknown>) =>
      values?.count != null ? `${key}:${String(values.count)}` : key,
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
    confirm: vi.fn(async () => true),
    confirmThree: vi.fn(async () => 'cancel'),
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
    schedules: modelFixtures.schedules,
    runningById: {},
    loading: false,
    error: null,
    refresh: vi.fn(async () => undefined),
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

vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({
    providers: [{
      id: 'xd', name: 'Cindy', source: 'builtin', connected: true, agents: ['claude-code'],
      auth: { method: 'oauth' }, access: { kind: 'managed' },
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [{
          id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000,
          efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: false, status: 'active',
        }],
      },
    }],
    loading: false,
    unsupported: false,
    error: null,
  }),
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
  modelFixtures.schedules = [];
  modelFixtures.providers = [DEFAULT_CLAUDE_PROVIDER];
  modelFixtures.loading = false;
  modelFixtures.sessionReferences.clear();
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

const projectSaveError = 'Project schedules could not be read (parse-error). This change was not saved, and the existing file was left unchanged.';

it('shows the save failure and keeps the new task form open', async () => {
  createSchedule.mockRejectedValueOnce(new Error(projectSaveError));
  render(createElement(SchedulerPage));
  fireEvent.click(await screen.findByRole('button', { name: /Review Template/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(projectSaveError));
  expect(screen.getByDisplayValue('Check open pull requests')).toBeTruthy();
});

const projectTask: Schedule = {
  id: 'daily', name: 'Daily review', prompt: 'Review changes', source: 'user',
  kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false,
  agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo', useWorktree: false,
  notify: { desktop: false, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
};

it('shows the project upsert failure in the schedule form without closing it', async () => {
  const onOpenChange = vi.fn();
  vi.mocked(window.electronAPI.maker.projectAutomation.upsertSchedule).mockRejectedValueOnce(new Error(projectSaveError));
  render(createElement(ScheduleFormDialog, {
    open: true, editProjectSchedule: true, initial: { ...projectTask, source: 'project' },
    onOpenChange, onSubmit: vi.fn(),
  }));
  fireEvent.click(await screen.findByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
  await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(projectSaveError));
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
});

it('shows the project save failure when promoting a task and keeps the original', async ({ onTestFinished }) => {
  vi.stubGlobal('CSS', { escape: String });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  Object.assign(window.electronAPI, {
    localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
  });
  modelFixtures.schedules = [projectTask];
  const remove = vi.fn();
  Object.assign(window.electronAPI.maker.schedule, { delete: remove });
  const message = projectSaveError.replace('parse-error', 'migration-incomplete');
  vi.mocked(window.electronAPI.maker.projectAutomation.upsertSchedule).mockRejectedValueOnce(new Error(message));
  render(createElement(SchedulerPage));
  fireEvent.contextMenu((await screen.findAllByText(projectTask.name))[0]!);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'scheduler.list.promote.menu' }));
  await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(message));
  expect(remove).not.toHaveBeenCalled();
  expect(toastMocks.success).not.toHaveBeenCalled();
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

it('creates an automation on a selected standalone Host without requesting desktop notifications', async ({ onTestFinished }) => {
  const deviceId = 'host-peer';
  const devices = vi.spyOn(deviceDirectory, 'useDeviceLinkDeviceList').mockReturnValue([{
    deviceId, name: 'Standalone Host', platform: 'linux', appVersion: null, lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
  }]);
  onTestFinished(() => devices.mockRestore());
  const created: Array<Record<string, unknown>> = [];
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === 'maker:schedule:list') return [];
    if (channel === 'maker:get-capabilities') return { supportsScheduleDesktopNotification: false };
    if (channel === 'maker:schedule:create') {
      const input = args[0] as { notify?: { desktop?: boolean } };
      if (input.notify?.desktop) {
        throw new Error('[INVALID_PARAMS] This Host does not yet support desktop notifications in scheduled tasks.');
      }
      created.push(input as Record<string, unknown>);
      return { id: 'host-created', ...(input as object) };
    }
    return null;
  });
  Object.assign(window.electronAPI, {
    deviceLink: { invoke },
    localDb: { projectAliases: { list: async () => [], onChanged: () => vi.fn() } },
  });
  modelFixtures.providers = [];
  localStorageData.set('xdt:scheduleFormPrefs:v1', JSON.stringify({
    agentKind: 'claude-code',
    workspaceKind: 'dialogue',
    workingDir: '',
    useWorktree: false,
    lastByAgent: { 'claude-code': { model: '', providerId: '', effort: '', fastMode: false } },
  }));
  routerMocks.location.search = `?device=${deviceId}`;
  render(createElement(SchedulerPage));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(deviceId, 'maker:schedule:list', [null, { summaryOnly: true }]));

  await screen.findByRole('heading', { name: 'scheduler.empty.remoteHeading' });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.button.newAutomation' }));
  });
  await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.promptDialog.namePlaceholder'), {
    target: { value: 'Host job' },
  });
  fireEvent.change(screen.getByLabelText('scheduler.editor.fields.prompt'), {
    target: { value: 'Run check' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));

  await waitFor(() => expect(created).toHaveLength(1));
  expect(created[0]).toMatchObject({ name: 'Host job', notify: { desktop: false } });
  expect(invoke).toHaveBeenCalledWith(deviceId, 'maker:get-capabilities', ['claude-code'], { background: false });
  expect(createSchedule).not.toHaveBeenCalled();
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
