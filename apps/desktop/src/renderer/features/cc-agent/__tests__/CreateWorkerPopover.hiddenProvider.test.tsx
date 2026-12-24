// @vitest-environment jsdom
import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  workerModelSelectionScope,
  writeWorkerCreationPrefs,
} from '@/state/workerCreationPrefs';
import { CreateWorkerPopover } from '../CreateWorkerPopover';

const mocks = vi.hoisted(() => ({
  capabilitiesByAgent: {
    codex: null as { availableModels: Array<{ id: string } & Record<string, unknown>> } | null,
    'claude-code': null as { availableModels: Array<{ id: string } & Record<string, unknown>> } | null,
  },
  capabilitiesLoading: false,
  capabilitiesError: null as string | null,
  providersLoading: false,
  disabledModels: [] as string[],
  pickEffort: 'high' as 'high' | 'low',
  localProviders: [] as Array<{
    id: string;
    name: string;
    connected: boolean;
    hidden?: boolean;
    suspended?: boolean;
    agents: string[];
    routing?: Record<string, { wireProtocol?: string }>;
    models: Record<string, Array<{
      id: string;
      supportsFastMode?: boolean;
      efforts?: string[];
      defaultEffort?: string | null;
      disabled?: boolean;
    }>>;
  }>,
}));

function model(id: string, efforts = ['high'], defaultEffort = 'high') {
  return { id, efforts, defaultEffort, supportsFastMode: true };
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: Record<string, unknown>) =>
    (key.startsWith('orca.workerProject.') || key === 'orca.createWorker.errors.dirRejected') && values
      ? `${key} ${Object.values(values).join(' ')}`
      : key }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    insertSystemCard: vi.fn(),
    forgetWindowSystemCard: vi.fn(),
    getRunningSnapshot: () => new Map(),
    subscribeAll: () => () => {},
  },
}));

vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroups: () => ({
    config: { routes: [], sourceRoutes: [] },
    loaded: true,
    loadFailed: false,
  }),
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

vi.mock('@/components/new-chat/AddRemoteProjectDialog', () => ({
  AddRemoteProjectDialog: () => null,
}));

vi.mock('@/hooks/useAgentCapabilities', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: (agent: 'codex' | 'claude-code' | 'pi' | null) => ({
    capabilities: agent === 'codex' || agent === 'claude-code' ? mocks.capabilitiesByAgent[agent] : null,
    loading: mocks.capabilitiesLoading,
    error: mocks.capabilitiesError,
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: mocks.localProviders.map((provider) => ({
      ...provider,
      routing: provider.routing ?? Object.fromEntries(provider.agents.map((agent) => [agent, {}])),
    })),
    loading: mocks.providersLoading,
    error: null,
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

vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => false,
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));

vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: {
    modelId: string;
    currentProviderId?: string | null;
    onProviderChange?: (providerId: string | null, modelId?: string, effort?: string, fast?: boolean) => void;
    onUnifiedSelect?: (selection: {
      engine: 'cc' | 'codex';
      modelId: string;
      providerId: string;
      effort: string;
      fast: boolean;
      favoriteUid: null;
      agentDevice?: { deviceId: string; name: string };
    }) => void;
  }) => (
    <div
      data-testid="model-selector"
      data-current-provider={props.currentProviderId ?? ''}
    >
      {props.modelId}
      <button
        type="button"
        data-testid="pick-hidden-provider"
        onClick={() => props.onProviderChange?.('hidden-provider', 'codex/gpt-5.5', mocks.pickEffort, false)}
      />
      <button
        type="button"
        data-testid="pick-hidden-unified"
        onClick={() => props.onUnifiedSelect?.({
          engine: 'codex', modelId: 'codex/gpt-5.5', providerId: 'hidden-provider',
          effort: 'high', fast: false, favoriteUid: null,
        })}
      />
    </div>
  ),
}));

vi.mock('@/components/new-chat/PermissionSelector', () => ({
  PermissionSelector: (props: { permissionMode: string }) => (
    <button type="button" data-testid="permission-selector">{props.permissionMode}</button>
  ),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: (_agent: string, providerId: string, entry: { id: string }) =>
    !mocks.disabledModels.includes(`${providerId}:${entry.id}`),
  useModelVisibilityVersion: () => 0,
}));

function useHiddenOnlyProvider(overrides: Partial<typeof mocks.localProviders[number]> = {}) {
  const gpt = model('codex/gpt-5.5');
  mocks.localProviders = [{
    id: 'hidden-provider',
    name: 'Hidden Provider',
    connected: true,
    hidden: true,
    agents: ['codex'],
    models: { codex: [gpt] },
    ...overrides,
  }];
  mocks.capabilitiesByAgent.codex = { availableModels: [gpt] };
}

function saveHiddenSelection(providerId: string | null = 'hidden-provider', savedModel = 'codex/gpt-5.5') {
  writeWorkerCreationPrefs({
    ...DEFAULT_WORKER_CREATION_PREFS,
    modelSelectionByHost: {
      [workerModelSelectionScope(null, 'local')]: {
        agent: 'codex',
        agentDeviceId: null,
        model: savedModel,
        providerId,
        effort: 'high',
        fast: false,
      },
    },
  });
}

