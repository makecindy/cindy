// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import type { PluginEnginesPickerProps } from '@/components/new-chat/PluginEnginesSection';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';
import { __resetForTest as resetDraft } from '@/state/newMakerDraft';

// PR #6832: exercise the real form's save/effect path. Pure form-logic tests cannot
// catch the dialog wiring a remote choice to the local catalog. Minimal inputs:
// a remote-only model, or same-ID models with conflicting effort/Fast capabilities.
// Tier: unit/jsdom; separate from hook-only tests because this renders the dialog.
// Standalone Windows run: 3.14s Vitest / 4.21s process wall time (5 cases).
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
  pluginEngineShares: [] as { deviceId: string; name: string }[],
  pluginEngineCatalogues: new Map<string, unknown[] | null>(),
}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({
    devices: [], pluginEngineDevices: state.pluginEngineShares, loaded: true,
    nameFor: () => null, isKnown: () => true, isReceived: () => true,
  }),
}));
vi.mock('@/hooks/usePluginEngines', async (importOriginal) => ({
  ...await importOriginal<object>(),
  useDevicesPluginEngines: () => ({ catalogues: state.pluginEngineCatalogues, read: () => {} }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }) }));
vi.mock('@/lib/toast', () => ({ toast: { warning: state.warning, success: vi.fn(), error: state.error } }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  getCachedCapabilities: () => null,
  useAgentCapabilities: (agent: string | null, device?: string) => ({
    capabilities: { availableModels: device && !state.loading ? state.remoteModels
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
  useModelRouteDevices: () => ({ leadAgentDeviceId: null, devices: [] }),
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
vi.mock('../ScheduleChips', () => ({
  ProjectChip: () => null, ScheduleChip: () => null, ScheduleSettingsButton: () => null, ThreadPickerInline: () => null,
  ModelEffortChip: ({ onSelect, followModel, ...selection }: { onSelect: (choice: unknown) => void; pluginEngines?: PluginEnginesPickerProps; followModel?: { label: string; active: boolean; onFollow: () => void } }) => (
    <>
    {followModel && <button data-active={String(followModel.active)} onClick={followModel.onFollow}>{followModel.label}</button>}
    {selection.pluginEngines?.engines.flatMap(engine => engine.models.map(model =>
      <button key={JSON.stringify([engine.providerId, engine.deviceId, model.id])}
        onClick={() => selection.pluginEngines?.onSelect({ providerId: engine.providerId, deviceId: engine.deviceId, modelId: model.id })}>
        {engine.name} {model.id}
      </button>))}
    <button data-testid="model-selection" data-selection={JSON.stringify(selection)} onClick={() => onSelect({ engine: 'codex', modelId: 'remote-only', providerId: 'source',
      effort: 'ultra', fast: true, agentDevice: { deviceId: 'studio' } })}>select remote</button>
    </>
  ),
}));

import { ScheduleFormDialog } from '../ScheduleFormDialog';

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

// Saving an SSH override used to expose an English exception in a transient toast.
// Exercise the real submit rejection: curated guidance stays visible, diagnostic
// details are available on demand and the form remains editable. Unit/jsdom tier.
it('keeps localized switch guidance and redacted diagnostics after a rejected save', async () => {
  const h = mount(schedule());
  h.onSubmit.mockRejectedValueOnce(new Error('[SSH_HARNESS_SWITCH_UNSUPPORTED] technical diagnostic api_key=private-value'));
  h.save();
  await waitFor(() => expect(screen.getByText('chat.remoteError.SSH_HARNESS_SWITCH_UNSUPPORTED')).toBeTruthy());
  // The notice can be above the viewport when saving a long form. Keep the
  // shared alert toast, with curated copy rather than the diagnostic/secret.
  expect(state.error).toHaveBeenCalledExactlyOnceWith('chat.remoteError.SSH_HARNESS_SWITCH_UNSUPPORTED');
  expect(screen.queryByText(/technical diagnostic/)).toBeNull();
  fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
  expect(screen.getByText(/technical diagnostic/).textContent).toContain('[REDACTED]');
  expect(screen.queryByText(/private-value/)).toBeNull();
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('chat.remoteError.SSH_HARNESS_SWITCH_UNSUPPORTED')).toBeNull();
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
  state.pluginEngineShares = [];
  state.pluginEngineCatalogues = new Map();
  localStorage.clear();
  vi.stubGlobal('electronAPI', { localDb: { bots: {
    // Opening the editor must work without loading profiles or resuming invitations (PR 10847).
    list: vi.fn(async () => { throw new Error('full roster unavailable'); }),
    ownsProject: async () => true,
  } }, gitContext: { githubAppStatus: async () => ({ available: true, login: null }) }, maker: { schedule: {
    webhookReceiver: async () => 'cloud', scriptCapabilityStatus: async () => ({ statuses: [] }),
  } } });
  resetDraft();
});
afterEach(cleanup);
afterEach(() => vi.unstubAllGlobals());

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

// User-reported: a plugin engine received through a provider share (`share:<id>`) could be used
// for new tasks but never appeared in the automation model picker, because the dialog only read
// sources from useModelRouteDevices (built-in provider shares). Main already admits such routes.
// Entry: the real dialog's picker props. Minimal failing input: one received plugin-engine share
// with a remotely offered engine and no other sources. Tier: unit/jsdom.
it('creates and reopens an automation with a plugin engine received through a provider share', async () => {
  state.pluginEngineShares = [{ deviceId: 'share:s1', name: 'Shared by Magi' }];
  state.pluginEngineCatalogues = new Map([['share:s1', [{
    key: 'ghost:engine', providerId: 'acp-plugin:ghost:engine', ghostId: 'ghost', harnessId: 'engine', name: 'Engine',
    availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'M1' }],
    permissionModes: [], defaultPermissionMode: 'default', remoteUse: { supported: true, enabled: true },
  }]]]);
  const submit = vi.fn<ComponentProps<typeof ScheduleFormDialog>['onSubmit']>(async () => {});
  const view = render(<ScheduleFormDialog open initial={null} initialValues={{ name: 'New', prompt: 'Check' }}
    onOpenChange={() => {}} onSubmit={submit} />);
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

// User-requested form grouping / unit: run options share the form with the content. Existing
// model tests do not protect configured run options when another field is edited and saved.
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

// Unit: the optional deadline popover must update and clear the saved deadline,
// including after the popover has been closed.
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

// An invalid pre-run command must stay editable in place after Save fails.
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

// PR #8950 review: loaded=false also means a failed fail-open lookup. Previous
// fixtures coupled roster readiness to catalog readiness, missing this deadlock.
// Unit/jsdom: pending -> rejected roster, usable catalog, real form submission.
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

// PR #6830, unit/jsdom: a bound remote task must not hide an explicit local
// model-only selection from the real hook-generation IPC request.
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

// PR 15400, unit/jsdom: a missing Node dependency must render the localized
// repair text after Generate rejects with the desktop IPC error.
it('translates the missing Node dependency when generating a hook', async () => {
  const generatePreRunHook = vi.fn().mockRejectedValue(new Error('[INTERNAL] HOOK_NODE_REQUIRED'));
  vi.stubGlobal('electronAPI', { maker: { schedule: { generatePreRunHook, webhookReceiver: async () => 'cloud' } } });
  mount(schedule({ preRunHook: { command: 'node check.mjs' } }));
  fireEvent.click(await screen.findByRole('button', { name: 'scheduler.editor.preRunHook.aiModify' }));
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.preRunHook.aiPlaceholder'), { target: { value: 'check changes' } });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.preRunHook.aiGenerate' }));
  await waitFor(() => expect(state.error).toHaveBeenCalledWith('schedulerNodeMissing.generate'));
});

// A saved Webhook remains selected but its address settings cannot be configured while signed out.
// Saving unrelated fields must preserve it so receiving resumes after signing in.
it('keeps the saved Webhook trigger while signed out', async () => {
  vi.stubGlobal('electronAPI', { maker: { schedule: { webhookReceiver: async () => 'signed-out' } } });
  const form = mount(schedule({ webhookTrigger: { endpointId: 'endpoint', events: ['check_suite'] } }));
  expect(screen.getByRole('radio', { name: 'scheduler.editor.trigger.event' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('combobox', { name: 'scheduler.editor.webhook.sourceLabel' })).toBeNull();
  form.save();
  // 没有保存过发送方的任务按默认的 GitHub 写回，接收行为不变。
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    webhookTrigger: { events: ['check_suite'], source: { preset: 'github' } },
  }), true));
});

