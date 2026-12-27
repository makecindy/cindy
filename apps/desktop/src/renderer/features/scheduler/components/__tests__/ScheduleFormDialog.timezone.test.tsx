// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import { __resetForTest as resetDraft } from '@/state/newMakerDraft';

const CITY_NAMES: Record<string, string> = {
  utc: 'UTC',
  shanghai: '上海',
  hongKong: '香港',
  taipei: '台北',
  tokyo: '东京',
  seoul: '首尔',
  singapore: '新加坡',
  kolkata: '加尔各答',
  dubai: '迪拜',
  london: '伦敦',
  paris: '巴黎',
  berlin: '柏林',
  newYork: '纽约',
  losAngeles: '洛杉矶',
  sydney: '悉尼',
};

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
      if (key.startsWith('cloudSettings.instance.timezoneCities.')) {
        const cityKey = key.slice('cloudSettings.instance.timezoneCities.'.length);
        return CITY_NAMES[cityKey] ?? key;
      }
      return key;
    },
    i18n: { exists: () => true, language: 'zh-CN' },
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

import { makeFormFromSchedule } from '../../hooks/useScheduleForm';
import { ScheduleFormDialog } from '../ScheduleFormDialog';

function mockSystemTimezone(timeZone: string) {
  const originalResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
    return {
      ...originalResolvedOptions.call(this),
      timeZone,
    };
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

function getTimezoneTrigger(): HTMLElement {
  return screen.getByRole('button', { name: 'scheduler.editor.fields.timezone' });
}

describe('ScheduleFormDialog timezone defaults and searchable selector', () => {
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

    const trigger = getTimezoneTrigger();
    expect(trigger.textContent).toContain('首尔');
    expect(trigger.getAttribute('title')).toContain('Asia/Seoul');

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

  it.each(['istanbul', 'Istanbul', 'İstanbul', 'ıstanbul', 'I\u0307stanbul'])(
    'finds and selects Istanbul for the Turkish or IANA spelling %s', async (query) => {
      mockSystemTimezone('Europe/Istanbul');
      const onSubmit = vi.fn(async () => {});
      render(
        <ScheduleFormDialog
          open
          initial={makeSchedule({ timezone: 'America/Chicago' })}
          onOpenChange={() => {}}
          onSubmit={onSubmit}
        />,
      );

      fireEvent.click(getTimezoneTrigger());
      const search = screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder');
      fireEvent.change(search, { target: { value: query } });

      const listbox = screen.getByRole('listbox', { name: 'scheduler.editor.fields.timezone' });
      fireEvent.click(within(listbox).getByRole('option', { name: /Europe\/Istanbul/ }));
      fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ timezone: 'Europe/Istanbul' }),
        true,
      );
    },
  );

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

    const trigger = getTimezoneTrigger();
    expect(trigger.textContent).toContain('纽约');
    expect(trigger.getAttribute('title')).toContain('America/New_York');

    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: 'America/New_York' }),
      false,
    );
  });

  it('filters timezones by localized city name, IANA zone ID, and UTC offset, and supports empty state', async () => {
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

    const trigger = getTimezoneTrigger();
    expect(trigger.textContent).toContain('America/Chicago');

    fireEvent.click(trigger);
    const search = screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder') as HTMLInputElement;
    const listbox = screen.getByRole('listbox', { name: 'scheduler.editor.fields.timezone' });

    fireEvent.change(search, { target: { value: '东京' } });
    const tokyoOptions = within(listbox).getAllByRole('option');
    expect(tokyoOptions).toHaveLength(1);
    expect(tokyoOptions[0]!.textContent).toContain('东京');
    expect(tokyoOptions[0]!.textContent).toContain('Asia/Tokyo');

    fireEvent.change(search, { target: { value: 'Asia/Tokyo' } });
    expect(within(listbox).getAllByRole('option').map((el) => el.getAttribute('data-value'))).toEqual(['Asia/Tokyo']);

    fireEvent.change(search, { target: { value: 'new york' } });
    expect(within(listbox).getAllByRole('option').map((el) => el.getAttribute('data-value'))).toContain('America/New_York');

    fireEvent.change(search, { target: { value: 'Pacific/Auckland' } });
    const aucklandOptions = within(listbox).getAllByRole('option');
    expect(aucklandOptions.map((el) => el.getAttribute('data-value'))).toEqual(['Pacific/Auckland']);

    fireEvent.change(search, { target: { value: 'UTC+9' } });
    const utcPlus9Values = within(listbox).getAllByRole('option').map((el) => el.getAttribute('data-value'));
    expect(utcPlus9Values).toContain('Asia/Tokyo');
    expect(utcPlus9Values).toContain('Asia/Seoul');
    expect(utcPlus9Values).not.toContain('America/New_York');

    fireEvent.change(search, { target: { value: 'UTC-5' } });
    const utcMinus5Values = within(listbox).getAllByRole('option').map((el) => el.getAttribute('data-value'));
    expect(utcMinus5Values.length).toBeGreaterThan(0);
    expect(utcMinus5Values).not.toContain('Asia/Tokyo');

    fireEvent.change(search, { target: { value: 'Mars/Olympus_Mons' } });
    expect(within(listbox).queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('scheduler.editor.timezone.noResults')).toBeTruthy();

    fireEvent.change(search, { target: { value: 'Pacific/Auckland' } });
    fireEvent.click(within(listbox).getByRole('option'));
    expect(trigger.textContent).toContain('Pacific/Auckland');

    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: 'Pacific/Auckland' }),
      true,
    );
  });

  it('supports keyboard navigation, Enter selection, query reset on close, and hides picker when manual', async () => {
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

    const trigger = getTimezoneTrigger();
    fireEvent.click(trigger);

    const search = screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'America/New_York' } });
    expect(search.getAttribute('aria-activedescendant')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(screen.queryByPlaceholderText('scheduler.editor.timezone.searchPlaceholder')).toBeNull();
    expect(trigger.textContent).toContain('纽约');
    expect(trigger.getAttribute('title')).toContain('America/New_York');

    fireEvent.click(trigger);
    const reopenedSearch = screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder') as HTMLInputElement;
    expect(reopenedSearch.value).toBe('');
    fireEvent.change(reopenedSearch, { target: { value: 'UTC+9' } });
    const listbox = screen.getByRole('listbox', { name: 'scheduler.editor.fields.timezone' });
    const firstId = within(listbox).getAllByRole('option')[0]!.id;
    const secondId = within(listbox).getAllByRole('option')[1]!.id;
    expect(reopenedSearch.getAttribute('aria-activedescendant')).toBe(firstId);
    fireEvent.keyDown(reopenedSearch, { key: 'ArrowDown' });
    expect(reopenedSearch.getAttribute('aria-activedescendant')).toBe(secondId);
    fireEvent.keyDown(reopenedSearch, { key: 'ArrowUp' });
    expect(reopenedSearch.getAttribute('aria-activedescendant')).toBe(firstId);
    fireEvent.keyDown(reopenedSearch, { key: 'Escape' });
    expect(screen.queryByPlaceholderText('scheduler.editor.timezone.searchPlaceholder')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: 'America/New_York' }),
      true,
    );

    fireEvent.click(screen.getByText('scheduler.editor.fields.manually'));
    expect(screen.queryByRole('button', { name: 'scheduler.editor.fields.timezone' })).toBeNull();
  });

  it('ignores IME composing key events before navigation or Enter selection, then selects on normal Enter', () => {
    mockSystemTimezone('Asia/Seoul');
    render(
      <ScheduleFormDialog
        open
        initial={makeSchedule({ timezone: 'America/Chicago' })}
        onOpenChange={() => {}}
        onSubmit={async () => {}}
      />,
    );

    const trigger = getTimezoneTrigger();
    fireEvent.click(trigger);

    const search = screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'UTC+9' } });
    const listbox = screen.getByRole('listbox', { name: 'scheduler.editor.fields.timezone' });
    const firstId = within(listbox).getAllByRole('option')[0]!.id;
    expect(search.getAttribute('aria-activedescendant')).toBe(firstId);

    fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
    expect(screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder')).toBeTruthy();
    expect(trigger.textContent).toContain('America/Chicago');

    fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 });
    expect(screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder')).toBeTruthy();
    expect(trigger.textContent).toContain('America/Chicago');

    fireEvent.compositionStart(search);
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(search.getAttribute('aria-activedescendant')).toBe(firstId);
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder')).toBeTruthy();
    expect(trigger.textContent).toContain('America/Chicago');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.getByPlaceholderText('scheduler.editor.timezone.searchPlaceholder')).toBeTruthy();
    fireEvent.compositionEnd(search);

    fireEvent.change(search, { target: { value: 'America/New_York' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.queryByPlaceholderText('scheduler.editor.timezone.searchPlaceholder')).toBeNull();
    expect(trigger.textContent).toContain('纽约');
    expect(trigger.getAttribute('title')).toContain('America/New_York');
  });
});
