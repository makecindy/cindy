// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import type { PluginEnginesPickerProps } from '@/components/new-chat/PluginEnginesSection';
import type { UseFieldVoiceInputOptions } from '@/voice-input/useFieldVoiceInput';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';
import { __resetForTest as resetDraft } from '@/state/newMakerDraft';
import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, modelCatalogKey } from '../../../../../shared/controlledModelCatalog';

const state = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn(),
  references: new Map<string, unknown>(),
  loading: false,
  remoteCatalogStatus: 'ready' as 'ready' | 'unsupported' | 'error',
  localLoading: false,
  rosterLoading: false,
  rosterFailed: false,
  localCapabilities: {} as Record<string, { id: string; efforts: string[]; defaultEffort?: string }[]>,
  pendingCapabilities: new Set<string>(),
  hiddenModels: new Set<string>(),
  claudeModels: [] as { id: string; defaultEnabled: boolean; efforts: string[] }[],
  alternativeProviders: [] as ProviderView[],
  vendors: new Set(['cc', 'codex', 'pi']),
  localModels: [{ id: 'shared', efforts: ['low'], defaultEffort: 'low', supportsFastMode: false }] as {
    id: string; efforts: string[]; defaultEffort: string; supportsFastMode: boolean; defaultEnabled?: boolean;
  }[],
  remoteModels: [
    { id: 'shared', efforts: ['ultra'], supportsFastMode: true },
    { id: 'remote-only', efforts: ['ultra'], supportsFastMode: true },
  ],
  modelGroupIds: [] as string[],
  sessions: [] as { id: string; title: string; agentKind: 'codex'; orcaLeadSessionId?: string }[],
  pluginEngineShares: [] as { deviceId: string; name: string }[],
  routeDevices: [] as { deviceId: string; name: string; favoriteSource?: { providerId: string } }[],
  catalogHostDeviceId: undefined as string | undefined,
  modelRouteCalls: [] as { controlledDeviceId?: string | null; leadAgentDeviceId?: string | null }[],
  hookVoice: {} as { isBusy?: boolean; stop?: () => Promise<string | null> },
}));
vi.mock('@/voice-input/useFieldVoiceInput', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/voice-input/useFieldVoiceInput')>();
  return {
    ...original,
    useFieldVoiceInput: (options: UseFieldVoiceInputOptions) => ({
      ...original.useFieldVoiceInput(options),
      ...(options.draftKey?.startsWith('schedule-hook-gen:') ? state.hookVoice : {}),
    }),
  };
});
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({
    devices: [], pluginEngineDevices: state.pluginEngineShares, loaded: true,
    nameFor: () => null, isKnown: () => true, isReceived: () => true,
  }),
}));
vi.mock('@/lib/sessionService', () => ({ list: async () => state.sessions }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }) }));
vi.mock('@/lib/toast', () => ({ toast: { warning: state.warning, success: vi.fn(), error: state.error } }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  getCachedCapabilities: () => null,
  useAgentCapabilities: (agent: string | null, device?: string) => ({
    capabilities: { availableModels: device?.includes('automation-host') && device !== modelCatalogKey('share:team', 'automation-host')
      ? state.localModels : device && !state.loading ? state.remoteModels
      : state.localCapabilities[agent ?? ''] ?? state.localModels, hasFastMode: true },
    loading: device ? state.loading : !!agent && state.pendingCapabilities.has(agent),
  }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useAvailableAgents: () => ({ availableVendors: state.vendors,
    loaded: !state.localLoading && !state.rosterLoading && !state.rosterFailed,
    loading: state.localLoading || state.rosterLoading }),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [{ id: 'source', auth: { method: 'oauth' }, source: 'builtin', access: { kind: 'subscription' }, connected: true, agents: ['codex', 'claude-code'], routing: { codex: {}, 'claude-code': {} },
    models: { codex: state.localModels, 'claude-code': state.claudeModels } }, ...state.alternativeProviders], loading: state.localLoading }),
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  useModelVisibilityVersion: () => state.hiddenModels.size,
  isModelEnabled: (_agent: string, _provider: string, model: { id: string; defaultEnabled?: boolean }) =>
    model.defaultEnabled !== false && !state.hiddenModels.has(model.id),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ providers: state.remoteCatalogStatus === 'ready' ? [{ id: 'source', auth: { method: 'oauth' }, source: 'builtin', access: { kind: 'subscription' }, connected: true, agents: ['codex'], routing: { codex: {} },
    models: { codex: state.loading ? state.localModels : state.remoteModels } }] : [], loading: state.loading,
    unsupported: state.remoteCatalogStatus === 'unsupported',
    error: state.remoteCatalogStatus === 'ready' ? null : 'catalog unavailable' }),
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: (input: { controlledDeviceId?: string | null; leadAgentDeviceId?: string | null }) => {
    state.modelRouteCalls.push(input);
    return {
      leadAgentDeviceId: null,
      devices: state.routeDevices,
      ...(state.catalogHostDeviceId ? { catalogHostDeviceId: state.catalogHostDeviceId } : {}),
    };
  },
}));
vi.mock('@/hooks/useFeishuBot', () => ({ useFeishuBot: () => ({ status: 'disconnected' }) }));
vi.mock('@/hooks/useWecomGroupNotificationSettings', () => ({ useWecomGroupNotificationSettings: () => ({}) }));
vi.mock('@/hooks/useProjectPickerOptions', () => ({ useProjectPickerOptions: () => [] }));
vi.mock('../../hooks/useSessionReferences', () => ({ useSessionReferences: () => state.references }));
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
  ...await importOriginal<object>(),
  useModelGroups: () => ({ config: { routes: state.modelGroupIds.map((id) => ({ id, name: id, strategy: 'order', sources: [] })) } }),
}));
vi.mock('../ScheduleChips', async (importOriginal) => ({
  ...await importOriginal<object>(),
  ProjectChip: () => null, ScheduleChip: () => null, ScheduleSettingsButton: () => null,
  ModelEffortChip: ({ onSelect, followModel, ...selection }: { onSelect: (choice: unknown) => void; pluginEngines?: PluginEnginesPickerProps; followModel?: { label: string; active: boolean; onFollow: () => void } }) => (
    <>
    {followModel && <button data-active={String(followModel.active)} onClick={followModel.onFollow}>{followModel.label}</button>}
    {selection.pluginEngines?.engines.flatMap(engine => engine.models.map(model =>
      <button key={JSON.stringify([engine.providerId, engine.deviceId, model.id])}
        onClick={() => selection.pluginEngines?.onSelect({ providerId: engine.providerId, deviceId: engine.deviceId, modelId: model.id })}>
        {engine.name} {model.id}
      </button>))}
    {selection.pluginEngines && (
      <button onClick={() => selection.pluginEngines?.readCatalogue?.()}>read plugin catalogues</button>
    )}
    <button data-testid="model-selection" data-selection={JSON.stringify(selection)} onClick={() => onSelect({ engine: 'codex', modelId: 'remote-only', providerId: 'source',
      effort: 'ultra', fast: true, agentDevice: { deviceId: 'studio' } })}>select remote</button>
    <button onClick={() => onSelect({ engine: 'codex', modelId: 'remote-only', providerId: 'source',
      effort: 'ultra', fast: true, agentDevice: { deviceId: 'share:team' } })}>select share</button>
    <button onClick={() => onSelect({ engine: 'codex', modelId: 'shared', providerId: 'source',
      effort: 'low', fast: false, agentDevice: null })}>select host</button>
    </>
  ),
}));

import { ScheduleFormDialog } from '../ScheduleFormDialog';
import { createScheduleOnDevice, updateScheduleOnDevice } from '../../lib/schedulerTransport';

function schedule(patch: Partial<Schedule> = {}): Schedule {
  return { id: 'schedule', name: 'Test', prompt: 'Check work', agentKind: 'codex',
    model: 'shared', providerId: 'source', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: false, workspaceKind: 'dialogue', useWorktree: false,
    notify: { desktop: true, feishu: false }, status: 'active', kind: 'cron', source: 'user',
    jobType: 'prompt', createdAt: 1, updatedAt: 1, ...patch };
}
function mount(initial: Schedule) {
  const onSubmit = vi.fn(async (_input: unknown, _edit: boolean) => {});
  const element = () => <ScheduleFormDialog open initial={initial} onOpenChange={() => {}} onSubmit={onSubmit} />;
  const view = render(element());
  return { onSubmit, refresh: () => view.rerender(element()),
    save: () => fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' })) };
}

it('keeps localized switch guidance and redacted diagnostics after a rejected save', async () => {
  const h = mount(schedule());
  h.onSubmit.mockRejectedValueOnce(new Error('[SSH_HARNESS_SWITCH_UNSUPPORTED] technical diagnostic api_key=private-value'));
  h.save();
  await waitFor(() => expect(screen.getByText('chat.remoteError.SSH_HARNESS_SWITCH_UNSUPPORTED')).toBeTruthy());
  expect(state.error).toHaveBeenCalledExactlyOnceWith('chat.remoteError.SSH_HARNESS_SWITCH_UNSUPPORTED');
  expect(screen.queryByText(/technical diagnostic/)).toBeNull();
  fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
  expect(screen.getByText(/technical diagnostic/).textContent).toContain('[REDACTED]');
  expect(screen.queryByText(/private-value/)).toBeNull();
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('chat.remoteError.SSH_HARNESS_SWITCH_UNSUPPORTED')).toBeNull();
});
it('creates an automation on a standalone Host without asking for desktop notifications', async () => {
  const host = 'automation-host';
  const created: Array<Record<string, unknown>> = [];
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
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
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  render(<ScheduleFormDialog open initial={null} targetDeviceId={host}
    initialValues={{ name: 'Host job', prompt: 'Run check' }}
    onOpenChange={() => {}} onSubmit={(input, _edit, device) =>
      createScheduleOnDevice(device ?? null, input as never).then(() => undefined)} />);
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  await waitFor(() => expect(created).toHaveLength(1));
  expect(created[0]).toMatchObject({ notify: { desktop: false } });
  expect(invoke).toHaveBeenCalledWith(host, 'maker:get-capabilities', [expect.any(String)], { background: false });
});

beforeEach(() => {
  vi.clearAllMocks();
  state.references.clear();
  state.hiddenModels.clear();
  state.claudeModels = [];
  state.alternativeProviders = [];
  state.localModels = [{ id: 'shared', efforts: ['low'], defaultEffort: 'low', supportsFastMode: false }];
  state.loading = false;
  state.remoteCatalogStatus = 'ready';
  state.localLoading = false;
  state.rosterLoading = false;
  state.rosterFailed = false;
  state.localCapabilities = {};
  state.pendingCapabilities.clear();
  state.vendors = new Set(['cc', 'codex', 'pi']);
  state.modelGroupIds = [];
  state.sessions = [];
  state.pluginEngineShares = [];
  state.routeDevices = [];
  state.catalogHostDeviceId = undefined;
  state.modelRouteCalls = [];
  state.hookVoice = {};
  localStorage.clear();
  vi.stubGlobal('electronAPI', { localDb: { bots: {
    list: vi.fn(async () => { throw new Error('full roster unavailable'); }),
    ownsProject: async () => true,
  } }, gitContext: { githubAppStatus: async () => ({ available: true, login: null }) }, maker: { schedule: {
    webhookReceiver: async () => 'cloud', scriptCapabilityStatus: async () => ({ statuses: [] }),
  } } });
  resetDraft();
});
afterEach(cleanup);
afterEach(resetPluginEnginesStoreForTests);
afterEach(() => vi.unstubAllGlobals());