// docs/product-rules/plugin-event-triggers.md, unit/jsdom: plugin events need no account. Signed
// out with an event-declaring plugin installed, the event trigger stays available, offers only
// plugin events, and saves the chosen plugin without a stale top-level event filter.
it('offers plugin events while signed out and saves the chosen plugin', async () => {
  const listEventSources = vi.fn(async () => [{ plugin: 'public/chat', name: 'Chat', state: 'listening',
    events: [{ type: 'message.received', name: 'Message', fields: ['chatId'] }, { type: 'mention', name: 'Mention', fields: [] }] }]);
  vi.stubGlobal('electronAPI', {
    maker: { schedule: { webhookReceiver: async () => 'signed-out' } },
    ghosts: { listEventSources, onChanged: () => () => undefined },
  });
  const form = mount(schedule());
  const trigger = await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' });
  // Before the plugin list arrives a single PR is the only usable source; wait for the plugins.
  await waitFor(() => expect(listEventSources).toHaveBeenCalled());
  await act(async () => { await listEventSources.mock.results[0]!.value; });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Mention' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    manual: true, webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'public/chat', events: ['mention'] }] } },
  }), true));
  // Narrow to one chat; an empty condition row is not saved.
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.webhook.plugin.filterAdd' }));
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.webhook.plugin.filterAdd' }));
  fireEvent.change(screen.getAllByRole('textbox', { name: 'scheduler.editor.webhook.plugin.filterValue' })[0]!, { target: { value: 'c1' } });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    webhookTrigger: { events: [], source: { preset: 'plugin', sources: [{ plugin: 'public/chat', events: ['mention'],
      filters: [{ field: 'chatId', operator: 'equals', value: 'c1' }] }] } },
  }), true));
});

