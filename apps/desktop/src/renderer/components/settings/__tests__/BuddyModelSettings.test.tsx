// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { BotCapabilities, BotProfile } from '@/features/bots/botStore';
import type { BotModelRoute } from '../../../../shared/botModelChain';
import { MODEL_GROUPS_DEFAULTS, type ModelGroupsConfig } from '../../../../shared/modelGroups';
import { BuddyModelSettings } from '../BuddyModelSettings';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  profiles: [] as BotProfile[],
  defaultChain: [] as BotModelRoute[],
  schedules: [] as Schedule[],
  refreshSchedules: vi.fn(async () => undefined),
  scheduleUpdate: vi.fn<(id: string, patch: unknown) => Promise<unknown>>(),
  modelGroupsConfig: {
    version: 1 as const,
    routes: [],
    sourceRoutes: [],
    hiddenAuto: [],
    autoName: {},
    autoStrategy: {},
    autoSwitchOff: [],
    autoReservePercent: {},
    autoSources: {},
    autoExceptions: {},
    autoModelShown: {},
  } as ModelGroupsConfig,
  modelGroupsLoaded: true,
  setBotGlobalModelChain: vi.fn(async () => undefined),
  resetBotGlobalModelChain: vi.fn(async () => undefined),
  profileUpdate: vi.fn(async () => undefined),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
  },
}));

vi.mock('@/features/bots/botPronounContext', () => ({
  useBotTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () => mocks.profiles,
  subscribeBotGlobalModel: () => () => {},
  isBotGlobalModelChainCustomized: () => false,
  setBotGlobalModelChain: mocks.setBotGlobalModelChain,
  resetBotGlobalModelChain: mocks.resetBotGlobalModelChain,
}));

vi.mock('@/features/bots/useRemoteBots', () => ({
  useRemoteBots: () => [],
}));

vi.mock('@/features/bots/companionCloudStore', () => ({
  useCompanionCloud: () => ({ enabled: false }),
}));

vi.mock('@/features/bots/localBotSettingsTarget', () => ({
  localBotSettingsTarget: {
    useModelDefaults: () => ({ modelChain: mocks.defaultChain }),
    useHiddenVendors: () => [],
    profile: { update: mocks.profileUpdate },
  },
}));

vi.mock('@/features/bots/BotAvatar', () => ({
  BotAvatar: () => null,
}));

vi.mock('@/features/bots/BotModelChainEditor', () => ({
  BotModelChainEditor: ({
    value,
    onChange,
    settingsRows,
  }: {
    value: BotModelRoute[];
    onChange(chain: BotModelRoute[]): void;
    settingsRows?: { primaryLabel: string };
  }) => (
    <div data-testid={`editor:${settingsRows?.primaryLabel ?? 'inline'}`}>
      <output>{value[0]?.harness ?? 'none'}</output>
      <button
        type="button"
        onClick={() => onChange([{ harness: 'acp', model: 'gemini-pro', providerId: 'acp:agy', effort: '', fastMode: false }])}
      >
        {`switch-acp:${settingsRows?.primaryLabel ?? 'inline'}`}
      </button>
    </div>
  ),
}));

vi.mock('@/features/scheduler/hooks/useSchedules', () => ({
  useSchedules: () => ({
    schedules: mocks.schedules,
    runningById: {},
    runtimeSnapshot: null,
    loading: false,
    error: null,
    refresh: mocks.refreshSchedules,
  }),
}));

vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroups: () => ({
    config: mocks.modelGroupsConfig,
    loaded: mocks.modelGroupsLoaded,
    loadFailed: false,
  }),
}));

const codexRoute: BotModelRoute = {
  harness: 'codex',
  model: 'gpt-5',
  providerId: 'openai',
  effort: 'medium',
  fastMode: false,
};

const acpRoute: BotModelRoute = {
  harness: 'acp',
  model: 'gemini-pro',
  providerId: 'acp:agy',
  effort: '',
  fastMode: false,
};