it('saves the selected Worker ID from the owning-task picker', async () => {
  state.sessions = [
    { id: 'worker-a', title: 'Analyst', agentKind: 'codex', orcaLeadSessionId: 'lead-a' },
    { id: 'worker-b', title: 'Analyst', agentKind: 'codex', orcaLeadSessionId: 'lead-b' },
    { id: 'lead-a', title: 'Lead Atlas', agentKind: 'codex' },
    { id: 'lead-b', title: 'Lead Beacon', agentKind: 'codex' },
  ];
  for (const id of ['worker-a', 'worker-b']) {
    state.references.set(id, { sessionId: id, state: 'available', status: 'active', agentKind: 'codex' });
  }
  const h = mount(schedule({ targetSessionId: 'worker-a' }));
  const picker = await screen.findByRole('combobox', { name: 'scheduler.editor.thread.label' });
  expect(screen.getByRole('option', { name: 'Analyst · Codex · Lead Atlas' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'Analyst · Codex · Lead Beacon' })).toBeTruthy();
  fireEvent.change(picker, { target: { value: 'worker-b' } });
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenCalledWith(
    expect.objectContaining({ targetSessionId: 'worker-b' }), true,
  ));
});

it('does not send clears for a binding or model group the opened remote automation never had', async () => {
  const invoke = vi.fn(async () => ({}));
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  const initial = schedule();
  const h = mount(initial);
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenCalledTimes(1));
  const submitted = h.onSubmit.mock.calls[0][0] as Record<string, unknown>;
  expect(Object.prototype.hasOwnProperty.call(submitted, 'targetSessionId')).toBe(true);
  expect(Object.prototype.hasOwnProperty.call(submitted, 'modelGroup')).toBe(true);
  await updateScheduleOnDevice('dev-a', initial.id, submitted, initial);
  const wire = JSON.parse(JSON.stringify(invoke.mock.calls))[0][2][1];
  expect(wire).not.toHaveProperty('targetSessionId');
  expect(wire).not.toHaveProperty('modelGroup');
});

it('keeps the saved sender visible but does not offer an unavailable group sender', async () => {
  const targets = vi.fn(async () => []);
  window.electronAPI.maker.schedule.groupDeliveryTargets = targets;
  mount(schedule({
    groupDelivery: { groupId: '6883471d-130a-4908-a3de-c94466fc51a1', groupName: 'Legacy group', sender: 'assistant' },
  }));
  await waitFor(() => expect(targets).toHaveBeenCalledOnce());
  const sender = screen.getByRole<HTMLButtonElement>('button', { name: 'scheduler.editor.fields.groupSenderAssistant' });
  expect(sender.disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Legacy group' })).toBeTruthy();
});

it('creates and reopens an automation with a plugin engine received through a provider share', async () => {
  state.pluginEngineShares = [{ deviceId: 'share:s1', name: 'Shared by Magi' }];
  const sharedEngine = {
    key: 'ghost:engine', providerId: 'acp-plugin:ghost:engine', ghostId: 'ghost', harnessId: 'engine', name: 'Engine',
    availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'M1' }],
    permissionModes: [], defaultPermissionMode: 'default', remoteUse: { supported: true, enabled: true },
  };
  Object.assign(window.electronAPI, { deviceLink: { invoke: async () => [sharedEngine] } });
  const submit = vi.fn<ComponentProps<typeof ScheduleFormDialog>['onSubmit']>(async () => {});
  const view = render(<ScheduleFormDialog open initial={null} initialValues={{ name: 'New', prompt: 'Check' }}
    onOpenChange={() => {}} onSubmit={submit} />);
  fireEvent.click(screen.getByRole('button', { name: 'read plugin catalogues' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Engine m1' }));
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  const [saved, edit] = submit.mock.calls[0];
  expect(edit).toBe(false);
  expect(saved).toMatchObject({ agentKind: 'acp', providerId: 'acp-plugin:ghost:engine', model: 'm1',
    agentDeviceId: 'share:s1', modelAgentDeviceId: 'share:s1' });
  view.unmount();
  const { agentKind, model, providerId, modelAgentKind, modelAgentDeviceId, agentDeviceId } = saved;
  const reopened = mount(schedule({ agentKind, model, providerId, modelAgentKind, modelAgentDeviceId, agentDeviceId }));
  expect(JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!).pluginEngines.active)
    .toMatchObject({ providerId: saved.providerId, modelId: saved.model, deviceId: 'share:s1' });
  reopened.save();
  await waitFor(() => expect(reopened.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    modelAgentDeviceId: 'share:s1', providerId: saved.providerId, model: saved.model,
  }), true));
});

it('preserves configured run options when saving after editing the title', async () => {
  const expireAt = new Date(2027, 4, 1, 18, 30).getTime();
  const h = mount(
    schedule({
      expireAt,
      persistentSession: true,
      silentWhenIdle: true,
      notify: { desktop: true, feishu: true },
      preRunHook: { command: 'node check.mjs' },
    }),
  );
  expect(screen.getByPlaceholderText('scheduler.editor.preRunHook.commandPlaceholder').getAttribute('value')).toBe('node check.mjs');
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.promptDialog.namePlaceholder'), {
    target: { value: 'Renamed' },
  });
  h.save();
  await waitFor(() =>
    expect(h.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Renamed',
        expireAt,
        persistentSession: true,
        silentWhenIdle: true,
        notify: expect.objectContaining({ feishu: true }),
        preRunHook: expect.objectContaining({ command: 'node check.mjs' }),
      }),
      true,
    ),
  );
});

it('edits and clears a deadline through its compact picker', async () => {
  const h = mount(schedule());
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.deadline.label' }));
  const input = await screen.findByLabelText('scheduler.deadline.label', { selector: 'input' });
  fireEvent.change(input, { target: { value: '2027-05-02T09:15' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    expireAt: new Date(2027, 4, 2, 9, 15).getTime(),
  }), true));
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.deadline.label' }));
  fireEvent.click(await screen.findByRole('button', { name: 'scheduler.deadline.clear' }));
  fireEvent.keyDown(screen.getByLabelText('scheduler.deadline.label', { selector: 'input' }), { key: 'Escape' });
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ expireAt: null }), true));
});

it('reports an invalid pre-run command and accepts its correction without losing the form', async () => {
  const h = mount(schedule({ preRunHook: { command: 'node check.mjs' } }));
  fireEvent.change(await screen.findByPlaceholderText('scheduler.editor.preRunHook.commandPlaceholder'), { target: { value: '' } });
  h.save();
  expect(h.onSubmit).not.toHaveBeenCalled();
  expect(state.warning).toHaveBeenCalledWith(
    'scheduler.editor.validation.preRunHookCommandRequired',
  );
  const command = await screen.findByPlaceholderText(
    'scheduler.editor.preRunHook.commandPlaceholder',
  );
  fireEvent.change(command, { target: { value: 'node fixed.mjs' } });
  h.save();
  await waitFor(() =>
    expect(h.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        preRunHook: expect.objectContaining({ command: 'node fixed.mjs' }),
      }),
      true,
    ),
  );
});

it('allows calibrated creation after a roster lookup fails, but waits while it is pending', async () => {
  state.rosterLoading = true;
  state.vendors = new Set();
  localStorage.setItem('xdt:scheduleFormPrefs:v1', JSON.stringify({ agentKind: 'codex',
    lastByAgent: { codex: { model: 'removed', providerId: 'source', effort: 'high' } },
  }));
  const onSubmit = vi.fn(async () => {});
  const initialValues = { name: 'New', prompt: 'Check work' };
  const element = () => <ScheduleFormDialog open initial={null} initialValues={initialValues}
    onOpenChange={() => {}} onSubmit={onSubmit} />;
  const view = render(element());
  const create = screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' });
  expect((create as HTMLButtonElement).disabled).toBe(true);
  state.rosterLoading = false;
  state.rosterFailed = true;
  view.rerender(element());
  expect((create as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(create);
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind: 'codex', model: 'shared', providerId: 'source', effort: 'low',
  }), false));
});

it('sends the explicit local Harness and location when generating a bound hook', async () => {
  const generatePreRunHook = vi.fn(async () => ({ ok: false, reason: 'no_candidate', attempts: [] }));
  vi.stubGlobal('electronAPI', { maker: { schedule: { generatePreRunHook, webhookReceiver: async () => 'cloud' } } });
  state.references.set('bound', { id: 'bound', state: 'available', status: 'active', agentKind: 'claude-code', agentDeviceId: 'studio' });
  mount(schedule({ targetSessionId: 'bound', modelAgentKind: 'codex', modelAgentDeviceId: '', providerId: '',
    preRunHook: { command: 'node check.mjs' } }));
  fireEvent.click(await screen.findByRole('button', { name: 'scheduler.editor.preRunHook.aiModify' }));
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.preRunHook.aiPlaceholder'), { target: { value: 'check changes' } });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.preRunHook.aiGenerate' }));
  await waitFor(() => expect(generatePreRunHook).toHaveBeenCalledWith(expect.objectContaining({
    targetSessionId: 'bound', modelAgentDeviceId: '', agentKind: 'codex', model: 'shared', resolveBoundSessionRoute: true,
  })));
});

it('translates the missing Node dependency when generating a hook', async () => {
  const generatePreRunHook = vi.fn().mockRejectedValue(new Error('[INTERNAL] HOOK_NODE_REQUIRED'));
  vi.stubGlobal('electronAPI', { maker: { schedule: { generatePreRunHook, webhookReceiver: async () => 'cloud' } } });
  mount(schedule({ preRunHook: { command: 'node check.mjs' } }));
  fireEvent.click(await screen.findByRole('button', { name: 'scheduler.editor.preRunHook.aiModify' }));
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.preRunHook.aiPlaceholder'), { target: { value: 'check changes' } });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.preRunHook.aiGenerate' }));
  await waitFor(() => expect(state.error).toHaveBeenCalledWith('schedulerNodeMissing.generate'));
});

