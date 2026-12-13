// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import { __resetForTest as resetDraft } from '@/state/newMakerDraft';

vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({
    devices: [],
    pluginEngineDevices: [],
    loaded: true,
    nameFor: () => null,
    isKnown: () => true,
    isReceived: () => true,
  }),
}));
vi.mock('@/hooks/usePluginEngines', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  usePluginEngines: () => [],
  useRemotePluginEngines: () => ({ engines: [], settled: true, refresh: () => {} }),
  useDevicesPluginEngines: () => ({ catalogues: new Map(), read: () => {} }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => {
      if (key === 'cloudSettings.instance.zoneWithOffset' && values) {
        return `${values.city}, ${values.offset}`;
      }
      return key;
    },
    i18n: { exists: () => true, language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  getCachedCapabilities: () => null,
  useAgentCapabilities: () => ({
    capabilities: {
      availableModels: [{ id: 'shared', efforts: ['low'], defaultEffort: 'low', supportsFastMode: false }],
      hasFastMode: true,
    },
    loading: false,
  }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useAvailableAgents: () => ({
    availableVendors: new Set(['cc', 'codex', 'pi']),
    loaded: true,
    loading: false,
  }),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: [
      {
        id: 'source',
        auth: { method: 'oauth' },
        source: 'builtin',
        access: { kind: 'subscription' },
        connected: true,
        agents: ['codex', 'claude-code'],
        routing: { codex: {}, 'claude-code': {} },
        models: {
          codex: [{ id: 'shared', efforts: ['low'], defaultEffort: 'low', supportsFastMode: false }],
          'claude-code': [{ id: 'shared', efforts: ['low'], defaultEffort: 'low', supportsFastMode: false }],
        },
      },
    ],
    loading: false,
  }),
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  useModelVisibilityVersion: () => 0,
  isModelEnabled: () => true,
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false, error: null }),
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ leadAgentDeviceId: null, devices: [] }),
}));
vi.mock('@/hooks/useFeishuBot', () => ({ useFeishuBot: () => ({ status: 'disconnected' }) }));
vi.mock('@/hooks/useWecomGroupNotificationSettings', () => ({ useWecomGroupNotificationSettings: () => ({}) }));
vi.mock('@/hooks/useProjectPickerOptions', () => ({ useProjectPickerOptions: () => [] }));
vi.mock('../../hooks/useSessionReferences', () => ({ useSessionReferences: () => new Map() }));
vi.mock('@radix-ui/react-dialog', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return { Root: Pass, Portal: Pass, Overlay: () => null, Content: Pass, Title: Pass, Description: Pass, Close: Pass };
});
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children?: ReactNode }) => children }));
vi.mock('../TemplateGallery', () => ({ TemplateGallery: () => null }));
vi.mock('../WebhookAccountManager', () => ({ WebhookAccountManager: () => null }));
vi.mock('../TemplateParamForm', () => ({ TemplateParamForm: () => null }));
vi.mock('../BoundSessionCard', () => ({ BoundSessionCard: () => null }));
vi.mock('@/features/model-groups/modelGroupsClient', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useModelGroups: () => ({ config: { routes: [] } }),
}));
vi.mock('../ScheduleChips', () => ({
  ProjectChip: () => null,
  ScheduleChip: () => null,
  ScheduleSettingsButton: () => null,
  ThreadPickerInline: () => null,
  ModelEffortChip: () => null,
}));
vi.mock('@/components/ui/select', () => ({
  Select: ({
    label,
    value,
    options,
    groups,
    onValueChange,
    onOpenChange,
  }: {
    label: string;
    value: string;
    options?: ReadonlyArray<{ value: string; label: string }>;
    groups?: ReadonlyArray<{ label?: string; options: ReadonlyArray<{ value: string; label: string }> }>;
    onValueChange: (value: string) => void;
    onOpenChange?: (open: boolean) => void;
  }) => {
    const items = groups ? groups.flatMap((group) => group.options) : (options ?? []);
    return (
      <select
        aria-label={label}
        value={value}
        onFocus={() => onOpenChange?.(true)}
        onChange={(event) => onValueChange(event.target.value)}
      >
        {items.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </select>
    );
  },
}));

import { makeFormFromSchedule } from '../../hooks/useScheduleForm';
import { ScheduleFormDialog } from '../ScheduleFormDialog';

function mockSystemTimezone(timeZone: string) {
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    locale: 'en-US',
    calendar: 'gregory',
    numberingSystem: 'latn',
    timeZone,
  });
}