// 2026-11-24 product decision (supersedes 2026-11-04), unit/jsdom: every event source may add a
// timed check as a fallback. Exercise the real form in both execution modes, including switching
// back to timed and manual, which must clear the event trigger.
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

// 2026-11-24: a single PR is the narrower scope of the GitHub event source. Choosing it must save
// prTrigger (not a Webhook), round-trip timed checks, and switching away must remove the rule.
it('saves a single PR with optional timed checks and can remove the rule', async () => {
  const form = mount(schedule({}));
  fireEvent.click(await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' }));
  // GitHub is one sender; one PR or Issue is its narrower scope, entered in a single field.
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
  // Back to the repository scope restores the previous repository connection (here the default
  // manual Webhook), not a stale PR rule.
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.webhook.scope.repository' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    prTrigger: null, webhookTrigger: expect.objectContaining({ source: { preset: 'github' } }),
  }), true));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.trigger.timed' }));
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ prTrigger: null, webhookTrigger: null }), true));
});

// 2026-11-24: PR and Issue share numbers, so one field takes a number or link and Cindy asks GitHub
// which it is. An Issue saves the App source narrowed to that number with its condition's events.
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
  // Clicking Save immediately (before the 400ms debounce or network response) must not persist PR #1.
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

// 2026-11-24: GitLab is one sender like GitHub. A specific MR (link) becomes a state-followed prTrigger with
// a timed check switched on (GitLab has no push); a specific issue an address sender narrowed to project + number.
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

// 2026-11-24: with the GitLab plugin installed, GitLab works without a Cindy account or Webhook setup:
// a whole project or a specific issue is saved as the GitLab plugin's event source with conditions.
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

// Without an account or event plugins, the event trigger falls back to the source that needs neither.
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

// PR 12168, unit/jsdom: an MR prTrigger needs a background timed check even if saved with manual=true.
it('enables periodic checks when reopening a manual GitLab MR prTrigger', async () => {
  const url = 'https://git.example.test/team/repo/-/merge_requests/7';
  const form = mount(schedule({ manual: true, recurring: false, prTrigger: { url, change: 'any' } }));
  await screen.findByRole('radio', { name: 'scheduler.editor.trigger.event' });
  form.save();
  await waitFor(() => expect(form.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    manual: false, recurring: true, cronExpr: '*/10 * * * *', prTrigger: { url, change: 'any' },
  }), true));
});

// PR 11309, unit/jsdom: an event-only PR automation created via the API can have recurring=false.
// Saving from the real editor must send a valid recurring schedule when timed checks are enabled.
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

// Event picker, unit/jsdom: real form submission must retain filters outside the
// suggestion catalog and serialize a clicked action. Prior cases only saved
// existing text; a catalog-only picker could silently drop the unknown filter.
// Standalone Windows run including the 14 dialog cases: 4.76s Vitest, 832ms tests.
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

// Removing the last tag must not broaden receiving to all events implicitly.
// The minimal failure is a saved one-event filter; cancel retains it, and only
// the explicit All choice serializes an empty list (the scheduler's all contract).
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
    modelAgentDeviceId: 'studio', model: 'remote-only', providerId: 'source', effort: 'ultra', fastMode: true,
  }), true));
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