describe('pre-run hook generation that outlives its form', () => {
  const taskA = schedule({ id: 'task-a', name: 'Task A', preRunHook: { command: 'node a.mjs' } });
  const taskB = schedule({ id: 'task-b', name: 'Task B', preRunHook: { command: 'node b.mjs' } });
  const generated = (name: string) => ({
    ok: true, command: `node ${name}.mjs`, filePath: `/hooks/${name}.mjs`,
    test: { decision: 'run', exitCode: 0, durationMs: 1, stdout: '', stderr: '' },
  });
  const setup = () => {
    const runs: PromiseWithResolvers<unknown>[] = [];
    const generatePreRunHook = vi.fn((_input: { description: string; scheduleName?: string }) => {
      const run = Promise.withResolvers<unknown>();
      runs.push(run);
      return run.promise;
    });
    Object.assign(window.electronAPI.maker.schedule, { generatePreRunHook });
    const onSubmit = vi.fn(async (_input: unknown, _edit: boolean) => {});
    const element = (open: boolean, initial: Schedule | null) => (
      <ScheduleFormDialog open={open} initial={initial} onOpenChange={() => {}} onSubmit={onSubmit} />
    );
    const view = render(element(true, taskA));
    return { generatePreRunHook, onSubmit, runs, unmount: view.unmount,
      show: (initial: Schedule) => view.rerender(element(true, initial)),
      close: () => view.rerender(element(false, null)) };
  };
  const generateButton = () =>
    screen.getByRole<HTMLButtonElement>('button', { name: 'scheduler.editor.preRunHook.aiGenerate' });
  const generate = (description: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.preRunHook.aiModify' }));
    fireEvent.change(screen.getByPlaceholderText('scheduler.editor.preRunHook.aiPlaceholder'), {
      target: { value: description },
    });
    fireEvent.click(generateButton());
  };
  const command = () =>
    screen.getByPlaceholderText<HTMLInputElement>('scheduler.editor.preRunHook.commandPlaceholder').value;
  const outcomes: { outcome: string; settle: (run: PromiseWithResolvers<unknown>) => void }[] = [
    { outcome: 'success', settle: (run) => run.resolve(generated('stale')) },
    { outcome: 'failure', settle: (run) => run.resolve({ ok: false, reason: 'no_candidate', attempts: [] }) },
    { outcome: 'rejection', settle: (run) => run.reject(new Error('stale error')) },
  ];
  const transitions: { transition: string; next: Schedule; closes: boolean }[] = [
    { transition: 'closing and opening another task', next: taskB, closes: true },
    { transition: 'closing and reopening the same task', next: taskA, closes: true },
    { transition: 'switching directly to another task', next: taskB, closes: false },
  ];

  it.each(transitions.flatMap((transition) => outcomes.map((outcome) => ({ ...transition, ...outcome }))))(
    'ignores a late $outcome after $transition',
    async ({ next, closes, settle }) => {
      const h = setup();
      generate('stale request');
      expect(h.runs).toHaveLength(1);
      if (closes) h.close();
      h.show(next);
      fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.preRunHook.aiModify' }));
      fireEvent.change(screen.getByPlaceholderText('scheduler.editor.preRunHook.aiPlaceholder'), {
        target: { value: 'new draft' },
      });
      await act(async () => settle(h.runs[0]!));

      expect(command()).toBe(next.preRunHook!.command);
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('scheduler.editor.preRunHook.aiPlaceholder').value)
        .toBe('new draft');
      expect(generateButton().disabled).toBe(false);
      expect(screen.queryByText('scheduler.editor.preRunHook.aiDone')).toBeNull();
      expect(screen.queryByText('scheduler.editor.preRunHook.resultRun')).toBeNull();
      expect(screen.queryByText('scheduler.editor.preRunHook.aiFailure.no_candidate')).toBeNull();
      expect(state.error).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
      await waitFor(() => expect(h.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        name: next.name, preRunHook: expect.objectContaining({ command: next.preRunHook!.command }),
      }), true));
    },
  );

  it.each(['close', 'unmount'] as const)('stays silent when generation fails after %s', async (leave) => {
    const h = setup();
    generate('stale request');
    h[leave]();
    await act(async () => h.runs[0]!.reject(new Error('stale error')));
    expect(state.error).not.toHaveBeenCalled();
  });

  it('keeps a newer generation loading when the older one settles, then applies only the newer result', async () => {
    const h = setup();
    generate('stale request');
    h.close();
    h.show(taskB);
    generate('fresh request');
    expect(h.runs).toHaveLength(2);
    await act(async () => h.runs[0]!.resolve(generated('stale')));
    expect(command()).toBe('node b.mjs');
    expect(generateButton().disabled).toBe(true);
    await act(async () => h.runs[1]!.resolve(generated('fresh')));
    expect(command()).toBe('node fresh.mjs');
    expect(screen.getByText('scheduler.editor.preRunHook.aiDone')).toBeTruthy();
    generate('again');
    expect(h.runs).toHaveLength(3);
  });

  it('does not start the old request or block the new form when voice input stops after a switch', async () => {
    const h = setup();
    const stopped = Promise.withResolvers<string | null>();
    state.hookVoice = { isBusy: true, stop: () => stopped.promise };
    generate('stale request');
    expect(generateButton().disabled).toBe(true);
    state.hookVoice = {};
    h.close();
    h.show(taskB);
    generate('fresh request');
    expect(h.generatePreRunHook.mock.calls.map(([input]) => input.scheduleName)).toEqual(['Task B']);
    await act(async () => stopped.resolve('stale request'));
    expect(h.generatePreRunHook).toHaveBeenCalledTimes(1);
    expect(generateButton().disabled).toBe(true);
    await act(async () => h.runs[0]!.resolve(generated('fresh')));
    expect(command()).toBe('node fresh.mjs');
  });
});

it('keeps the saved Webhook trigger while signed out', async () => {
  vi.stubGlobal('electronAPI', { maker: { schedule: { webhookReceiver: async () => 'signed-out' } } });
  const form = mount(schedule({ webhookTrigger: { endpointId: 'endpoint', events: ['check_suite'] } }));
  expect(screen.getByRole('radio', { name: 'scheduler.editor.trigger.event' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('combobox', { name: 'scheduler.editor.webhook.sourceLabel' })).toBeNull();
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    webhookTrigger: { events: ['check_suite'], source: { preset: 'github' } },
  }), true));
});

it('offers plugin events while signed out and saves the chosen plugin', async () => {
  const listEventSources = vi.fn(async () => [{ plugin: 'public/chat', name: 'Chat', state: 'listening',
    events: [{ type: 'message.received', name: 'Message', fields: ['chatId'] }, { type: 'mention', name: 'Mention', fields: [] }] }]);
  vi.stubGlobal('electronAPI', {
    maker: { schedule: { webhookReceiver: async () => 'signed-out' } },
    ghosts: { listEventSources, onChanged: () => () => undefined },
  });
  const form = mount(schedule());
  const trigger = await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' });
  await waitFor(() => expect(listEventSources).toHaveBeenCalled());
  await act(async () => { await listEventSources.mock.results[0]!.value; });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Mention' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: true, webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'public/chat', events: ['mention'] }] } },
  }), true));
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.webhook.plugin.filterAdd' }));
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.webhook.plugin.filterAdd' }));
  fireEvent.change(screen.getAllByRole('textbox', { name: 'scheduler.editor.webhook.plugin.filterValue' })[0]!, { target: { value: 'c1' } });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'public/chat', events: ['mention'],
      filters: [{ field: 'chatId', operator: 'equals', value: 'c1' }] }] } },
  }), true));
});

it.each(['agent', 'script'] as const)('lets an event trigger add timed checks for %s execution', async (executionMode) => {
  const form = mount(schedule({ executionMode,
    ...(executionMode === 'script' ? { workspaceKind: 'project' as const, workingDir: '/test-project', scriptConfig: { command: 'node check.cjs', capabilities: [] } } : {}),
  }));
  fireEvent.click(await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: true, webhookTrigger: expect.objectContaining({ source: { preset: 'github' } }), executionMode,
  }), true));
  fireEvent.click(screen.getByRole('checkbox', { name: 'scheduler.prTrigger.timed' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: false, recurring: true, webhookTrigger: expect.objectContaining({ source: { preset: 'github' } }), executionMode,
  }), true));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.trigger.timed' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: false, recurring: true, cronExpr: '0 9 * * *', webhookTrigger: null,
  }), true));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.fields.manually' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: true, webhookTrigger: null,
  }), true));
});

it('explains GitHub review and pre-run script limits without blocking save', async () => {
  const prTrigger = { url: 'https://github.com/example/project/pull/23', change: 'review' as const };
  const form = mount(schedule({ manual: false, prTrigger, preRunHook: { command: 'node check.mjs' } }));
  expect(await screen.findByText('scheduler.prTrigger.githubReviewHint')).toBeTruthy();
  expect(screen.getByText('scheduler.prTrigger.githubHookTimedHint')).toBeTruthy();
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    prTrigger, preRunHook: expect.objectContaining({ command: 'node check.mjs' }),
  }), true));
  fireEvent.click(screen.getByRole('combobox', { name: 'scheduler.prTrigger.condition' }));
  fireEvent.click(screen.getByRole('option', { name: 'scheduler.prTrigger.any' }));
  expect(screen.queryByText('scheduler.prTrigger.githubReviewHint')).toBeNull();
  expect(screen.queryByText('scheduler.prTrigger.githubHookTimedHint')).toBeNull();
});

it.each([
  { url: 'https://github.com/example/project/pull/23', change: 'review', manual: true, hook: true, expected: 'scheduler.prTrigger.githubHookEventHint' },
  { url: 'https://github.com/example/project/pull/23', change: 'review', manual: false, hook: false, expected: null },
  { url: 'https://git.example.com/group/app/-/merge_requests/23', change: 'review', manual: false, hook: true, expected: null },
] as const)('shows combination guidance only for a GitHub PR with a hook: $url $manual $hook', async ({ url, change, manual, hook, expected }) => {
  mount(schedule({ manual, prTrigger: { url, change }, preRunHook: hook ? { command: 'node check.mjs' } : undefined }));
  await screen.findByRole('combobox', { name: 'scheduler.prTrigger.condition' });
  if (expected) expect(screen.getByText(expected)).toBeTruthy();
  else expect(screen.queryByText(/scheduler\.prTrigger\.githubHook/)).toBeNull();
  if (url.includes('git.example.com')) expect(screen.queryByText('scheduler.prTrigger.githubReviewHint')).toBeNull();
});

it('saves a single PR with optional timed checks and can remove the rule', async () => {
  const form = mount(schedule({}));
  fireEvent.click(await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.item' }));
  const url = 'https://github.com/example/project/pull/23';
  fireEvent.change(screen.getByRole('textbox', { name: 'scheduler.editor.webhook.item.label' }), { target: { value: url } });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: true, prTrigger: { url, change: 'any' }, webhookTrigger: null,
  }), true));
  fireEvent.click(screen.getByText('scheduler.prTrigger.timed'));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: false, prTrigger: { url, change: 'any' },
  }), true));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.repository' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    prTrigger: null, webhookTrigger: expect.objectContaining({ source: { preset: 'github' } }),
  }), true));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.trigger.timed' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ prTrigger: null, webhookTrigger: null }), true));
});

it('identifies an Issue from owner/repo#number and saves it as a numbered GitHub App source', async () => {
  const resolveGithubItem = vi.fn(async () => ({ ok: true, kind: 'issue', title: 'Crash on start', state: 'open' }));
  vi.stubGlobal('electronAPI', { gitContext: { githubAppStatus: async () => ({ available: true, login: null }), resolveGithubItem },
    maker: { schedule: { webhookReceiver: async () => 'cloud', scriptCapabilityStatus: async () => ({ statuses: [] }) } } });
  const form = mount(schedule({}));
  fireEvent.click(await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.item' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'scheduler.editor.webhook.item.label' }), { target: { value: 'Example/Project#7' } });
  await waitFor(() => expect(resolveGithubItem).toHaveBeenCalledWith('example/project', 7));
  await screen.findByRole('combobox', { name: 'scheduler.prTrigger.condition' });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    webhookTrigger: { events: ['issues', 'issue_comment'], source: { preset: 'github-app', repositories: ['example/project'], number: 7 } },
  }), true));
  expect((form.onSubmit.mock.lastCall?.[0] as { prTrigger?: unknown } | undefined)?.prTrigger ?? null).toBeNull();
});

it('clears a previously saved GitHub item as soon as the input is edited and blocks saving until re-identified', async () => {
  let finishLookup!: (result: { ok: true; kind: 'issue'; title: string; state: 'open' }) => void;
  const resolveGithubItem = vi.fn((_repo: string, num: number) => num === 99
    ? new Promise((resolve) => { finishLookup = resolve; })
    : Promise.resolve({ ok: true, kind: 'pr', title: 'Old PR', state: 'open' }));
  vi.stubGlobal('electronAPI', { gitContext: { githubAppStatus: async () => ({ available: true, login: null }), resolveGithubItem },
    maker: { schedule: { webhookReceiver: async () => 'cloud', scriptCapabilityStatus: async () => ({ statuses: [] }) } } });
  const form = mount(schedule({ manual: true, prTrigger: { url: 'https://github.com/example/project/pull/1', change: 'any' } }));
  const input = await screen.findByRole('textbox', { name: 'scheduler.editor.webhook.item.label' });
  fireEvent.change(input, { target: { value: 'Example/Project#99' } });
  form.save();
  expect(form.onSubmit).not.toHaveBeenCalled();
  expect(screen.getByText('scheduler.editor.webhook.item.resolving')).toBeTruthy();
  await waitFor(() => expect(resolveGithubItem).toHaveBeenCalledWith('example/project', 99));
  finishLookup({ ok: true, kind: 'issue', title: 'Replacement issue', state: 'open' });
  await screen.findByRole('combobox', { name: 'scheduler.prTrigger.condition' });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    prTrigger: null,
    webhookTrigger: { events: ['issues', 'issue_comment'], source: { preset: 'github-app', repositories: ['example/project'], number: 99 } },
  }), true));
});