function makeCapabilities(
  route: BotModelRoute,
  followsDefault: boolean,
): BotCapabilities {
  return {
    model: route.model,
    modelOverride: followsDefault ? null : {
      model: route.model,
      providerId: route.providerId ?? null,
      effort: route.effort ?? '',
      fastMode: route.fastMode ?? false,
    },
    providerId: route.providerId ?? null,
    effort: route.effort ?? '',
    fastMode: route.fastMode ?? false,
    harness: route.harness,
    modelChain: [route],
    modelChainOverride: followsDefault ? null : [route],
    skillMode: 'inherit',
    skillsExcluded: [],
    toolsetMode: 'inherit',
    toolsets: [],
    mcpMode: 'inherit',
    mcpServers: [],
    memory: true,
    permissions: 'ask',
  };
}

function makeBot(overrides: Partial<BotProfile> & { id: string; name: string; capabilities: BotCapabilities }): BotProfile {
  return {
    description: '',
    avatar: 'cindy',
    avatarColor: '#000',
    enabled: true,
    skills: [],
    createdAt: 1,
    sessions: [
      { id: `${overrides.id}-main`, title: 'Main', kind: 'chat', role: 'canonical', status: 'active', updatedAt: 1 },
    ],
    canonicalSessionId: `${overrides.id}-main`,
    ...overrides,
  };
}

function makeSchedule(overrides: Partial<Schedule> & { id: string; name: string }): Schedule {
  return {
    prompt: 'Run check',
    source: 'user',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    workspaceKind: 'dialogue',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration('owner-1', 1);
  mocks.navigate.mockReset();
  mocks.toastSuccess.mockReset();
  mocks.toastWarning.mockReset();
  mocks.toastError.mockReset();
  mocks.refreshSchedules.mockReset();
  mocks.refreshSchedules.mockResolvedValue(undefined);
  mocks.scheduleUpdate.mockReset();
  mocks.scheduleUpdate.mockResolvedValue({});
  mocks.setBotGlobalModelChain.mockReset();
  mocks.resetBotGlobalModelChain.mockReset();
  mocks.profileUpdate.mockReset();
  mocks.profiles = [];
  mocks.defaultChain = [codexRoute];
  mocks.schedules = [];
  mocks.modelGroupsConfig = { ...MODEL_GROUPS_DEFAULTS, routes: [] };
  mocks.modelGroupsLoaded = true;
  vi.stubGlobal('electronAPI', {
    maker: {
      schedule: {
        update: mocks.scheduleUpdate,
      },
    },
  });
});

afterEach(() => {
  cleanup();
  dataOwnerTesting.reset();
  vi.unstubAllGlobals();
});