// PR #11881 review r4651232118: a schedule following a mode was refused because its saved
// fallback model had become unavailable, though each run picks from the mode. Minimal input:
// the unavailable-model schedule above plus a mode; it saves while the mode exists, not after deletion.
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

// PR #8950 P1: old peers explicitly lacking provider:list still expose model
// capabilities. Prior remote fixtures always returned a provider catalog.
// Unit/jsdom: real edit/save must accept a supported legacy model, while rejecting
// a missing capability or a modern catalog failure; saved routing stays unchanged.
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

// Merge review, unit/jsdom: providers refresh with a new array while a template
// draft is open. The real initialization effect must not replay over user edits.
it('keeps edited template fields across catalog refreshes and reapplies on reopening', () => {
  const template: ScheduleTemplate = { id: 'initial', name: 'Template title', prompt: 'Template prompt',
    description: '', category: 'code-quality', source: 'builtin', agentKind: 'codex', model: 'shared', providerId: 'source' };
  const element = (open = true) => <ScheduleFormDialog open={open} initial={null} initialTemplate={template}
    onOpenChange={() => {}} onSubmit={async () => {}} />;
  const view = render(element());
  fireEvent.change(screen.getByDisplayValue('Template title'), { target: { value: 'Edited title' } });
  fireEvent.change(screen.getByDisplayValue('Template prompt'), { target: { value: 'Edited prompt' } });
  // The useProviders fixture returns a fresh catalog array on each render.
  view.rerender(element());
  expect(screen.getByDisplayValue('Edited title')).toBeTruthy();
  expect(screen.getByDisplayValue('Edited prompt')).toBeTruthy();
  view.rerender(element(false));
  view.rerender(element());
  expect(screen.getByDisplayValue('Template title')).toBeTruthy();
  expect(screen.getByDisplayValue('Template prompt')).toBeTruthy();
});

// Reported stale automation default: real dialog effects must validate remembered
// engine/source/model together after loading. Existing tests only cover explicit
// remote selections. Minimal input: removed model or source, high effort vs low.
// Tier: unit/jsdom; assertions cover displayed selection and submitted values.
// Standalone final run: 4.10s Vitest, 384ms test execution (13 cases).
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

// PR #8950 P1: provider membership alone can pick a model rejected by the settled
// Harness capabilities. Earlier fixtures used identical catalog/capability lists.
// Unit/jsdom: exercise real default calibration and submit after capability loading.
// Standalone run: 26 cases, 5.12s Vitest / 634ms test execution.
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

// Acceptance caught a default-hidden Claude bridge selected outside the picker.
// Unit/jsdom: real create form, unlike prior fixtures where every model was visible.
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

// Review P1: history without a source passed visibility checks via B but was
// later resolved back to hidden source A. Prior fixtures had only one source.
// Unit/jsdom: real form submission must pin B and use B's effort capabilities.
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

// Review P1: filtering a hidden Auto copy can resemble a catalog relocation.
// Unit/jsdom: a template's explicit source must still constrain the saved route.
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

// 2026-11-15 connection-choice UX, unit/jsdom: the existing legacy tests cover
// omitted sources, not a new default or changing modes. Save the real dialog to
// protect the persisted source and repository scope, without contacting GitHub.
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

// issue 10224: the prompt card keeps its original three lines, so a long automation
// prompt is edited in a panel-filling editor opened from it. Unit/jsdom: the toggle,
// live text, a single field and the focus hand-back are the user-visible results a
// second hidden textarea or a dropped focus would break.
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

// User decision 2026-11-16 / unit: use the real editor save path. Old snapshots
// must change only after an explicit buddy-inheritance choice, never on opening.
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
  // Ordinary saves must preserve the saved speed tier; the follow choice clears it.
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

// Partial project metadata must never turn an unreadable saved choice into a default.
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