it.each([
  ['https://gitlab.example.com/Group/App/-/merge_requests/12', {
    manual: false, recurring: true, cronExpr: '*/10 * * * *',
    prTrigger: { url: 'https://gitlab.example.com/group/app/-/merge_requests/12', change: 'any' },
  }],
  ['https://gitlab.example.com/group/app/-/issues/3', {
    manual: true,
    webhookTrigger: { events: ['issue'], source: { preset: 'gitlab', repository: 'group/app', number: 3 } },
  }],
] as const)('saves a specific GitLab item from %s', async (link, expected) => {
  const form = mount(schedule({}));
  fireEvent.click(await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'scheduler.editor.webhook.sourceLabel' }));
  fireEvent.click(screen.getByRole('option', { name: 'GitLab' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.gitlabItem' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'scheduler.editor.webhook.gitlabItem.label' }), { target: { value: link } });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining(expected), true));
});

describe('GitLab through the GitLab plugin', () => {
  const gitlabPlugin = () => {
    const listEventSources = vi.fn(async () => [{ plugin: 'cindy-gitlab', name: 'GitLab', state: 'listening', events: [
      { type: 'merge_request.merged', name: 'MR merged', fields: ['project'] },
      { type: 'issue.comment', name: 'Issue comment', fields: ['project'] },
    ] }]);
    vi.stubGlobal('electronAPI', {
      maker: { schedule: { webhookReceiver: async () => 'signed-out' } },
      ghosts: { listEventSources, onChanged: () => () => undefined },
    });
    return listEventSources;
  };
  const chooseGitlab = async (listEventSources: ReturnType<typeof gitlabPlugin>) => {
    const trigger = await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' });
    await waitFor(() => expect(listEventSources).toHaveBeenCalled());
    await act(async () => { await listEventSources.mock.results[0]!.value; });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('combobox', { name: 'scheduler.editor.webhook.sourceLabel' }));
    fireEvent.click(screen.getByRole('option', { name: 'GitLab' }));
  };

  it('watches a whole project while signed out', async () => {
    const listEventSources = gitlabPlugin();
    const form = mount(schedule());
    await chooseGitlab(listEventSources);
    expect((screen.getByRole('radio', { name: 'scheduler.editor.webhook.gitlabPluginConnection' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'scheduler.editor.webhook.gitlabPlugin.projectLabel' }),
      { target: { value: 'https://git.example.com/Group/App' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'MR merged' }));
    form.save();
    await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'cindy-gitlab', events: ['merge_request.merged'], filters: [
        { field: 'host', operator: 'equals', value: 'git.example.com' },
        { field: 'project', operator: 'equals', value: 'group/app' },
      ] }] } },
    }), true));
  });

  it('watches one issue, including new comments', async () => {
    const listEventSources = gitlabPlugin();
    const form = mount(schedule());
    await chooseGitlab(listEventSources);
    fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.gitlabItem' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'scheduler.editor.webhook.gitlabItem.label' }), { target: { value: 'group/app#3' } });
    fireEvent.click(await screen.findByRole('combobox', { name: 'scheduler.prTrigger.condition' }));
    fireEvent.click(screen.getByRole('option', { name: 'scheduler.editor.webhook.gitlabItem.issueChange.comment' }));
    form.save();
    await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'cindy-gitlab', events: ['issue.comment'], filters: [
        { field: 'project', operator: 'equals', value: 'group/app' },
        { field: 'iid', operator: 'equals', value: '3' },
        { field: 'kind', operator: 'equals', value: 'issue' },
      ] }] } },
    }), true));
  });

  it('defaults a specific MR to the GitLab plugin', async () => {
    const listEventSources = gitlabPlugin();
    const form = mount(schedule());
    await chooseGitlab(listEventSources);
    fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.gitlabItem' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'scheduler.editor.webhook.gitlabItem.label' }),
      { target: { value: 'https://git.example.com/Group/App/-/merge_requests/12' } });
    expect((await screen.findByRole('radio', { name: 'scheduler.editor.webhook.gitlabPluginConnection' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('combobox', { name: 'scheduler.prTrigger.condition' }));
    fireEvent.click(screen.getByRole('option', { name: 'scheduler.editor.webhook.gitlabItem.mrChange.merged' }));
    form.save();
    await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      manual: true,
      webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'cindy-gitlab', events: ['merge_request.merged'], filters: [
        { field: 'host', operator: 'equals', value: 'git.example.com' },
        { field: 'project', operator: 'equals', value: 'group/app' },
        { field: 'iid', operator: 'equals', value: '12' },
        { field: 'kind', operator: 'equals', value: 'mr' },
      ] }] } },
    }), true));
  });

  it('keeps timed state check selected when reopening a saved GitLab MR prTrigger, and allows switching to the plugin', async () => {
    const listEventSources = gitlabPlugin();
    const existing = mount(schedule({
      manual: false,
      prTrigger: { url: 'https://git.example.com/group/app/-/merge_requests/12', change: 'merged' },
    }));
    await waitFor(() => expect(listEventSources).toHaveBeenCalled());
    await act(async () => { await listEventSources.mock.results[0]!.value; });
    expect((await screen.findByRole('radio', { name: 'scheduler.editor.webhook.gitlabMrPollConnection' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.gitlabPluginConnection' }));
    existing.save();
    await waitFor(() => expect(existing.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      prTrigger: null,
      webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'cindy-gitlab', events: ['merge_request.merged'], filters: [
        { field: 'host', operator: 'equals', value: 'git.example.com' },
        { field: 'project', operator: 'equals', value: 'group/app' },
        { field: 'iid', operator: 'equals', value: '12' },
        { field: 'kind', operator: 'equals', value: 'mr' },
      ] }] } },
    }), true));
  });
});

it('asks for a sigil when a GitLab item is only a number', async () => {
  const form = mount(schedule({}));
  fireEvent.click(await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'scheduler.editor.webhook.sourceLabel' }));
  fireEvent.click(screen.getByRole('option', { name: 'GitLab' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.gitlabItem' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'scheduler.editor.webhook.gitlabItem.label' }), { target: { value: '12' } });
  expect(await screen.findByText('scheduler.editor.webhook.gitlabItem.errors.ambiguous')).toBeTruthy();
  form.save();
  await waitFor(() => expect(form.onSubmit).not.toHaveBeenCalled());
});

it('offers a single PR as the event source while signed out without event plugins', async () => {
  vi.stubGlobal('electronAPI', { gitContext: { githubAppStatus: async () => ({ available: true, login: null }) },
    maker: { schedule: { webhookReceiver: async () => 'signed-out' } } });
  const form = mount(schedule({}));
  fireEvent.click(await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' }));
  const url = 'https://github.com/example/project/pull/7';
  fireEvent.change(await screen.findByRole('textbox', { name: 'scheduler.editor.webhook.item.label' }), { target: { value: url } });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: true, prTrigger: { url, change: 'any' }, webhookTrigger: null,
  }), true));
});

it('enables periodic checks when reopening a manual GitLab MR prTrigger', async () => {
  const url = 'https://git.example.test/team/repo/-/merge_requests/7';
  const form = mount(schedule({ manual: true, recurring: false, prTrigger: { url, change: 'any' } }));
  await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    manual: false, recurring: true, cronExpr: '*/10 * * * *', prTrigger: { url, change: 'any' },
  }), true));
});

it('enables recurring timed checks for a saved event-only PR automation', async () => {
  const prTrigger = { url: 'https://github.com/example/project/pull/23', change: 'merged' as const };
  const form = mount(schedule({ manual: true, recurring: false, prTrigger }));
  const timedChecks = screen.getByRole('checkbox', { name: 'scheduler.prTrigger.timed' });
  expect((timedChecks as HTMLInputElement).checked).toBe(false);

  fireEvent.click(timedChecks);
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: false, recurring: true, prTrigger,
  }), true));
});

it.each([
  { previous: undefined, input: '0', saved: 0 },
  { previous: 0, input: '', saved: null },
  { previous: 1_234, input: '2,5', saved: 2_500 },
])('loads and saves an ordinary Webhook cooldown ($previous to $saved)', async ({ previous, input, saved }) => {
  const form = mount(schedule({
    webhookTrigger: { endpointId: 'existing', events: ['issues'], source: { preset: 'github' }, cooldownMs: previous },
  }));
  const advanced = await screen.findByRole('button', { name: 'routines.advancedSettings' });
  if (advanced.getAttribute('aria-expanded') !== 'true') fireEvent.click(advanced);
  const field = await screen.findByRole('textbox', { name: 'scheduler.editor.webhook.cooldownLabel' }) as HTMLInputElement;
  expect(field.value).toBe(previous === undefined ? '' : String(previous / 1_000));
  fireEvent.change(field, { target: { value: '-1' } });
  expect(screen.getByText('scheduler.editor.webhook.cooldownInvalid')).toBeTruthy();
  fireEvent.change(field, { target: { value: input } });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    webhookTrigger: { cooldownMs: saved, events: ['issues'], source: { preset: 'github' } },
  }), true));
});

it('preserves both triggers when editing an existing timed Webhook', async () => {
  const form = mount(schedule({ preRunHook: { command: 'node check.mjs https://github.com/example/project/pull/85' },
    webhookTrigger: { endpointId: 'existing', events: ['issues.opened'], source: { preset: 'github' } } }));
  await screen.findByRole('button', { name: 'routines.advancedSettings' });
  expect(screen.getByRole('radio', { name: 'scheduler.editor.trigger.event' }).getAttribute('aria-checked')).toBe('true');
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    manual: false, recurring: true, cronExpr: '0 9 * * *', webhookTrigger: { events: ['issues.opened'], source: { preset: 'github' } },
  }), true));
  expect(form.onSubmit.mock.lastCall?.[0]).not.toHaveProperty('prTrigger');
});

it('selects an event by label while preserving an unlisted saved filter', async () => {
  const picker = 'scheduler.editor.webhook.eventPicker';
  const form = mount(schedule({ manual: true, webhookTrigger: {
    endpointId: 'existing', events: ['issues.opened', 'future_event.changed'], source: { preset: 'github' },
  } }));
  fireEvent.click(await screen.findByRole('button', { name: `${picker}.choose` }));
  fireEvent.change(screen.getByRole('textbox', { name: `${picker}.search` }), { target: { value: 'pull_request.closed' } });
  fireEvent.click(screen.getByRole('checkbox', { name: `${picker}.groups.pullRequests · ${picker}.actions.closed` }));
  fireEvent.click(screen.getByRole('button', { name: `${picker}.apply` }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    webhookTrigger: { events: ['issues.opened', 'future_event.changed', 'pull_request.closed'], source: { preset: 'github' } },
  }), true));
});

it('requires an explicit all-events choice before clearing the last filter', async () => {
  const picker = 'scheduler.editor.webhook.eventPicker';
  const form = mount(schedule({ manual: true, webhookTrigger: {
    endpointId: 'existing', events: ['issues.opened'], source: { preset: 'github' },
  } }));
  fireEvent.click(await screen.findByRole('button', { name: `${picker}.remove` }));
  expect(screen.getByRole('button', { name: `${picker}.apply` }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: `${picker}.cancel` }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    webhookTrigger: { events: ['issues.opened'], source: { preset: 'github' } },
  }), true));
  fireEvent.click(screen.getByRole('button', { name: `${picker}.choose` }));
  fireEvent.click(screen.getByRole('checkbox', { name: `${picker}.all` }));
  fireEvent.click(screen.getByRole('button', { name: `${picker}.apply` }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    webhookTrigger: { events: [], source: { preset: 'github' } },
  }), true));
});