describe('BuddyModelSettings ACP bound automation override warnings', () => {
  it('warns only for incompatible overrides bound to active sessions of ACP own-model buddies', () => {
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, false),
        sessions: [
          { id: 'alice-main', title: 'Main', kind: 'chat', role: 'canonical', status: 'active', updatedAt: 1 },
          { id: 'alice-archived', title: 'Old', kind: 'chat', role: 'history', status: 'archived', updatedAt: 1 },
          { id: 'alice-delegation', title: 'Task', kind: 'worker', role: 'delegation', status: 'active', updatedAt: 1 },
        ],
      }),
      makeBot({
        id: 'bob',
        name: 'Bob',
        capabilities: makeCapabilities(codexRoute, false),
      }),
    ];
    mocks.modelGroupsConfig = {
      ...MODEL_GROUPS_DEFAULTS,
      routes: [{ id: 'daily-group', name: 'Daily', strategy: 'order', candidates: [] }],
    };
    mocks.schedules = [
      makeSchedule({
        id: 'sch-explicit',
        name: 'Morning Brief',
        targetSessionId: 'alice-main',
        modelAgentKind: 'codex',
        model: 'gpt-5',
        providerId: 'openai',
      }),
      makeSchedule({
        id: 'sch-fastmode',
        name: 'Fast Digest',
        targetSessionId: 'alice-main',
        fastMode: true,
        status: 'paused',
      }),
      makeSchedule({
        id: 'sch-missing-group',
        name: 'Stale Group Fallback',
        targetSessionId: 'alice-main',
        modelGroup: 'removed-group',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-valid-group',
        name: 'Healthy Grouped Task',
        targetSessionId: 'alice-main',
        modelGroup: 'daily-group',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-script',
        name: 'Script Backup',
        targetSessionId: 'alice-main',
        executionMode: 'script',
        modelAgentKind: 'codex',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-standard-speed',
        name: 'Standard Speed',
        targetSessionId: 'alice-main',
        fastMode: false,
      }),
      makeSchedule({
        id: 'sch-expired',
        name: 'Expired One-Shot',
        targetSessionId: 'alice-main',
        status: 'expired',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-archived-session',
        name: 'Archived Target',
        targetSessionId: 'alice-archived',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-delegation',
        name: 'Delegation Target',
        targetSessionId: 'alice-delegation',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-bob',
        name: 'Bob Built-in Task',
        targetSessionId: 'bob-main',
        modelAgentKind: 'codex',
        model: 'gpt-5',
      }),
    ];

    render(<BuddyModelSettings />);

    const warning = screen.getByTestId('buddy-acp-schedule-warning-alice');
    expect(within(warning).getByText('Morning Brief')).toBeTruthy();
    expect(within(warning).getByText('Fast Digest')).toBeTruthy();
    expect(within(warning).getByText('Stale Group Fallback')).toBeTruthy();
    expect(within(warning).queryByText('Healthy Grouped Task')).toBeNull();
    expect(within(warning).queryByText('Script Backup')).toBeNull();
    expect(within(warning).queryByText('Standard Speed')).toBeNull();
    expect(within(warning).queryByText('Expired One-Shot')).toBeNull();
    expect(within(warning).queryByText('Archived Target')).toBeNull();
    expect(within(warning).queryByText('Delegation Target')).toBeNull();
    expect(within(warning).queryByText('Bob Built-in Task')).toBeNull();
    expect(screen.queryByTestId('buddy-acp-schedule-warning-bob')).toBeNull();
    expect(screen.queryByTestId('buddy-default-acp-schedule-warning')).toBeNull();
  });

  it('shows warning under Default model for default-following buddies when Default uses ACP', () => {
    mocks.defaultChain = [codexRoute];
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(codexRoute, true),
      }),
      makeBot({
        id: 'bob',
        name: 'Bob',
        capabilities: makeCapabilities(codexRoute, false),
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch-alice',
        name: 'Weekly Summary',
        targetSessionId: 'alice-main',
        modelAgentDeviceId: 'studio-mac',
      }),
      makeSchedule({
        id: 'sch-bob',
        name: 'Bob Daily',
        targetSessionId: 'bob-main',
        model: 'gpt-5',
      }),
    ];

    const view = render(<BuddyModelSettings />);
    expect(screen.queryByTestId('buddy-default-acp-schedule-warning')).toBeNull();

    mocks.defaultChain = [acpRoute];
    view.rerender(<BuddyModelSettings />);

    const defaultWarning = screen.getByTestId('buddy-default-acp-schedule-warning');
    expect(within(defaultWarning).getByText('Weekly Summary')).toBeTruthy();
    expect(within(defaultWarning).getByText('· Alice')).toBeTruthy();
    expect(within(defaultWarning).queryByText('Bob Daily')).toBeNull();
  });

  it('clears a single model override with exact null/false patch, deduplicates clicks, and opens scheduler focus route', async () => {
    const updateDeferred = Promise.withResolvers<unknown>();
    mocks.scheduleUpdate.mockReturnValueOnce(updateDeferred.promise);
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, false),
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch/1',
        name: 'Morning Brief',
        targetSessionId: 'alice-main',
        modelAgentKind: 'codex',
        model: 'gpt-5',
        providerId: 'openai',
        effort: 'high',
        modelAgentDeviceId: 'studio',
        fastMode: true,
      }),
    ];

    render(<BuddyModelSettings />);
    const warning = screen.getByTestId('buddy-acp-schedule-warning-alice');

    fireEvent.click(within(warning).getByRole('button', { name: 'modelGroups.buddies.acpScheduleOverrideOpen' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/scheduled?focus=sch%2F1');

    const clearBtn = within(warning).getByRole('button', { name: 'modelGroups.buddies.acpScheduleOverrideClear' });
    fireEvent.click(clearBtn);
    fireEvent.click(clearBtn);

    expect(mocks.scheduleUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleUpdate).toHaveBeenCalledWith('sch/1', {
      modelAgentKind: null,
      model: null,
      providerId: null,
      effort: null,
      modelAgentDeviceId: null,
      fastMode: false,
    });

    await act(async () => {
      updateDeferred.resolve({});
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mocks.refreshSchedules).toHaveBeenCalledTimes(1);
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'modelGroups.buddies.acpScheduleOverrideCleared:{"name":"Morning Brief"}',
      );
    });
  });

  it('aborts remaining Clear all writes and suppresses stale refresh/toast when data owner changes mid-flight', async () => {
    const firstUpdate = Promise.withResolvers<unknown>();
    mocks.scheduleUpdate.mockReturnValueOnce(firstUpdate.promise);
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, false),
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch-1',
        name: 'Task One',
        targetSessionId: 'alice-main',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-2',
        name: 'Task Two',
        targetSessionId: 'alice-main',
        model: 'gpt-5',
      }),
    ];

    render(<BuddyModelSettings />);
    const warning = screen.getByTestId('buddy-acp-schedule-warning-alice');
    fireEvent.click(within(warning).getByRole('button', { name: 'modelGroups.buddies.acpScheduleOverrideClearAll' }));

    expect(mocks.scheduleUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleUpdate).toHaveBeenCalledWith('sch-1', {
      modelAgentKind: null,
      model: null,
      providerId: null,
      effort: null,
      modelAgentDeviceId: null,
      fastMode: false,
    });

    await act(async () => {
      setDataOwnerGeneration('owner-2', 2);
      firstUpdate.resolve({});
      await Promise.resolve();
    });

    expect(mocks.scheduleUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.refreshSchedules).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('disables inline clear for project automations and excludes internal bot routines', () => {
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, false),
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch-project',
        name: 'Project Check',
        source: 'project',
        targetSessionId: 'alice-main',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-bot-routine',
        name: 'Internal Routine',
        source: 'bot',
        targetSessionId: 'alice-main',
        model: 'gpt-5',
      }),
    ];

    render(<BuddyModelSettings />);
    const warning = screen.getByTestId('buddy-acp-schedule-warning-alice');
    const items = within(warning).getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(within(warning).getByText('Project Check')).toBeTruthy();
    expect(within(warning).queryByText('Internal Routine')).toBeNull();

    expect(within(items[0]!).queryByRole('button', { name: 'modelGroups.buddies.acpScheduleOverrideClear' })).toBeNull();
    expect(within(items[0]!).getByRole('button', { name: 'modelGroups.buddies.acpScheduleOverrideOpen' })).toBeTruthy();
  });

  it('reports partial failure cleanly when Clear all succeeds on one automation and fails on another', async () => {
    mocks.scheduleUpdate
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('storage busy'));
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, false),
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch-1',
        name: 'First',
        targetSessionId: 'alice-main',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-2',
        name: 'Second',
        targetSessionId: 'alice-main',
        model: 'gpt-5',
      }),
    ];

    render(<BuddyModelSettings />);
    const warning = screen.getByTestId('buddy-acp-schedule-warning-alice');
    fireEvent.click(within(warning).getByRole('button', { name: 'modelGroups.buddies.acpScheduleOverrideClearAll' }));

    await waitFor(() => {
      expect(mocks.scheduleUpdate).toHaveBeenCalledTimes(2);
      expect(mocks.refreshSchedules).toHaveBeenCalledTimes(1);
      expect(mocks.toastWarning).toHaveBeenCalledWith(
        'modelGroups.buddies.acpScheduleOverrideClearPartialFailed:{"cleared":1,"total":2}',
      );
    });
  });

  it('avoids false-positive grouped warnings while model groups are loading unless backend already attached modelSelectionWarning', () => {
    mocks.modelGroupsLoaded = false;
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, false),
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch-loading-group',
        name: 'Grouped Pending Load',
        targetSessionId: 'alice-main',
        modelGroup: 'daily-group',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-backend-warned',
        name: 'Missing Group Backend Warned',
        targetSessionId: 'alice-main',
        modelGroup: 'gone-group',
        model: 'gpt-5',
        modelSelectionWarning: 'Plugin engine companions use their current model for automations.',
      }),
    ];

    render(<BuddyModelSettings />);
    const warning = screen.getByTestId('buddy-acp-schedule-warning-alice');
    expect(within(warning).queryByText('Grouped Pending Load')).toBeNull();
    expect(within(warning).getByText('Missing Group Backend Warned')).toBeTruthy();
  });

  it('excludes Orca collaboration links from companion ACP warnings', () => {
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, false),
        sessions: [
          { id: 'alice-main', title: 'Main', kind: 'chat', role: 'canonical', status: 'active', updatedAt: 2 },
          { id: 'alice-collab', title: 'Collab', kind: 'history', role: 'collab' as never, status: 'active', updatedAt: 3 },
        ],
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch-main',
        name: 'Main Brief',
        targetSessionId: 'alice-main',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-collab',
        name: 'Collab Automation',
        targetSessionId: 'alice-collab',
        model: 'gpt-5',
      }),
    ];

    render(<BuddyModelSettings />);
    const warning = screen.getByTestId('buddy-acp-schedule-warning-alice');
    expect(within(warning).getByText('Main Brief')).toBeTruthy();
    expect(within(warning).queryByText('Collab Automation')).toBeNull();
  });

  it('respects per-group modelRoute overrides and suppresses warnings on lanes pinned to a built-in model', async () => {
    let resolvePinned!: (value: Record<string, unknown>) => void;
    const pinnedPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolvePinned = resolve;
    });
    const groupBotSettingsList = vi.fn((groupId: string) => {
      if (groupId === 'room-pinned') return pinnedPromise;
      return Promise.resolve({});
    });
    vi.stubGlobal('electronAPI', {
      maker: {
        schedule: { update: mocks.scheduleUpdate },
        groupBotSettingsList,
      },
    });
    mocks.defaultChain = [acpRoute];
    mocks.profiles = [
      makeBot({
        id: 'alice',
        name: 'Alice',
        capabilities: makeCapabilities(acpRoute, true),
        sessions: [
          { id: 'alice-pinned-group', title: 'Pinned Room', kind: 'group', role: 'group', groupId: 'room-pinned', status: 'active', updatedAt: 2 },
          { id: 'alice-inherit-group', title: 'Inherit Room', kind: 'group', role: 'group', groupId: 'room-inherit', status: 'active', updatedAt: 3 },
        ],
      }),
    ];
    mocks.schedules = [
      makeSchedule({
        id: 'sch-pinned',
        name: 'Pinned Codex Room Task',
        targetSessionId: 'alice-pinned-group',
        model: 'gpt-5',
      }),
      makeSchedule({
        id: 'sch-inherit',
        name: 'Inheriting ACP Room Task',
        targetSessionId: 'alice-inherit-group',
        model: 'gpt-5',
      }),
    ];

    render(<BuddyModelSettings />);
    expect(screen.queryByText('Pinned Codex Room Task')).toBeNull();
    expect(screen.queryByText('Inheriting ACP Room Task')).toBeNull();

    await act(async () => {
      resolvePinned({
        alice: {
          settings: {
            projectMode: 'follow',
            projectDir: null,
            modelRoute: { agentKind: 'codex', model: 'gpt-5', providerId: 'openai', effort: 'high', fastMode: false },
            systemPrompt: '',
            allowGuestMemory: false,
            whoCanAsk: 'all',
            trustedMemberIds: [],
            guestPermission: 'chat',
            idleGuestLimitEnabled: false,
            idleGuestLimitMax: 5,
          },
          runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null },
        },
      });
    });

    await waitFor(() => {
      const warning = screen.getByTestId('buddy-default-acp-schedule-warning');
      expect(within(warning).getByText('Inheriting ACP Room Task')).toBeTruthy();
      expect(within(warning).queryByText('Pinned Codex Room Task')).toBeNull();
    });
    expect(groupBotSettingsList).toHaveBeenCalledWith('room-pinned');
    expect(groupBotSettingsList).toHaveBeenCalledWith('room-inherit');
  });
});