// 运行方式是「执行方式」之外的第三个独立轴(openspec resident-ui D1)。AI 任务选不了；
// 切成脚本后可选，选中即收起触发配置、换常驻协议摘要，保存时带上生命周期与心跳阈值。
// Tier: unit/jsdom; entry: the real dialog's SegmentedControls and Save.
it('offers resident only for script automations and saves its thresholds', async () => {
  const h = mount(schedule({ workingDir: '/tmp/proj', preRunHook: { command: 'node pre.mjs' } }));
  const resident = () =>
    screen.getByRole('radio', { name: 'scheduler.editor.lifecycle.resident' }) as HTMLButtonElement;
  expect(resident().disabled).toBe(true);
  expect(screen.queryByText('scheduler.editor.script.residentProtocolSummary')).toBeNull();
  expect(screen.getByPlaceholderText('scheduler.editor.preRunHook.commandPlaceholder')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.executionMode.script' }));
  expect(resident().disabled).toBe(false);
  fireEvent.click(resident());
  // 触发区收起：常驻脚本只把触发当作叫醒来源，屏幕上换成一句说明。
  expect(screen.queryByRole('radiogroup', { name: 'scheduler.editor.trigger.label' })).toBeNull();
  expect(screen.getByText('scheduler.editor.lifecycle.triggerCollapsed')).toBeTruthy();
  // 协议摘要与示例一起换成常驻样板，用户照抄的就不是一次性 run 结尾的写法。
  expect(screen.getByText('scheduler.editor.script.residentProtocolSummary')).toBeTruthy();
  expect(screen.getByText(/event_result/)).toBeTruthy();
  // 示例必须演示定时心跳：默认 60s 无响应就会被重启/熔断，照抄无心跳的样板跑不出
  // 稳定执行体。只断言帧字面量不够——要确认那段发送循环真的被启动了。
  expect(screen.getByText(/type": "heartbeat"/)).toBeTruthy();
  expect(screen.getByText(/threading.Thread\(target=heartbeat/)).toBeTruthy();
  // 前置检查只属于一次性运行：切过来后连输入框都不出现。
  expect(screen.queryByPlaceholderText('scheduler.editor.preRunHook.commandPlaceholder')).toBeNull();
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.script.commandPlaceholder'), {
    target: { value: 'node app.mjs' },
  });
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatInterval'), {
    target: { value: '5' },
  });
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatTimeout'), {
    target: { value: '30' },
  });
  h.save();
  await waitFor(() =>
    expect(h.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycle: 'resident',
        residentConfig: { heartbeatIntervalMs: 5000, heartbeatTimeoutMs: 30000 },
        workspaceKind: 'project',
      }),
      true,
    ),
  );
  // 旧的前置检查不能跟着保存进去，否则引擎会对一条没有该区域的常驻脚本先跑检查。
  expect((h.onSubmit.mock.calls[0][0] as { preRunHook?: unknown }).preRunHook).toBeUndefined();
});

// 心跳间隔比无响应超时还长 = 下一拍没到就被判无响应。这里走真实表单提交，
// 确认拦在保存前而不是交给引擎拒收。
it('refuses a heartbeat timeout shorter than its interval', async () => {
  const h = mount(schedule({ workingDir: '/tmp/proj' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.executionMode.script' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.lifecycle.resident' }));
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.script.commandPlaceholder'), {
    target: { value: 'node app.mjs' },
  });
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatInterval'), {
    target: { value: '30' },
  });
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatTimeout'), {
    target: { value: '20' },
  });
  h.save();
  expect(state.warning).toHaveBeenCalledWith('scheduler.editor.lifecycle.heartbeatTimeoutTooSmall');
  expect(h.onSubmit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatTimeout'), {
    target: { value: '45' },
  });
  h.save();
  await waitFor(() =>
    expect(h.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ residentConfig: { heartbeatIntervalMs: 30000, heartbeatTimeoutMs: 45000 } }),
      true,
    ),
  );
});

// 只填了其中一项时，另一项要按引擎默认值参与比较，而不是跳过校验交给宿主拒收。
it('compares a single heartbeat input against the default for the other one', async () => {
  const h = mount(schedule({ workingDir: '/tmp/proj' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.executionMode.script' }));
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.editor.lifecycle.resident' }));
  fireEvent.change(screen.getByPlaceholderText('scheduler.editor.script.commandPlaceholder'), {
    target: { value: 'node app.mjs' },
  });
  // 默认间隔 10s：5s 超时必然在下一拍之前判无响应。
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatTimeout'), {
    target: { value: '5' },
  });
  h.save();
  expect(state.warning).toHaveBeenCalledWith('scheduler.editor.lifecycle.heartbeatTimeoutTooSmall');
  expect(h.onSubmit).not.toHaveBeenCalled();
  // 默认超时 60s：30s 间隔仍然合法。
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatTimeout'), {
    target: { value: '' },
  });
  fireEvent.change(screen.getByLabelText('scheduler.editor.lifecycle.heartbeatInterval'), {
    target: { value: '30' },
  });
  h.save();
  await waitFor(() => expect(h.onSubmit).toHaveBeenCalled());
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
  // Confirm the remote host's plugin engine is loaded into the model picker even when local has none.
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