it('saves a selected remote-only model against its own catalog', async () => {
  const form = mount(schedule());
  fireEvent.click(screen.getByText('select remote'));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentDeviceId: 'studio', modelAgentDeviceId: 'studio', model: 'remote-only', providerId: 'source', effort: 'ultra', fastMode: true,
  }), true));
});

it('edits a remote automation using the host share, reopens it and switches back to the host', async () => {
  const host = 'automation-host';
  const onSubmit = vi.fn(async (_input: unknown, _edit: boolean, _device?: string | null) => {});
  const editor = (initial: Schedule) => render(<ScheduleFormDialog open initial={initial}
    targetDeviceId={host} onOpenChange={() => {}} onSubmit={onSubmit} />);
  const selection = () => JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!);
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
  const initial = schedule({ agentDeviceId: 'share:old', modelAgentDeviceId: 'share:old', modelAgentKind: 'codex' });
  const view = editor(initial);
  expect(selection()).toMatchObject({ hostDeviceId: host, agentDeviceId: 'share:old', hostOnly: false });
  fireEvent.click(screen.getByText('select share'));
  save();
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    model: 'remote-only', providerId: 'source', effort: 'ultra', fastMode: true,
    agentDeviceId: 'share:team', modelAgentDeviceId: 'share:team',
  }), true, host));
  view.unmount();
  editor(schedule(JSON.parse(JSON.stringify(onSubmit.mock.calls[0][0]))));
  expect(selection()).toMatchObject({ agentDeviceId: 'share:team', modelValue: 'remote-only', effortValue: 'ultra' });
  fireEvent.click(screen.getByText('select host'));
  save();
  await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    model: 'shared', modelAgentDeviceId: '', agentDeviceId: undefined, fastMode: false,
  }), true, host));
});

it('edits a remote automation with a plugin engine received through the host provider share and switches back to the host engine', async () => {
  const host = 'automation-host';
  const sharedRequest = { op: 'read', agentDeviceId: 'share:lizi', channel: 'maker:list-plugin-engines', args: [] };
  state.catalogHostDeviceId = host;
  state.routeDevices = [
    { deviceId: 'share:lizi', name: 'Lizi AGY', favoriteSource: { providerId: 'acp-plugin:agy:engine' } },
    { deviceId: 'share:builtin', name: 'Builtin Share', favoriteSource: { providerId: 'openai' } },
  ];
  const hostEngine = {
    key: 'host:engine', providerId: 'acp-plugin:host:engine', ghostId: 'host', harnessId: 'engine', name: 'HostEngine',
    availability: { state: 'available' as const }, models: [{ id: 'h1', displayName: 'H1' }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask', remoteUse: { supported: true, enabled: true },
  };
  const sharedEngine = {
    ...hostEngine, key: 'agy:engine', providerId: 'acp-plugin:agy:engine', ghostId: 'agy', name: 'AGY',
    models: [{ id: 'neon', displayName: 'Neon' }],
  };
  const deviceLinkInvoke = vi.fn(async (_deviceId: string, channel: string, _args: unknown[]) => (
    channel === 'maker:list-plugin-engines' ? [hostEngine] : [sharedEngine]
  ));
  Object.assign(window.electronAPI, { deviceLink: { invoke: deviceLinkInvoke } });
  const onSubmit = vi.fn(async (_input: unknown, _edit: boolean, _device?: string | null) => {});
  const editor = (initial: Schedule, open = true) => render(
    <ScheduleFormDialog open={open} initial={initial} targetDeviceId={host} onOpenChange={() => {}} onSubmit={onSubmit} />,
  );
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
  const view = editor(schedule());

  await screen.findByRole('button', { name: 'HostEngine h1' });
  expect(state.modelRouteCalls.at(-1)).toMatchObject({ controlledDeviceId: host });
  expect(deviceLinkInvoke).not.toHaveBeenCalledWith(host, CONTROLLED_MODEL_CATALOG_CHANNEL, expect.anything());

  fireEvent.click(screen.getByRole('button', { name: 'read plugin catalogues' }));
  await waitFor(() => expect(deviceLinkInvoke).toHaveBeenCalledWith(host, CONTROLLED_MODEL_CATALOG_CHANNEL, [sharedRequest]));
  expect(deviceLinkInvoke.mock.calls.filter(([, channel]) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL)).toHaveLength(1);

  fireEvent.click(await screen.findByRole('button', { name: 'AGY neon' }));
  save();
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind: 'acp',
    modelAgentKind: 'acp',
    providerId: 'acp-plugin:agy:engine',
    model: 'neon',
    agentDeviceId: 'share:lizi',
    modelAgentDeviceId: 'share:lizi',
  }), true, host));

  view.unmount();
  const reopened = editor(schedule(JSON.parse(JSON.stringify(onSubmit.mock.calls[0][0]))));
  expect(JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!).pluginEngines.active)
    .toMatchObject({ providerId: 'acp-plugin:agy:engine', modelId: 'neon', deviceId: 'share:lizi' });
  await waitFor(() => expect(deviceLinkInvoke).toHaveBeenCalledWith(host, CONTROLLED_MODEL_CATALOG_CHANNEL, [sharedRequest]));

  fireEvent.click(await screen.findByRole('button', { name: 'HostEngine h1' }));
  save();
  await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    agentKind: 'acp',
    modelAgentKind: 'acp',
    providerId: 'acp-plugin:host:engine',
    model: 'h1',
    agentDeviceId: undefined,
    modelAgentDeviceId: '',
  }), true, host));

  reopened.rerender(
    <ScheduleFormDialog open={false} initial={schedule()} targetDeviceId={host} onOpenChange={() => {}} onSubmit={onSubmit} />,
  );
  expect(state.modelRouteCalls.at(-1)).toMatchObject({ controlledDeviceId: undefined });
});

it('waits for the saved share check and lets a replacement host engine save immediately', async () => {
  const host = 'automation-host';
  state.catalogHostDeviceId = host;
  const onSubmit = vi.fn(async (_input: unknown, _edit: boolean, _device?: string | null) => {});
  let rejectRead!: (error: Error) => void;
  const pending = new Promise((_, reject) => { rejectRead = reject; });
  const invoke = vi.fn(async (_host: string, channel: string) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL ? pending : [{
    key: 'host:engine', providerId: 'acp-plugin:host:engine', ghostId: 'host', harnessId: 'engine', name: 'Host',
    availability: { state: 'available' }, models: [{ id: 'host-model', displayName: 'Host model' }],
    permissionModes: [], defaultPermissionMode: 'default', remoteUse: { supported: true, enabled: true },
  }]);
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  render(<ScheduleFormDialog open initial={schedule({
    agentKind: 'acp', providerId: 'acp-plugin:agy:engine', model: 'neon', modelAgentKind: 'acp',
    agentDeviceId: 'share:team', modelAgentDeviceId: 'share:team',
  })} targetDeviceId={host} onOpenChange={() => {}} onSubmit={onSubmit} />);
  const replacement = await screen.findByRole('button', { name: 'Host host-model' });
  const save = screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' });
  fireEvent.click(save);
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.click(replacement);
  fireEvent.click(save);
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    providerId: 'acp-plugin:host:engine', modelAgentDeviceId: '',
  }), true, host));
  await act(async () => rejectRead(new Error('[REMOTE_AGENT_SHARE_REMOVED] removed')));
  expect(invoke.mock.calls.filter(([, channel]) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL)).toHaveLength(1);
  expect(state.warning).not.toHaveBeenCalled();
  expect(onSubmit).toHaveBeenCalledOnce();
});

it('reads again on save when an earlier successful share response is still in flight', async () => {
  const host = 'automation-host';
  state.catalogHostDeviceId = host;
  const onSubmit = vi.fn();
  const engine = {
    key: 'agy:engine', providerId: 'acp-plugin:agy:engine', name: 'AGY', ghostId: 'agy', harnessId: 'engine',
    availability: { state: 'available' }, models: [{ id: 'neon', displayName: 'Neon' }],
    permissionModes: [], defaultPermissionMode: 'default', remoteUse: { supported: true, enabled: true },
  };
  let finishOpening!: (engines: typeof engine[]) => void;
  const opening = new Promise<typeof engine[]>(resolve => { finishOpening = resolve; });
  const read = vi.fn().mockResolvedValueOnce(opening).mockResolvedValue([]);
  const invoke = vi.fn(async (_host: string, channel: string) => channel === CONTROLLED_MODEL_CATALOG_CHANNEL ? read() : []);
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  render(<ScheduleFormDialog open initial={schedule({
    agentKind: 'acp', providerId: engine.providerId, model: 'neon', modelAgentKind: 'acp',
    agentDeviceId: 'share:team', modelAgentDeviceId: 'share:team',
  })} targetDeviceId={host} onOpenChange={() => {}} onSubmit={onSubmit} />);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  const save = screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' });
  fireEvent.click(save);
  fireEvent.click(save);
  await act(async () => finishOpening([engine]));
  expect(onSubmit).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(2);
  expect(state.warning).toHaveBeenCalledWith('scheduler.editor.validation.pluginEngineUnavailable');
});

it.each([
  { failure: 'empty', warm: false, blocked: true },
  { failure: 'REMOTE_AGENT_SHARE_REMOVED', warm: false, blocked: true },
  { failure: 'REMOTE_AGENT_SHARE_LEGACY_DISABLED', warm: false, blocked: true },
  { failure: 'REMOTE_AGENT_SHARE_PAUSED', warm: true, blocked: true },
  { failure: 'REMOTE_AGENT_SHARE_REMOVED', warm: true, blocked: true },
  { failure: 'REMOTE_AGENT_SHARE_LEGACY_DISABLED', warm: true, blocked: true },
  { failure: 'DEVICE_LINK_TIMEOUT', warm: true, blocked: false },
  { failure: 'MODEL_VISIBILITY_NOT_READY', warm: false, blocked: false },
  { failure: 'PRECONDITION_FAILED', warm: false, blocked: false },
  { failure: 'REMOTE_AGENT_SHARE_UNAVAILABLE', warm: false, blocked: false },
  { failure: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', warm: false, blocked: false },
])('validates a saved host share after $failure (warm=$warm) and accepts recovery', async ({ failure, warm, blocked }) => {
  const host = 'automation-host';
  const share = 'share:team';
  const engine = {
    key: 'agy:engine', providerId: 'acp-plugin:agy:engine', name: 'AGY', ghostId: 'agy', harnessId: 'engine',
    availability: { state: 'available' }, models: [{ id: 'neon', displayName: 'Neon' }],
    permissionModes: [], defaultPermissionMode: 'default', remoteUse: { supported: true, enabled: true },
  };
  let available = warm;
  const invoke = vi.fn(async (_host: string, channel: string, _args: unknown[]) => {
    if (channel === 'maker:list-plugin-engines' || available) return [engine];
    if (failure === 'empty') return [];
    throw new Error(`[${failure}] source read failed`);
  });
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  state.catalogHostDeviceId = host;
  const onSubmit = vi.fn(async (_input: unknown, _edit: boolean, _device?: string | null) => {});
  const onOpenChange = vi.fn();
  const initial = schedule({
    agentKind: 'acp', modelAgentKind: 'acp', providerId: engine.providerId,
    model: 'neon', agentDeviceId: share, modelAgentDeviceId: share,
  });
  const openEditor = async () => {
    const editor = render(<ScheduleFormDialog open initial={initial} targetDeviceId={host}
      onOpenChange={onOpenChange} onSubmit={onSubmit} />);
    await act(async () => {});
    expect(invoke).toHaveBeenCalledWith(host, CONTROLLED_MODEL_CATALOG_CHANNEL, [{
      op: 'read', agentDeviceId: share, channel: 'maker:list-plugin-engines', args: [],
    }]);
    return editor;
  };
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
  if (warm) {
    const first = await openEditor();
    expect(screen.getAllByText('AGY neon')).toHaveLength(2);
    first.unmount();
    available = false;
  }
  await openEditor();
  await act(async () => { save(); });
  if (blocked) {
    expect(state.warning).toHaveBeenCalledWith('scheduler.editor.validation.pluginEngineUnavailable');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getAllByText('AGY neon')).toHaveLength(1);
    available = true;
    await act(async () => { save(); });
    expect(screen.getAllByText('AGY neon')).toHaveLength(2);
  } else {
    expect(state.warning).not.toHaveBeenCalled();
  }
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentDeviceId: share, modelAgentDeviceId: share, providerId: engine.providerId,
  }), true, host));
});