function makeSchedule(patch: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-1',
    name: 'Daily summary',
    prompt: 'Summarize today',
    agentKind: 'codex',
    model: 'shared',
    providerId: 'source',
    cronExpr: '0 9 * * *',
    timezone: 'America/Chicago',
    recurring: true,
    manual: false,
    workspaceKind: 'dialogue',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    kind: 'cron',
    source: 'user',
    jobType: 'prompt',
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

describe('ScheduleFormDialog timezone defaults and selector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDraft();
    window.localStorage.clear();
    vi.stubGlobal('electronAPI', {
      localDb: {
        bots: {
          list: vi.fn(async () => []),
          ownsProject: async () => true,
        },
      },
      gitContext: { githubAppStatus: async () => ({ available: false, login: null }) },
      maker: {
        schedule: {
          webhookReceiver: async () => 'none',
          scriptCapabilityStatus: async () => ({ statuses: [] }),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['Asia/Seoul', 'America/New_York'])(
    'defaults new schedule forms to local system timezone %s',
    (systemZone) => {
      mockSystemTimezone(systemZone);
      expect(makeFormFromSchedule(null).timezone).toBe(systemZone);
    },
  );

  it('preserves saved schedule timezone regardless of current system timezone', () => {
    mockSystemTimezone('America/New_York');
    expect(makeFormFromSchedule(makeSchedule({ timezone: 'Asia/Shanghai' })).timezone).toBe('Asia/Shanghai');
    expect(makeFormFromSchedule(makeSchedule({ timezone: 'America/Chicago' })).timezone).toBe('America/Chicago');
  });

  it('renders timezone selector defaulting to local timezone and submits it on create', async () => {
    mockSystemTimezone('Asia/Seoul');
    const onSubmit = vi.fn(async () => {});
    render(
      <ScheduleFormDialog
        open
        initial={null}
        onOpenChange={() => {}}
        onSubmit={onSubmit}
      />,
    );

    const select = screen.getByLabelText('scheduler.editor.fields.timezone') as HTMLSelectElement;
    expect(select.value).toBe('Asia/Seoul');

    fireEvent.change(screen.getByPlaceholderText('scheduler.editor.promptDialog.namePlaceholder'), {
      target: { value: 'Seoul morning check' },
    });
    fireEvent.change(screen.getByPlaceholderText('scheduler.editor.promptDialog.promptPlaceholder'), {
      target: { value: 'Check status' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: 'Asia/Seoul' }),
      false,
    );
  });

  it('keeps local timezone when creating from a built-in template without timezone', async () => {
    mockSystemTimezone('America/New_York');
    const onSubmit = vi.fn(async () => {});
    const builtinTemplate: ScheduleTemplate = {
      id: 'pr-gatekeeper',
      name: 'PR Gatekeeper',
      description: 'Review PRs',
      category: 'dev-automation',
      source: 'builtin',
      prompt: 'Review open PRs',
      cronExpr: '0 10 * * 1-5',
      recurring: true,
      agentKind: 'codex',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
    };

    render(
      <ScheduleFormDialog
        open
        initial={null}
        initialTemplate={builtinTemplate}
        onOpenChange={() => {}}
        onSubmit={onSubmit}
      />,
    );

    const select = screen.getByLabelText('scheduler.editor.fields.timezone') as HTMLSelectElement;
    expect(select.value).toBe('America/New_York');

    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: 'America/New_York' }),
      false,
    );
  });

  it('preserves non-common IANA timezone when editing, submits updated timezone, and hides picker when manual', async () => {
    mockSystemTimezone('Asia/Seoul');
    const onSubmit = vi.fn(async () => {});
    render(
      <ScheduleFormDialog
        open
        initial={makeSchedule({ timezone: 'America/Chicago' })}
        onOpenChange={() => {}}
        onSubmit={onSubmit}
      />,
    );

    const select = screen.getByLabelText('scheduler.editor.fields.timezone') as HTMLSelectElement;
    expect(select.value).toBe('America/Chicago');

    fireEvent.focus(select);
    fireEvent.change(select, { target: { value: 'Pacific/Auckland' } });
    expect(select.value).toBe('Pacific/Auckland');

    fireEvent.change(select, { target: { value: 'America/New_York' } });
    expect(select.value).toBe('America/New_York');

    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: 'America/New_York' }),
      true,
    );

    fireEvent.click(screen.getByText('scheduler.editor.fields.manually'));
    expect(screen.queryByLabelText('scheduler.editor.fields.timezone')).toBeNull();
  });
});
