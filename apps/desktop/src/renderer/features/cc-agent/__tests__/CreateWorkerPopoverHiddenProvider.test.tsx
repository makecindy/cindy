// @vitest-environment jsdom
import type { ProviderView } from '@cindy/model-providers';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  writeWorkerCreationPrefs,
} from '@/state/workerCreationPrefs';
import { __resetForTest as resetProviderModelMemoryForTest } from '@/state/providerModelMemory';
import { CreateWorkerPopover, type CreateWorkerForm } from '../CreateWorkerPopover';

const mocks = vi.hoisted(() => ({
  capabilitiesByAgent: {
    codex: { availableModels: [] as Array<{ id: string; displayName: string; contextWindow: number; efforts: string[]; defaultEffort: string | null }> },
    'claude-code': { availableModels: [] as Array<{ id: string; displayName: string; contextWindow: number; efforts: string[]; defaultEffort: string | null }> },
    pi: { availableModels: [] as Array<{ id: string; displayName: string; contextWindow: number; efforts: string[]; defaultEffort: string | null }> },
  },
  localProviders: [] as ProviderView[],
  hiddenModels: [] as string[],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

vi.mock('@/hooks/useControllableDevices', () => ({
  useSelectableDevices: () => ({ devices: [], loaded: true }),
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>()),
  useDeviceLinkDeviceList: () => [],
}));

vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ leadAgentDeviceId: null, devices: [] }),
}));

vi.mock('@/hooks/usePickerPluginEngines', () => ({
  usePickerPluginEngines: () => ({
    engines: [],
    hasSources: false,
    readCatalogue: () => {},
    findEngine: () => null,
    isDeviceSettled: () => true,
  }),
}));

vi.mock('@/hooks/usePluginEngines', () => ({
  usePluginEngines: () => [],
  findPluginEngine: () => null,
  usePluginEngineIdentity: () => ({ name: '', providerName: '' }),
  useRemotePluginEngines: () => ({ engines: null }),
  requestPluginEnginesRefresh: () => {},
}));

vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroups: () => ({
    config: { routes: [], sourceRoutes: [] },
    loaded: true,
    loadFailed: false,
  }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    insertSystemCard: vi.fn(),
    forgetWindowSystemCard: vi.fn(),
    getRunningSnapshot: () => new Map(),
    subscribeAll: () => () => {},
  },
}));

vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => false,
}));

vi.mock('@/hooks/useAgentCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useAgentCapabilities')>()),
  useAgentCapabilities: (agent: 'codex' | 'claude-code' | 'pi' | null) => ({
    capabilities: agent ? mocks.capabilitiesByAgent[agent] : null,
    loading: false,
    error: null,
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: mocks.localProviders,
    loading: false,
  }),
}));

vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({
    unsupported: false,
    providers: [],
    loading: false,
    error: null,
  }),
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: (_agent: string, providerId: string, model: { id: string }) =>
    !mocks.hiddenModels.includes(`${providerId}:${model.id}`),
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: {
    modelId: string;
    currentProviderId?: string | null;
    vendorKey?: string;
    onUnifiedSelect?: (selection: {
      engine: 'cc' | 'codex' | 'pi';
      modelId: string;
      providerId: string;
      effort: string;
      fast: boolean;
      favoriteUid: null;
    }) => void;
  }) => (
    <div
      data-testid="model-selector"
      data-vendor={props.vendorKey ?? ''}
      data-current-provider={props.currentProviderId ?? ''}
    >
      {props.modelId}
      <button
        type="button"
        data-testid="pick-hidden-claude"
        onClick={() =>
          props.onUnifiedSelect?.({
            engine: 'cc',
            modelId: 'claude-sonnet-4-6',
            providerId: 'custom-claude',
            effort: 'high',
            fast: false,
            favoriteUid: null,
          })
        }
      />
    </div>
  ),
}));

vi.mock('@/components/new-chat/PermissionSelector', () => ({
  PermissionSelector: (props: { permissionMode: string }) => (
    <button type="button" data-testid="permission-selector">
      {props.permissionMode}
    </button>
  ),
}));

function claudeModel(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    displayName: id,
    name: id,
    contextWindow: 200_000,
    efforts: ['high'],
    defaultEffort: 'high',
    ...extra,
  };
}