it('validates an override at the bound task location even without a saved device', async () => {
  state.references.set('bound', { id: 'bound', state: 'available', status: 'active', agentKind: 'codex', agentDeviceId: 'studio' });
  const form = mount(schedule({ targetSessionId: 'bound', model: 'remote-only', modelAgentKind: 'codex' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    targetSessionId: 'bound', model: 'remote-only',
  }), true));
});

it('keeps legacy remote effort and Fast when the local same-ID copy differs', async () => {
  const form = mount(schedule({ agentDeviceId: 'studio', effort: 'ultra', fastMode: true }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    effort: 'ultra', fastMode: true,
  }), true));
});

it('rejects a model missing from the selected remote catalog', () => {
  const form = mount(schedule({ agentDeviceId: 'studio', model: 'removed', modelAgentKind: 'codex' }));
  form.save();
  expect(form.onSubmit).not.toHaveBeenCalled();
  expect(state.warning).toHaveBeenCalledWith('scheduler.editor.validation.modelUnavailable');
});

it.each([
  { modes: ['daily'], saves: true },
  { modes: [], saves: false },
])('lets a schedule following a mode save without its fallback model: modes $modes', async ({ modes, saves }) => {
  state.modelGroupIds = modes;
  const form = mount(schedule({ agentDeviceId: 'studio', model: 'removed', modelAgentKind: 'codex', modelGroup: 'daily' }));
  form.save();
  if (saves) {
    await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ modelGroup: 'daily' }), true));
  } else {
    expect(form.onSubmit).not.toHaveBeenCalled();
    expect(state.warning).toHaveBeenCalledWith('scheduler.editor.validation.modelUnavailable');
  }
});

it.each([
  { status: 'unsupported' as const, model: 'remote-only', saves: true },
  { status: 'unsupported' as const, model: 'removed', saves: false },
  { status: 'error' as const, model: 'remote-only', saves: false },
])('uses capabilities-only validation for legacy peers: $status / $model', async ({ status, model, saves }) => {
  state.remoteCatalogStatus = status;
  const form = mount(schedule({ agentDeviceId: 'studio', model, effort: 'ultra', fastMode: true }));
  fireEvent.change(screen.getByDisplayValue('Test'), { target: { value: 'Renamed automation' } });
  form.save();
  if (saves) {
    await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Renamed automation', agentDeviceId: 'studio', model,
      providerId: 'source', effort: 'ultra', fastMode: true,
    }), true));
    expect(screen.queryByText('scheduler.editor.validation.modelUnavailable')).toBeNull();
  } else {
    expect(form.onSubmit).not.toHaveBeenCalled();
    expect(state.warning).toHaveBeenCalledWith('scheduler.editor.validation.modelUnavailable');
  }
});

it('preserves remote preferences while its catalog refresh is still loading', async () => {
  state.loading = true;
  const form = mount(schedule({ agentDeviceId: 'studio', effort: 'ultra', fastMode: true }));
  state.loading = false;
  form.refresh();
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    effort: 'ultra', fastMode: true,
  }), true));
});

it('keeps edited template fields across catalog refreshes and reapplies on reopening', () => {
  const template: ScheduleTemplate = { id: 'initial', name: 'Template title', prompt: 'Template prompt',
    description: '', category: 'code-quality', source: 'builtin', agentKind: 'codex', model: 'shared', providerId: 'source' };
  const element = (open = true) => <ScheduleFormDialog open={open} initial={null} initialTemplate={template}
    onOpenChange={() => {}} onSubmit={async () => {}} />;
  const view = render(element());
  fireEvent.change(screen.getByDisplayValue('Template title'), { target: { value: 'Edited title' } });
  fireEvent.change(screen.getByDisplayValue('Template prompt'), { target: { value: 'Edited prompt' } });
  view.rerender(element());
  expect(screen.getByDisplayValue('Edited title')).toBeTruthy();
  expect(screen.getByDisplayValue('Edited prompt')).toBeTruthy();
  view.rerender(element(false));
  view.rerender(element());
  expect(screen.getByDisplayValue('Template title')).toBeTruthy();
  expect(screen.getByDisplayValue('Template prompt')).toBeTruthy();
});

it.each([
  { agentKind: 'codex', model: 'removed', providerId: 'source' },
  { agentKind: 'codex', model: 'shared', providerId: 'removed-source' },
  { agentKind: 'pi', model: 'shared', providerId: 'source' },
])('calibrates stale new defaults after catalog loading: %j', async (remembered) => {
  state.localLoading = true;
  state.vendors = new Set(['codex']);
  localStorage.setItem('xdt:scheduleFormPrefs:v1', JSON.stringify({
    agentKind: remembered.agentKind,
    lastByAgent: { [remembered.agentKind]: { ...remembered, effort: 'high', fastMode: true } },
  }));
  const onSubmit = vi.fn(async (_input: unknown, _edit: boolean) => {});
  const initialValues = { name: 'New automation', prompt: 'Check work' };
  const element = () => <ScheduleFormDialog open initial={null} initialValues={initialValues}
    onOpenChange={() => {}} onSubmit={onSubmit} />;
  const view = render(element());
  expect(screen.getByTestId('model-selection').getAttribute('data-selection')).toContain(remembered.model);
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  expect(onSubmit).not.toHaveBeenCalled();
  state.localLoading = false;
  view.rerender(element());
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind: 'codex', model: 'shared', providerId: 'source',
  }), false));
  expect(onSubmit.mock.calls[0][0]).toMatchObject({ effort: 'low' });
});

it('preserves a saved invalid source and effort while showing the failure before save', () => {
  mount(schedule({ providerId: 'removed-source', effort: 'high', fastMode: true }));
  expect(screen.getByText('scheduler.editor.validation.modelUnavailable')).toBeTruthy();
  const selection = JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!);
  expect(selection).toMatchObject({ providerId: 'removed-source', modelValue: 'shared', effortValue: 'high' });
});

it.each([true, false])('filters stale catalog defaults through capabilities (remembered=%s)', async (remembered) => {
  state.localModels.push({ id: 'supported', efforts: ['low'], defaultEffort: 'low', supportsFastMode: false });
  state.localCapabilities.codex = [{ id: 'shared', efforts: ['high'] }];
  state.pendingCapabilities.add('codex');
  localStorage.setItem('xdt:scheduleFormPrefs:v1', JSON.stringify({ agentKind: 'codex',
    lastByAgent: { codex: { model: remembered ? 'shared' : '', providerId: 'source', effort: 'high' } },
  }));
  const onSubmit = vi.fn(async () => {});
  const initialValues = { name: 'New', prompt: 'Check' };
  const element = () => <ScheduleFormDialog open initial={null} initialValues={initialValues}
    onOpenChange={() => {}} onSubmit={onSubmit} />;
  const view = render(element());
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  expect(onSubmit).not.toHaveBeenCalled();
  state.localCapabilities.codex = [{ id: 'supported', efforts: ['low'], defaultEffort: 'low' }];
  state.pendingCapabilities.clear();
  view.rerender(element());
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind: 'codex', model: 'supported', providerId: 'source', effort: 'low',
  }), false));
});

it.each([true, false])('tries another Agent when all preferred models lack capabilities (alternative=%s)', async (alternative) => {
  state.localCapabilities.codex = [];
  state.localCapabilities['claude-code'] = [{ id: 'claude-supported', efforts: ['low'] }];
  if (alternative) state.claudeModels = [{ id: 'claude-supported', defaultEnabled: true, efforts: ['low'] }];
  localStorage.setItem('xdt:scheduleFormPrefs:v1', JSON.stringify({ agentKind: 'codex',
    lastByAgent: { codex: { model: 'shared', providerId: 'source' } },
  }));
  const onSubmit = vi.fn(async () => {});
  render(<ScheduleFormDialog open initial={null} initialValues={{ name: 'New', prompt: 'Check' }}
    onOpenChange={() => {}} onSubmit={onSubmit} />);
  const selection = JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!);
  expect(selection).toMatchObject(alternative
    ? { agentKind: 'claude-code', modelValue: 'claude-supported' }
    : { modelValue: '' });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  if (alternative) await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind: 'claude-code', model: 'claude-supported', providerId: 'source',
  }), false));
  else expect(onSubmit).not.toHaveBeenCalled();
});

it('clears an implicit default when no runtime is available, but preserves an explicit remote choice', () => {
  state.vendors = new Set();
  const onSubmit = vi.fn(async () => {});
  render(<ScheduleFormDialog open initial={null} initialValues={{ name: 'New', prompt: 'Check' }}
    onOpenChange={() => {}} onSubmit={onSubmit} />);
  expect(JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!)).toMatchObject({ modelValue: '' });
  expect(screen.getByText('scheduler.editor.validation.modelUnavailable')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('select remote'));
  expect(JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!)).toMatchObject({
    modelValue: 'remote-only', effortValue: 'ultra', agentDeviceId: 'studio',
  });
});

it.each([false, true])('uses a visible route for a model-less template (user hidden=%s)', async (userHidden) => {
  state.claudeModels = [{ id: 'chatgpt/shared', defaultEnabled: userHidden, efforts: ['low'] }];
  if (userHidden) state.hiddenModels.add('chatgpt/shared');
  localStorage.setItem('xdt:scheduleFormPrefs:v1', JSON.stringify({agentKind:'claude-code',
    lastByAgent:{'claude-code':{model:'chatgpt/shared',providerId:'source',effort:'high'}}}));
  const onSubmit = vi.fn(async () => {});
  const initialTemplate: ScheduleTemplate = {id:'weekly',name:'Weekly',prompt:'Summarize work',
    description:'',category:'office-docs',source:'builtin',agentKind:'claude-code'};
  render(<ScheduleFormDialog open initial={null} initialTemplate={initialTemplate}
    onOpenChange={() => {}} onSubmit={onSubmit} />);
  expect(JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!)).toMatchObject({
    agentKind:'codex', modelValue:'shared', providerId:'source', effortValue:'low',
  });
  fireEvent.click(screen.getByRole('button', {name:'scheduler.editor.promptDialog.createAria'}));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind:'codex',model:'shared',providerId:'source',effort:'low',
  }),false));
});