describe('CreateWorkerPopover hidden provider routing', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      workerPrefsOwnerScopeKey: dataOwnerStorageKey,
    };
    window.localStorage.clear();
    mocks.capabilitiesByAgent.codex = { availableModels: [] };
    mocks.capabilitiesByAgent['claude-code'] = { availableModels: [] };
    mocks.capabilitiesLoading = false;
    mocks.capabilitiesError = null;
    mocks.providersLoading = false;
    mocks.disabledModels = [];
    mocks.pickEffort = 'high';
    mocks.localProviders = [];
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('requires an explicit hidden provider selection when a remote team runs a worker on this computer', async () => {
    useHiddenOnlyProvider();
    setCurrentAuthDeviceId('controller');
    onTestFinished(() => setCurrentAuthDeviceId(null));
    if (!('scrollIntoView' in HTMLElement.prototype)) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
      onTestFinished(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); });
    }
    Object.assign(window.electronAPI, {
      deviceLink: {
        invoke: async (_device: string, channel: string) => channel === 'maker:orca:execution-devices'
          ? { devices: [{ deviceId: 'controller', name: 'Studio', supported: true }] }
          : undefined,
      },
    });
    const onCreate = vi.fn();
    render(<CreateWorkerPopover open deviceId="team-host" executionDevicesEnabled onClose={vi.fn()} onCreate={onCreate} />);

    fireEvent.click(await screen.findByRole('button', { name: /^orca\.createWorker\.moreSettings/ }));
    const picker = await screen.findByRole('combobox', { name: 'orca.createWorker.executionDeviceLabel' });
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Studio/ }));
    await screen.findByText('orca.createWorker.noAvailableModels');
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('pick-hidden-unified'));
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(screen.queryByText('orca.createWorker.noAvailableModels')).toBeNull();
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      executionDeviceId: 'controller',
      model: 'codex/gpt-5.5',
      providerId: 'hidden-provider',
    })));
  });

  it('creates a local worker from a remembered hidden provider model with its explicit providerId', async () => {
    useHiddenOnlyProvider();
    saveHiddenSelection();
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    expect(screen.queryByText('orca.createWorker.noAvailableModels')).toBeNull();
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      agent: 'codex',
      model: 'codex/gpt-5.5',
      providerId: 'hidden-provider',
    })));
  });

  it('keeps a hidden-only model out of the implicit default when providerSource is null', async () => {
    useHiddenOnlyProvider();
    writeWorkerCreationPrefs({
      ...DEFAULT_WORKER_CREATION_PREFS,
      codex: { model: 'codex/gpt-5.4', effort: 'high', fast: false, providerId: null },
    });
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('orca.createWorker.noAvailableModels'));
    expect(screen.getByTestId('model-selector').textContent).toBe('codex/gpt-5.4');
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('blocks a restored hidden-only selection that has no explicit provider source', async () => {
    useHiddenOnlyProvider();
    saveHiddenSelection(null);
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    await waitFor(() => expect(submit.disabled).toBe(true));
    expect(screen.getByRole('status')).toBeTruthy();
    fireEvent.click(submit);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('submits the hidden providerId after an explicit selection', async () => {
    useHiddenOnlyProvider();
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('pick-hidden-provider'));
    await waitFor(() => expect(screen.getByTestId('model-selector').dataset.currentProvider).toBe('hidden-provider'));
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(screen.queryByText('orca.createWorker.noAvailableModels')).toBeNull();
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'codex/gpt-5.5',
      providerId: 'hidden-provider',
    })));
  });

  it('keeps the reconciled effort after an explicit selection of a hidden-only model', async () => {
    const gpt = model('codex/gpt-5.5', ['high', 'low'], 'high');
    mocks.localProviders = [{
      id: 'hidden-provider',
      name: 'Hidden Provider',
      connected: true,
      hidden: true,
      agents: ['codex'],
      models: { codex: [gpt] },
    }];
    mocks.capabilitiesByAgent.codex = { availableModels: [gpt] };
    mocks.pickEffort = 'low';
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('pick-hidden-provider'));
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'codex/gpt-5.5',
      providerId: 'hidden-provider',
      effort: 'low',
    })));
  });

  it('submits the hidden providerId after a unified selection', async () => {
    useHiddenOnlyProvider();
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('pick-hidden-unified'));
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'codex/gpt-5.5',
      providerId: 'hidden-provider',
    })));
  });

  it.each(['disconnected', 'suspended', 'disabled'] as const)(
    'still blocks a remembered hidden model when it is %s',
    async (reason) => {
      const gpt = reason === 'disabled'
        ? { ...model('codex/gpt-5.5'), disabled: true }
        : model('codex/gpt-5.5');
      mocks.localProviders = [{
        id: 'hidden-provider',
        name: 'Hidden Provider',
        connected: reason !== 'disconnected',
        suspended: reason === 'suspended',
        hidden: true,
        agents: ['codex'],
        models: { codex: [gpt] },
      }];
      mocks.capabilitiesByAgent.codex = { availableModels: [model('codex/gpt-5.5')] };
      saveHiddenSelection();
      const onCreate = vi.fn();

      render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

      const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
      await waitFor(() => expect(submit.disabled).toBe(true));
      fireEvent.click(submit);
      expect(onCreate).not.toHaveBeenCalled();
    },
  );

  it('falls back only to visible provider models when no source is specified', async () => {
    const hiddenOnly = model('codex/gpt-5.5');
    const visible = model('visible-model');
    mocks.localProviders = [
      {
        id: 'hidden-provider', name: 'Hidden Provider', connected: true, hidden: true, agents: ['codex'],
        models: { codex: [hiddenOnly] },
      },
      {
        id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
        models: { codex: [visible] },
      },
    ];
    mocks.capabilitiesByAgent.codex = { availableModels: [hiddenOnly, visible] };
    const onCreate = vi.fn();

    render(<CreateWorkerPopover open onClose={vi.fn()} onCreate={onCreate} />);

    await waitFor(() => expect(screen.getByTestId('model-selector').textContent).toBe('visible-model'));
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.createWorker.submit' });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'visible-model',
      providerId: null,
    })));
  });
});