function claudeProvider(
  id: string,
  opts: {
    connected?: boolean;
    hidden?: boolean;
    suspended?: boolean;
    models?: Array<ReturnType<typeof claudeModel>>;
  } = {},
): ProviderView {
  const models = opts.models ?? [claudeModel('claude-sonnet-4-6')];
  return {
    id,
    name: id,
    source: 'user',
    connected: opts.connected ?? true,
    ...(opts.hidden ? { hidden: true } : {}),
    ...(opts.suspended ? { suspended: true } : {}),
    agents: ['claude-code'],
    auth: { method: 'apiKey' },
    routing: { 'claude-code': {} },
    models: { 'claude-code': models },
  } as unknown as ProviderView;
}

describe('CreateWorkerPopover hidden local provider availability', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey: dataOwnerStorageKey,
      maker: { listAvailableAgents: async () => ['claude-code', 'codex', 'pi'] },
      localDb: {
        orcaWorkflows: {
          getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
        },
      },
    };
    window.localStorage.clear();
    resetProviderModelMemoryForTest();
    mocks.hiddenModels = [];
    mocks.capabilitiesByAgent.codex = { availableModels: [] };
    mocks.capabilitiesByAgent.pi = { availableModels: [] };
    mocks.capabilitiesByAgent['claude-code'] = {
      availableModels: [claudeModel('claude-sonnet-4-6'), claudeModel('claude-opus-4-8')],
    };
    mocks.localProviders = [claudeProvider('custom-claude', { hidden: true })];
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('keeps a restored local Claude Code selection submittable in single mode when its connected provider is hidden', async () => {
    writeWorkerCreationPrefs({
      ...DEFAULT_WORKER_CREATION_PREFS,
      modelSelectionByHost: {
        [JSON.stringify([null, 'local'])]: {
          agent: 'claude-code',
          agentDeviceId: null,
          model: 'claude-sonnet-4-6',
          providerId: 'custom-claude',
          effort: 'high',
          fast: false,
        },
      },
    });
    const onCreate = vi.fn<(form: CreateWorkerForm) => void>();
    mocks.localProviders = [claudeProvider('custom-claude', { hidden: false })];

    const view = render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);
    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('custom-claude'),
    );

    mocks.localProviders = [
      claudeProvider('custom-claude', {
        hidden: true,
        models: [claudeModel('claude-sonnet-4-6'), claudeModel('claude-opus-4-8')],
      }),
    ];
    view.rerender(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toContain('claude-sonnet-4-6'),
    );
    expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('custom-claude');
    expect(screen.queryByText('orca.createWorker.noAvailableModels')).toBeNull();
    expect(screen.queryByText('orca.createWorker.savedModelUnavailable')).toBeNull();

    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: 'claude-code',
          model: 'claude-sonnet-4-6',
          providerId: 'custom-claude',
        }),
      ),
    );
  });

  it('keeps a local team member submittable with its exact hidden connected Claude Code provider', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn<(members: ReadonlyArray<{ form: CreateWorkerForm }>) => boolean>(() => true);
    mocks.localProviders = [claudeProvider('custom-claude', { hidden: false })];
    const props = {
      open: true,
      forceInitialTeamMode: true,
      onClose: vi.fn(),
      onCreate: vi.fn(),
      leadModel: {
        agent: 'claude-code' as const,
        model: 'claude-sonnet-4-6',
        effort: 'high',
        fast: false,
        providerId: 'custom-claude',
      },
      teamEnable: {
        leadName: 'Lead',
        newTask: { draftKey: 'hidden-provider-team' },
        onSubmit,
      },
    };

    const view = render(<CreateWorkerPopover {...props} />);

    const local = within(await screen.findByTestId('worker-team-local-device'));
    await user.click(local.getByRole('button', { name: 'orca.teamView.addMember' }));
    const addDialog = await screen.findByRole('dialog', { name: 'orca.teamView.addMember' });
    await user.click(
      within(addDialog).getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }),
    );

    mocks.localProviders = [
      claudeProvider('custom-claude', {
        hidden: true,
        models: [claudeModel('claude-sonnet-4-6'), claudeModel('claude-opus-4-8')],
      }),
    ];
    view.rerender(<CreateWorkerPopover {...props} />);

    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    await waitFor(() =>
      expect(settings.getByTestId('model-selector').dataset.currentProvider).toBe('custom-claude'),
    );
    expect(settings.getByTestId('model-selector').textContent).toContain('claude-sonnet-4-6');
    expect(settings.queryByText('orca.createWorker.noAvailableModels')).toBeNull();
    expect(settings.queryByText('orca.createWorker.savedModelUnavailable')).toBeNull();

    const startTeam = screen.getByRole('button', {
      name: 'orca.newTaskTeam.writeToLead',
    }) as HTMLButtonElement;
    await waitFor(() => expect(startTeam.disabled).toBe(false));
    await user.click(startTeam);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const submittedMembers = onSubmit.mock.calls[0]?.[0];
    expect(submittedMembers?.[0]?.form).toMatchObject({
      agent: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'custom-claude',
    });
  });

  it('does not admit an unselected hidden provider when no explicit provider source is selected', async () => {
    mocks.localProviders = [
      claudeProvider('custom-claude', {
        hidden: true,
        models: [claudeModel('claude-sonnet-4-6')],
      }),
    ];
    const onCreate = vi.fn();

    render(
      <CreateWorkerPopover
        open
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{
          agent: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'high',
          fast: false,
          providerId: null,
        }}
      />,
    );

    expect((await screen.findByRole('status')).textContent).toContain(
      'orca.createWorker.noAvailableModels',
    );
    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('allows explicitly picking a hidden connected Claude Code provider without showing noAvailableModels or overwriting it', async () => {
    const visibleOther = claudeProvider('visible-claude', {
      hidden: false,
      models: [claudeModel('claude-opus-4-8')],
    });
    const hiddenSelected = claudeProvider('custom-claude', {
      hidden: true,
      models: [claudeModel('claude-sonnet-4-6')],
    });
    mocks.localProviders = [visibleOther, hiddenSelected];
    const onCreate = vi.fn<(form: CreateWorkerForm) => void>();

    render(
      <CreateWorkerPopover
        open
        onClose={vi.fn()}
        onCreate={onCreate}
        leadModel={{
          agent: 'claude-code',
          model: 'claude-opus-4-8',
          effort: 'high',
          fast: false,
          providerId: 'visible-claude',
        }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').textContent).toContain('claude-opus-4-8'),
    );

    fireEvent.click(screen.getByTestId('pick-hidden-claude'));

    await waitFor(() =>
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('custom-claude'),
    );
    expect(screen.getByTestId('model-selector').textContent).toContain('claude-sonnet-4-6');
    expect(screen.queryByText('orca.createWorker.noAvailableModels')).toBeNull();

    const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: 'claude-code',
          model: 'claude-sonnet-4-6',
          providerId: 'custom-claude',
        }),
      ),
    );
  });

  it.each(['disconnected', 'suspended', 'disabled-model'] as const)(
    'keeps creation blocked when the selected hidden provider is %s and does not switch to another provider',
    async (failureKind) => {
      writeWorkerCreationPrefs({
        ...DEFAULT_WORKER_CREATION_PREFS,
        modelSelectionByHost: {
          [JSON.stringify([null, 'local'])]: {
            agent: 'claude-code',
            agentDeviceId: null,
            model: 'claude-sonnet-4-6',
            providerId: 'custom-claude',
            effort: 'high',
            fast: false,
          },
        },
      });
      mocks.localProviders = [
        claudeProvider('custom-claude', {
          connected: failureKind !== 'disconnected',
          suspended: failureKind === 'suspended',
          hidden: true,
          models: [claudeModel('claude-sonnet-4-6', { disabled: failureKind === 'disabled-model' })],
        }),
        claudeProvider('other-hidden', {
          connected: true,
          hidden: true,
          models: [claudeModel('claude-sonnet-4-6')],
        }),
      ];
      const onCreate = vi.fn();

      render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

      expect((await screen.findByRole('status')).textContent).toContain(
        'orca.createWorker.noAvailableModels',
      );
      expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('custom-claude');
      const submit = screen.getByRole('button', { name: 'orca.createWorker.submit' }) as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      fireEvent.click(submit);
      expect(onCreate).not.toHaveBeenCalled();
    },
  );
});