it.each(['schedule', 'chat'])('pins the visible source for source-less %s history', async (history) => {
  state.localModels = [{ id: 'shared', defaultEnabled: false, efforts: ['high'], defaultEffort: 'high', supportsFastMode: false }];
  state.alternativeProviders = [{
    id: 'visible-source', name: 'Visible source', source: 'user', connected: true, agents: ['codex'],
    auth: { method: 'apiKey' }, routing: { codex: { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
    models: { codex: [{ id: 'shared', name: 'Shared', contextWindow: 100000, defaultEnabled: true,
      efforts: ['low'], defaultEffort: 'low' }] },
  }];
  localStorage.setItem('xdt:scheduleFormPrefs:v1', JSON.stringify({ agentKind: 'codex',
    lastByAgent: { codex: { model: history === 'schedule' ? 'shared' : '', providerId: '', effort: 'high' } },
  }));
  if (history === 'chat') localStorage.setItem('xdt:newMakerDraft:v1', JSON.stringify({ vendor: 'codex',
    lastByVendor: { codex: { model: 'shared', providerId: '', effort: 'high' } }, modelChosenByVendor: { codex: true },
  }));
  const onSubmit = vi.fn(async () => {});
  render(<ScheduleFormDialog open initial={null} initialValues={{ name: 'New', prompt: 'Check work' }}
    onOpenChange={() => {}} onSubmit={onSubmit} />);
  expect(JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!)).toMatchObject({
    agentKind: 'codex', modelValue: 'shared', providerId: 'visible-source', effortValue: 'low',
  });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    agentKind: 'codex', model: 'shared', providerId: 'visible-source', effort: 'low',
  }), false));
});

it('does not relocate hidden Auto history outside a template source constraint', () => {
  state.localModels = [];
  state.alternativeProviders = ['xd', 'pool'].map((id): ProviderView => ({
    id, name: id, source: id === 'xd' ? 'builtin' : 'organization', connected: true, agents: ['codex'],
    auth: { method: 'managed' }, access: { kind: 'managed' },
    routing: { codex: { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
    models: { codex: [{ id: 'auto/group-1', name: 'Auto', contextWindow: 100000,
      defaultEnabled: id === 'pool', efforts: [], defaultEffort: null }] },
  }));
  localStorage.setItem('xdt:scheduleFormPrefs:v1', JSON.stringify({ agentKind: 'codex',
    lastByAgent: { codex: { model: 'auto/group-1', providerId: 'xd' } },
  }));
  const initialTemplate: ScheduleTemplate = { id: 'pinned-source', name: 'Pinned', prompt: 'Check work',
    description: '', category: 'office-docs', source: 'builtin', agentKind: 'codex', providerId: 'xd' };
  const onSubmit = vi.fn(async () => {});
  render(<ScheduleFormDialog open initial={null} initialTemplate={initialTemplate}
    onOpenChange={() => {}} onSubmit={onSubmit} />);
  expect(JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!)).toMatchObject({
    modelValue: '', providerId: 'xd',
  });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  expect(onSubmit).not.toHaveBeenCalled();
});

it('defaults new Webhooks to Cindy and saves the selected connection method', async () => {
  const onSubmit = vi.fn(async () => {});
  render(<ScheduleFormDialog open initial={null} initialValues={{ name: 'Events', prompt: 'Check events',
    agentKind: 'codex', model: 'shared', providerId: 'source', webhookEnabled: true }}
    onOpenChange={() => {}} onSubmit={onSubmit} />);
  const key = 'scheduler.editor.webhook.';
  const app = await screen.findByRole('radio', { name: key + 'cindyConnection' });
  expect((app as HTMLInputElement).checked).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: key + 'repositoriesLabel' }), { target: { value: 'example/project' } });
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  save();
  await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    webhookTrigger: { events: [], source: { preset: 'github-app', repositories: ['example/project'] } },
  }), false));
  fireEvent.click(screen.getByRole('radio', { name: key + 'manualConnection' }));
  save();
  await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    webhookTrigger: { events: [], source: { preset: 'github' } },
  }), false));
  fireEvent.click(app);
  expect((screen.getByRole('textbox', { name: key + 'repositoriesLabel' }) as HTMLTextAreaElement).value).toBe('example/project');
});

it('edits a long prompt in the expanded editor and returns focus on collapse', async () => {
  const h = mount(schedule({ prompt: 'first\nsecond\nthird\nfourth' }));
  const expand = screen.getByRole('button', { name: 'scheduler.editor.promptDialog.expandPrompt' });
  fireEvent.click(expand);
  const panel = screen.getByRole('group', { name: 'scheduler.editor.fields.prompt' });
  const editor = within(panel).getByRole('textbox') as HTMLTextAreaElement;
  expect(editor.value).toBe('first\nsecond\nthird\nfourth');
  expect(document.querySelectorAll('textarea')).toHaveLength(1);
  fireEvent.change(editor, { target: { value: 'rewritten in the expanded editor' } });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.collapsePrompt' }));
  expect(screen.queryByRole('group', { name: 'scheduler.editor.fields.prompt' })).toBeNull();
  const compact = document.querySelector('textarea') as HTMLTextAreaElement;
  expect(compact.value).toBe('rewritten in the expanded editor');
  expect(document.activeElement).toBe(expand);
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenCalledWith(
    expect.objectContaining({ prompt: 'rewritten in the expanded editor' }), true,
  ));
});

it.each([false, true])('keeps an old default route unless the owner selects buddy inheritance (%s)', async (chooseFollow) => {
  const upsertSchedule = vi.fn(async (_input: { config: Record<string, unknown> }) => ({}));
  Object.assign(window.electronAPI.maker, { projectAutomation: { upsertSchedule } });
  const initial = schedule({ source: 'project', projectConfigId: 'future-default-task',
    workingDir: '/data/owners/owner/bots/mia/workspace', workspaceKind: 'project',
    fastMode: 'ultrafast',
    persistentSession: true, preRunHook: { command: 'node custom-check.cjs', timeoutMs: 4000 } });
  Object.assign(window.electronAPI, { fileBrowser: { readFile: vi.fn(async () => ({ ok: true,
    data: { content: JSON.stringify({ version: 1, schedules: [{ id: initial.projectConfigId, model: 'shared' }] }), truncated: false } })) } });
  render(<ScheduleFormDialog open initial={initial} editProjectSchedule onOpenChange={() => {}} onSubmit={vi.fn()} />);
  const save = screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' });
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
  const follow = screen.getByRole('button', { name: 'scheduler.chips.model.followTeammate' });
  expect(follow.dataset.active).toBe('false');
  if (chooseFollow) {
    fireEvent.click(follow);
    expect(follow.dataset.active).toBe('true');
  }
  fireEvent.click(save);
  await waitFor(() => expect(upsertSchedule).toHaveBeenCalledTimes(1));
  const config = upsertSchedule.mock.calls[0]![0].config;
  expect(config).toMatchObject({ cronExpr: initial.cronExpr, prompt: initial.prompt,
    preRunHook: initial.preRunHook, persistentSession: true, followTeammateModel: chooseFollow });
  expect(config.model).toBe(chooseFollow ? undefined : 'shared');
  expect(config.providerId).toBe(chooseFollow ? undefined : 'source');
  expect(config.fastMode).toBe(chooseFollow ? undefined : 'ultrafast');
});

it('reads a saved buddy-follow marker without inferring it from an empty model', async () => {
  const initial = schedule({ source: 'project', projectConfigId: 'teammate-memory-review',
    model: undefined, providerId: undefined, workingDir: '/data/owners/owner/bots/mia/workspace' });
  Object.assign(window.electronAPI, { fileBrowser: { readFile: vi.fn(async () => ({ ok: true,
    data: { content: JSON.stringify({ version: 1, schedules: [{ id: initial.projectConfigId, followTeammateModel: true }] }), truncated: false } })) } });
  render(<ScheduleFormDialog open initial={initial} editProjectSchedule onOpenChange={() => {}} onSubmit={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'scheduler.chips.model.followTeammate' }).dataset.active).toBe('true'));
  fireEvent.click(screen.getByTestId('model-selection'));
  expect(screen.getByRole('button', { name: 'scheduler.chips.model.followTeammate' }).dataset.active).toBe('false');
});

it.each(['ownership', 'config'])('keeps saving disabled when review %s cannot be read completely', async (failure) => {
  if (failure === 'ownership') {
    Object.assign(window.electronAPI.localDb.bots, { ownsProject: async () => { throw new Error('query failed'); } });
  }
  Object.assign(window.electronAPI, { fileBrowser: { readFile: vi.fn(async () => ({ ok: true,
    data: { content: '{', truncated: true } })) } });
  const initial = schedule({ source: 'project', projectConfigId: 'teammate-memory-review',
    workingDir: '/data/owners/owner/bots/mia/workspace' });
  render(<ScheduleFormDialog open initial={initial} editProjectSchedule onOpenChange={() => {}} onSubmit={vi.fn()} />);
  await screen.findByText('scheduler.editor.reviewModelReadFailed');
  expect((screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }) as HTMLButtonElement).disabled).toBe(true);
});

it('does not offer buddy inheritance for a lookalike project outside the active account roster', async () => {
  Object.assign(window.electronAPI.localDb.bots, { ownsProject: async () => false });
  const readFile = vi.fn();
  Object.assign(window.electronAPI, { fileBrowser: { readFile } });
  const initial = schedule({ source: 'project', projectConfigId: 'teammate-memory-review',
    workingDir: '/data/owners/other/bots/mia/workspace' });
  render(<ScheduleFormDialog open initial={initial} editProjectSchedule onOpenChange={() => {}} onSubmit={vi.fn()} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('button', { name: 'scheduler.chips.model.followTeammate' })).toBeNull();
  expect(readFile).not.toHaveBeenCalled();
});

it('loads remote host plugin engine catalogue so remote ACP automations can be saved', async () => {
  const remoteEngine = {
    key: 'ghost:remote-acp',
    providerId: 'acp-plugin:ghost:remote-acp',
    ghostId: 'ghost',
    harnessId: 'remote-acp',
    name: 'Remote ACP',
    availability: { state: 'available' as const },
    models: [{ id: 'acp-pro', displayName: 'ACP Pro' }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
  Object.assign(window.electronAPI, {
    deviceLink: {
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'maker:list-plugin-engines') return [remoteEngine];
        return [];
      }),
    },
  });
  const onSubmit = vi.fn(async () => {});
  const initial = schedule({
    name: 'Remote plugin task',
    agentKind: 'acp',
    providerId: 'acp-plugin:ghost:remote-acp',
    model: 'acp-pro',
    modelAgentKind: 'acp',
    modelAgentDeviceId: '',
  });
  render(
    <ScheduleFormDialog
      open
      initial={initial}
      targetDeviceId="studio"
      targetDeviceName="Studio"
      selectableDevices={[{ deviceId: 'studio', name: 'Studio', platform: 'darwin', online: true }]}
      onOpenChange={() => {}}
      onSubmit={onSubmit}
    />,
  );
  await screen.findByRole('button', { name: 'Remote ACP acp-pro' });
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  expect(state.warning).not.toHaveBeenCalled();
});

it('keeps edit mode and shared plugin engine metadata frozen while closing after save', async () => {
  const sharedDeviceId = 'share:lizi';
  const sharedEngine = {
    key: 'agy:engine',
    providerId: 'acp-plugin:agy:engine',
    ghostId: 'agy',
    harnessId: 'engine',
    name: 'Google Gemini',
    availability: { state: 'available' as const },
    models: [{ id: 'gemini-neon', displayName: 'Gemini Neon' }],
    permissionModes: [],
    defaultPermissionMode: 'default',
    remoteUse: { supported: true, enabled: true },
  };
  state.pluginEngineShares = [{ deviceId: sharedDeviceId, name: 'Lizi' }];
  Object.assign(window.electronAPI, {
    deviceLink: {
      invoke: vi.fn(async (deviceId: string, channel: string) => (
        deviceId === sharedDeviceId && channel === 'maker:list-plugin-engines' ? [sharedEngine] : []
      )),
    },
  });
  const initial = schedule({
    agentKind: 'acp',
    providerId: sharedEngine.providerId,
    model: 'gemini-neon',
    modelAgentKind: 'acp',
    agentDeviceId: sharedDeviceId,
    modelAgentDeviceId: sharedDeviceId,
  });
  const onSubmit = vi.fn(async () => {});
  const onOpenChange = vi.fn();
  const view = render(
    <ScheduleFormDialog
      open
      initial={initial}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
    />,
  );

  await screen.findByRole('button', { name: 'Google Gemini gemini-neon' });
  expect(screen.getByText('scheduler.editor.promptDialog.titleEdit')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

  view.rerender(
    <ScheduleFormDialog
      open={false}
      initial={null}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
    />,
  );

  expect(screen.getByText('scheduler.editor.promptDialog.titleEdit')).toBeTruthy();
  expect(screen.queryByText('scheduler.editor.promptDialog.titleCreate')).toBeNull();
  expect(screen.queryByText('scheduler.template.blank')).toBeNull();
  expect(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.saveAria' }).textContent)
    .toContain('scheduler.editor.promptDialog.save');
  const closingSelection = JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!);
  expect(closingSelection.pluginEngines.active).toMatchObject({
    providerId: sharedEngine.providerId,
    modelId: 'gemini-neon',
    deviceId: sharedDeviceId,
  });
  expect(closingSelection.pluginEngines.engines).toEqual(expect.arrayContaining([
    expect.objectContaining({
      providerId: sharedEngine.providerId,
      deviceId: sharedDeviceId,
      name: 'Google Gemini',
    }),
  ]));
  expect(state.modelRouteCalls.at(-1)).toMatchObject({
    controlledDeviceId: undefined,
    leadAgentDeviceId: null,
  });

  view.rerender(
    <ScheduleFormDialog
      open
      initial={null}
      onOpenChange={onOpenChange}
      onSubmit={onSubmit}
    />,
  );
  expect(screen.getByText('scheduler.editor.promptDialog.titleCreate')).toBeTruthy();
});

describe('saving an automation while its local plugin engine list is unconfirmed', () => {
  const engine = {
    key: 'ghost:engine', providerId: 'acp-plugin:ghost:engine', ghostId: 'ghost', harnessId: 'engine', name: 'Engine',
    availability: { state: 'available' as 'available' | 'unavailable' }, models: [] as { id: string; displayName: string }[],
    permissionModes: [], defaultPermissionMode: 'default', defaultModelAllowed: false as boolean | undefined,
  };
  const listed = [{ id: 'm1', displayName: 'M1' }];
  const others = [{ id: 'other', displayName: 'Other' }];
  const saved = (patch: Partial<Schedule> = {}) => schedule({
    agentKind: 'acp', modelAgentKind: 'acp', providerId: engine.providerId, model: 'm1', ...patch,
  });
  const provide = (view: object) => {
    let push: (list: unknown[]) => void = () => {};
    Object.assign(window.electronAPI.maker, {
      listPluginEngines: async () => [view],
      onPluginEnginesChanged: (listener: typeof push) => { push = listener; return () => {}; },
    });
    return (next: object) => act(() => push([next]));
  };
  const enginesShown = () => JSON.parse(screen.getByTestId('model-selection').getAttribute('data-selection')!).pluginEngines.engines as unknown[];
  const rename = () => fireEvent.change(screen.getByPlaceholderText('scheduler.editor.promptDialog.namePlaceholder'), { target: { value: 'Renamed' } });
  const refused = async (h: ReturnType<typeof mount>) => {
    h.save();
    await waitFor(() => expect(state.warning).toHaveBeenCalledWith('scheduler.editor.validation.pluginEngineUnavailable'));
    expect(h.onSubmit).not.toHaveBeenCalled();
  };

  it.each([
    { kind: 'an unbound automation', patch: {} },
    { kind: 'an automation bound to a task', patch: { targetSessionId: 'task-a' } },
    { kind: 'an automation with a reasoning level', patch: { effort: 'high' as const } },
  ])('keeps the saved model of $kind and submits what a confirmed list would submit', async ({ patch }) => {
    if (patch.targetSessionId) state.references.set('task-a', { sessionId: 'task-a', state: 'available', status: 'active', agentKind: 'codex' });
    const groupDelivery = { groupId: '6883471d-130a-4908-a3de-c94466fc51a1', groupName: 'Group', sender: 'assistant' as const };
    const push = provide(engine);
    const h = mount(saved({ ...patch, groupDelivery }));
    await waitFor(() => expect(enginesShown()).toHaveLength(1));
    rename();
    h.save();
    await waitFor(() => expect(h.onSubmit).toHaveBeenCalledTimes(1));
    expect(state.warning).not.toHaveBeenCalled();
    push({ ...engine, models: listed });
    await waitFor(() => expect(enginesShown()).toEqual([expect.objectContaining({ models: listed })]));
    h.save();
    await waitFor(() => expect(h.onSubmit).toHaveBeenCalledTimes(2));
    const [unconfirmed, confirmed] = h.onSubmit.mock.calls.map(([input]) => input);
    expect(unconfirmed).toEqual(confirmed);
    expect(unconfirmed).toMatchObject({ name: 'Renamed', agentKind: 'acp', providerId: engine.providerId, model: 'm1', ...patch });
    expect(unconfirmed).not.toHaveProperty('groupDelivery');
  });

  it.each([
    { reason: 'the list arrived without the model', view: { models: others }, patch: {} },
    { reason: 'every known model is turned off', view: { disabledModels: listed }, patch: {} },
    { reason: 'the engine default is restricted', view: {}, patch: { model: 'default' } },
    { reason: 'the engine is unavailable', view: { availability: { state: 'unavailable' } }, patch: {} },
    { reason: 'the engine is suspended', view: { suspended: true }, patch: {} },
    { reason: 'the engine is not installed', view: { providerId: 'acp-plugin:ghost:another', key: 'ghost:another' }, patch: {} },
  ])('still refuses to save when $reason', async ({ view, patch }) => {
    provide({ ...engine, ...view });
    const h = mount(saved(patch));
    await waitFor(() => expect(enginesShown()).toHaveLength(1));
    rename();
    await refused(h);
  });

  it('refuses again once the list arrives without the saved model', async () => {
    const push = provide(engine);
    const h = mount(saved());
    await waitFor(() => expect(enginesShown()).toHaveLength(1));
    push({ ...engine, models: others });
    await waitFor(() => expect(enginesShown()).toEqual([expect.objectContaining({ models: others })]));
    await refused(h);
  });

  it('refuses before the engine list has loaded', async () => {
    Object.assign(window.electronAPI.maker, { listPluginEngines: () => new Promise(() => {}), onPluginEnginesChanged: () => () => {} });
    await refused(mount(saved()));
  });

  it('does not extend to a new automation prefilled with the model', async () => {
    provide(engine);
    const onSubmit = vi.fn(async () => {});
    render(<ScheduleFormDialog open initial={null} onOpenChange={() => {}} onSubmit={onSubmit} initialValues={{
      name: 'New', prompt: 'Check', pluginEngine: { providerId: engine.providerId, modelId: 'm1' },
    }} />);
    await waitFor(() => expect(enginesShown()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
    await waitFor(() => expect(state.warning).toHaveBeenCalledWith('scheduler.editor.validation.pluginEngineUnavailable'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not extend to a different model picked before the list became empty', async () => {
    const push = provide({ ...engine, models: [...listed, ...others] });
    const h = mount(saved());
    fireEvent.click(await screen.findByRole('button', { name: 'Engine other' }));
    push(engine);
    await waitFor(() => expect(enginesShown()).toEqual([expect.objectContaining({ models: [] })]));
    await refused(h);
  });

  it('saves a manual change away from the unconfirmed engine', async () => {
    provide(engine);
    const h = mount(saved());
    await waitFor(() => expect(enginesShown()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'select host' }));
    h.save();
    await waitFor(() => expect(h.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'codex', providerId: 'source', model: 'shared',
    }), true));
  });
});

it.each(['idle', 'result', 'error', 'reopen'])('ignores a late pre-run hook test after switching dialogs (%s)', async outcome => {
  const passed = { status: 'passed', exitCode: 0, durationMs: 12, stdout: 'from old test', stderr: '' };
  const first = Promise.withResolvers<typeof passed>();
  const second = Promise.withResolvers<typeof passed>();
  const testPreRunHook = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  Object.assign(window.electronAPI.maker.schedule, { testPreRunHook });

  const a = schedule({ id: 'a', preRunHook: { command: 'echo A' } });
  const b = schedule({ id: 'b', preRunHook: { command: 'echo B' } });
  const dialog = (initial: Schedule, open = true) => (
    <ScheduleFormDialog open={open} initial={initial} onOpenChange={() => {}} onSubmit={async () => {}} />
  );
  const testButton = () => screen.getByRole('button', { name: 'scheduler.editor.preRunHook.test' }) as HTMLButtonElement;
  const view = render(dialog(a));
  fireEvent.click(testButton());
  expect(testPreRunHook).toHaveBeenCalledTimes(1);
  if (outcome !== 'error') view.rerender(dialog(a, false));
  view.rerender(dialog(outcome === 'reopen' ? a : b));
  if (outcome === 'idle') {
    await act(async () => { first.resolve(passed); });
    expect(screen.queryByText(/from old test/)).toBeNull();
    expect(testButton().disabled).toBe(false);
    return;
  }
  fireEvent.click(testButton());
  expect(testPreRunHook).toHaveBeenCalledTimes(2);

  await act(async () => {
    if (outcome === 'error') first.reject(new Error('old test failed'));
    else first.resolve(passed);
  });
  expect(screen.queryByText(/from old test/)).toBeNull();
  expect(state.error).not.toHaveBeenCalled();
  expect(testButton().disabled).toBe(true);

  await act(async () => { second.resolve({ ...passed, stdout: 'from current test' }); });
  expect(screen.getByText(/from current test/)).toBeTruthy();
  expect(testButton().disabled).toBe(false);
});

it.each(['success', 'error', 'overlap', 'overlap-error'])('ignores a previous hook after resetting a new task to blank (%s)', async outcome => {
  const passed = { status: 'passed', exitCode: 0, durationMs: 12, stdout: 'previous blank task output', stderr: '' };
  const first = Promise.withResolvers<typeof passed>();
  const second = Promise.withResolvers<typeof passed>();
  const testPreRunHook = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  Object.assign(window.electronAPI.maker.schedule, { testPreRunHook });
  render(<ScheduleFormDialog open initial={null} onOpenChange={() => {}} onSubmit={async () => {}} />);
  const enable = (command: string) => {
    fireEvent.click(screen.getByText('scheduler.editor.preRunHook.enable'));
    fireEvent.change(screen.getByPlaceholderText('scheduler.editor.preRunHook.commandPlaceholder'), {
      target: { value: command },
    });
  };
  const testButton = () => screen.getByRole('button', { name: 'scheduler.editor.preRunHook.test' }) as HTMLButtonElement;
  enable('echo A');
  fireEvent.click(testButton());
  expect(testPreRunHook).toHaveBeenCalledWith(expect.objectContaining({ command: 'echo A' }));

  fireEvent.click(screen.getByText('scheduler.template.useTemplate'));
  fireEvent.click(screen.getByText('scheduler.template.blank'));
  expect(screen.queryByDisplayValue('echo A')).toBeNull();
  enable('echo B');
  expect(testButton().disabled).toBe(false);
  const overlap = outcome.startsWith('overlap');
  if (overlap) {
    fireEvent.click(testButton());
    expect(testPreRunHook).toHaveBeenNthCalledWith(2, expect.objectContaining({ command: 'echo B' }));
  }
  await act(async () => {
    if (outcome.endsWith('error')) first.reject(new Error('previous blank task failed'));
    else first.resolve(passed);
  });
  expect(screen.queryByText(/previous blank task output/)).toBeNull();
  expect(state.error).not.toHaveBeenCalled();
  expect(testButton().disabled).toBe(overlap);

  if (overlap) {
    await act(async () => { second.resolve({ ...passed, stdout: 'current blank task output' }); });
    expect(screen.getByText(/current blank task output/)).toBeTruthy();
    expect(testButton().disabled).toBe(false);
  }
});
