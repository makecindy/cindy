// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CindyTestLibrary, CindyTestApi } from '../../../../../shared/cindyTest';
import { encodeCatalogModelPin } from '../../../../../shared/catalogModelPin';
import type { ComponentProps } from 'react';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { SelectProps } from '@/components/ui/select';
import type { ConfirmWithCheckboxesOptions } from '@/components/ui/confirm-dialog-provider';
import CindyTestPane from '../CindyTestPane';
import { cindyTestWindowApi } from '../../../../../preload/cindyTest';
import { CINDY_TEST_LOCAL } from '../../../../../shared/cindyTest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, number>) =>
      key === 'scheduler.cindyTest.terraMetrics'
        ? [key, values?.sent, values?.accepted, values?.confirmed, values?.stale].join(' ')
        : key,
  }),
}));
const confirm = vi.fn(async () => true);
const confirmWithCheckboxes = vi.fn(async (_options: ConfirmWithCheckboxesOptions) => ({
  ok: true, checkedIds: [] as string[],
}));
vi.mock('@/components/ui/confirm-dialog-provider', async importOriginal => {
  const dialogs = await importOriginal<typeof import('@/components/ui/confirm-dialog-provider')>();
  return { ...dialogs, useConfirmDialog: () => dialogs.useOptionalConfirmDialog() ?? { confirm, confirmWithCheckboxes } };
});
vi.mock('@/components/ui/select', () => ({
  Select: ({ label, value, onValueChange, options }: SelectProps) => (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {options?.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@/components/new-chat/ModelRouteSelector', () => ({
  ModelRouteSelector: ({
    ariaContext,
    modelId,
    disabled,
    providersOverride,
    onUnifiedSelect,
    hostOnly,
    agentDeviceId,
    agentDevice,
    configurationEnabled,
    preferenceStore,
    purpose,
    resolvedTriggerSource,
  }: ComponentProps<
    typeof import('@/components/new-chat/ModelRouteSelector').ModelRouteSelector
  >) => (
    <select
      aria-label={ariaContext}
      value={modelId}
      disabled={disabled}
      data-chat={
        purpose === 'chat' &&
        !hostOnly &&
        !providersOverride &&
        !preferenceStore &&
        configurationEnabled !== false
      }
      data-device={agentDeviceId}
      data-name={agentDevice?.name}
      data-selected-name={resolvedTriggerSource?.modelName}
      onChange={(event) => {
        const shared = event.target.value === 'gpt';
        void onUnifiedSelect?.({
          engine: 'codex',
          modelId: event.target.value,
          providerId: shared ? 'openai' : 'test',
          effort: '',
          fast: false,
          favoriteUid: null,
          ...(shared ? { agentDevice: share } : {}),
        });
      }}
    >
      <option value="">-</option>
      <option value="vision">Vision</option>
      <option value="gpt">Shared</option>
    </select>
  ),
}));
const share = { deviceId: 'share:provider', name: 'QA' };
const refetch = vi.fn(async () => true);
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ refetch }) }));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ devices: [share] }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['codex'] }));
const select = (role: string, value: string) =>
  fireEvent.change(screen.getByLabelText(key(role)), { target: { value } });
const result = {
  ok: true,
  reason: 'done',
  steps: [{ x: 4, y: 5, ms: 33 }],
  report: 'report-id',
  durationMs: 40,
  p95Ms: 33,
};
const decision = {
  agentKind: 'codex',
  providerId: 'test',
  model: 'planner',
  agentDeviceId: 'desktop',
} as const;
const execution = { agentKind: 'codex', providerId: 'test', model: 'vision' } as const;
const live = { agentKind: 'codex', providerId: 'live', model: 'cindy-live:vision' } as const;
const entry = {
  id: 'entry',
  name: 'Check navigation',
  folder: 'Platform / Browser',
  input: { target: 'site', url: 'https://example.org', count: 5, goal: 'Open' },
} as const;
let library: CindyTestLibrary;
const api = {
  liveChoices: vi.fn<NonNullable<CindyTestApi['liveChoices']>>(async () => []),
  decisionChoices: vi.fn(async () => []),
  status: vi.fn<CindyTestApi['status']>(async () => ({ running: false })),
  list: vi.fn(async () => [{ id: 'machine', title: 'VM' }]),
  runCase: vi.fn(async () => result),
  runWindowCase: vi.fn<NonNullable<CindyTestApi['runWindowCase']>>(async () => result),
  openReport: vi.fn(async () => undefined),
  stop: vi.fn(async () => undefined),
  library: vi.fn(async () => library),
  defaults: vi.fn(
    async (defaults: CindyTestLibrary['defaults']) => (library = { ...library, defaults }),
  ),
  save: vi.fn(
    async (value: Parameters<CindyTestApi['save']>[0]) =>
      (library = { ...library, cases: [{ ...value, id: value.id ?? 'created' }] }),
  ),
  delete: vi.fn(
    async (id: string) =>
      (library = { ...library, cases: library.cases.filter((item) => item.id !== id) }),
  ),
};
const key = (name: string) => 'scheduler.cindyTest.' + name;
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(key(name)), { target: { value } });
const click = (key: string) => fireEvent.click(screen.getByText(key));
const ready = async () => {
  render(<CindyTestPane />);
  await waitFor(() =>
    expect((screen.getByLabelText(key('execution')) as HTMLSelectElement).disabled).toBe(false),
  );
  await screen.findByText(entry.name);
};
describe('CindyTest', () => {
  beforeEach(() => {
    setDataOwnerGeneration('first');
    vi.stubGlobal('electronAPI', { cindyTest: api });
    library = { defaults: { decision, execution }, cases: [entry] };
  });
  afterEach(() => {
    cleanup();
    setDataOwnerGeneration(null);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  it('runs once with Terra from the same share through the real confirmation dialog and preload', async () => {
    const { ConfirmDialogProvider } = await import('@/components/ui/confirm-dialog-provider');
    const source = { ...execution, model: 'gpt-6.3-astra', agentDeviceId: share.deviceId };
    library.defaults.execution = source;
    library.cases = [{ ...entry, input: { target: 'window', windowTitle: 'Game', count: 3, goal: 'Click' } }];
    const terraFor = encodeCatalogModelPin(source);
    const invoke = vi.fn(async (_channel, action, _payload) => action === 'terraChoice' ? terraFor : result);
    const bridge = cindyTestWindowApi({ invoke });
    const status = async () => ({ running: false, windowRunOptions: true, sharedTerraOnce: true });
    vi.stubGlobal('electronAPI', { cindyTest: { ...api, ...bridge, status } });
    render(<ConfirmDialogProvider><CindyTestPane /></ConfirmDialogProvider>);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(CINDY_TEST_LOCAL, 'terraChoice'));
    click(key('start'));
    fireEvent.click(await screen.findByText(key('sharedTerraOnce')));
    click(key('runBackground'));
    await screen.findByText(key('report'));
    expect(invoke).toHaveBeenLastCalledWith(CINDY_TEST_LOCAL, 'runCase', {
      id: entry.id, executionOnly: true, terraFor,
    });
    expect(api.defaults).not.toHaveBeenCalled();
    expect(library.defaults.execution).toEqual(source);
  });
  it.each([false, true])('requires explicit foreground for a gamepad run and preserves control when editing (tracking=%s)', async tracking => {
    const source = { ...execution, model: 'gpt-6.3-astra', agentDeviceId: share.deviceId };
    library.defaults.execution = source;
    const rules = { actWhen: 'clear path', stopWhen: 'obstacle', passWhen: 'inside' };
    const input = {
      target: 'window', control: 'gamepad', windowTitle: 'Game', count: 3, goal: 'Walk', rules,
      ...(tracking ? { tracking: true as const } : {}),
    } as const;
    library.cases = [{ ...entry, input }];
    const terraFor = encodeCatalogModelPin(source);
    const status = async () => ({ running: false, windowRunOptions: true, sharedTerraOnce: true, gamepad: true });
    vi.stubGlobal('electronAPI', { cindyTest: { ...api, status, terraChoice: async () => terraFor } });
    await ready();
    await waitFor(() => expect(screen.getByText(key('start')).closest('button')!.disabled).toBe(false));
    confirm.mockResolvedValueOnce(false);
    click(key('start'));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Game', confirmText: key('runForeground'), description: expect.stringContaining(key('remotePrivacy')),
    })));
    expect(api.runWindowCase).not.toHaveBeenCalled();
    click(key('start'));
    await screen.findByText(key('report'));
    expect(api.runWindowCase).toHaveBeenCalledExactlyOnceWith(entry.id, { foreground: true, executionOnly: true, terraFor });
    expect(api.runCase).not.toHaveBeenCalled();
    expect(confirmWithCheckboxes).not.toHaveBeenCalled();
    expect(api.defaults).not.toHaveBeenCalled();
    click('scheduler.button.edit');
    fill('folder', 'Navigation');
    click('common.save');
    await screen.findByText('Navigation');
    expect(api.save).toHaveBeenCalledWith({ ...entry, folder: 'Navigation', input });
  });
  it.each([false, true])('runs a supported window with execution only (legacy reviewer=%s)', async saved => {
    const status = { running: false, windowRunOptions: true } as const;
    api.status.mockResolvedValueOnce(status).mockResolvedValueOnce(status);
    if (!saved) library.defaults = { execution };
    library.cases = [{ ...entry, input: { target: 'window', windowTitle: 'Game', count: 2, goal: 'Press Tab' } }];
    await ready();
    click(key('start'));
    await screen.findByText(key('report'));
    const dialog = confirmWithCheckboxes.mock.calls[0][0];
    expect(dialog.description).not.toContain(key('skipUnavailableDecision'));
    expect(dialog.checkboxes.map(item => item.id)).toEqual(['foreground']);
    expect(api.decisionChoices).not.toHaveBeenCalled();
    expect(api.runWindowCase).toHaveBeenCalledWith(entry.id, { executionOnly: true });
    expect(api.defaults).not.toHaveBeenCalled();
  });
  it('keeps foreground input explicit and transient without losing the shared privacy prompt', async () => {
    const liveStatus = { running: false, windowRunOptions: true } as const;
    api.status.mockResolvedValueOnce(liveStatus).mockResolvedValueOnce(liveStatus).mockResolvedValueOnce(liveStatus);
    library.cases = [{ ...entry, input: { target: 'window', windowTitle: 'Game', count: 3, goal: 'Open' } }];
    library.defaults.execution = { ...execution, agentDeviceId: share.deviceId };
    confirmWithCheckboxes.mockResolvedValueOnce({ ok: true, checkedIds: ['foreground'] });
    await ready();
    click(key('start'));
    await screen.findByText(key('report'));
    const dialog = confirmWithCheckboxes.mock.calls[0][0];
    expect(dialog.subject).toBe('Game');
    expect(dialog.description).toContain(key('remotePrivacy'));
    expect(dialog.confirmText).toBe(key('runBackground'));
    expect(dialog.checkboxes.map(item => item.id)).toEqual(['foreground']);
    expect(dialog.checkboxes.every(item => !item.defaultChecked)).toBe(true);
    const foreground = dialog.resolveCheckedOverrides!(new Set(['foreground']));
    expect(foreground?.confirmText).toBe(key('runForeground'));
    expect(foreground?.description).toContain(key('remotePrivacy'));
    expect(foreground?.description).toContain(key('foregroundHint'));
    expect(api.runWindowCase).toHaveBeenCalledWith(entry.id, { foreground: true, executionOnly: true });
    click(key('start'));
    await waitFor(() => expect(api.runWindowCase).toHaveBeenLastCalledWith(entry.id, { executionOnly: true }));
    expect(api.defaults).not.toHaveBeenCalled();
    expect(api.runCase).not.toHaveBeenCalled();
  });
  it('rejects a stale foreground selection if the runtime changed during confirmation', async () => {
    library.cases = [{ ...entry, input: { target: 'window', windowTitle: 'Game', count: 3, goal: 'Open' } }];
    api.status.mockResolvedValueOnce({ running: false, windowRunOptions: true });
    confirmWithCheckboxes.mockResolvedValueOnce({ ok: true, checkedIds: ['foreground'] });
    await ready();
    click(key('start'));
    await screen.findByRole('alert');
    expect(api.runWindowCase).not.toHaveBeenCalled();
    expect(api.runCase).not.toHaveBeenCalled();
  });
  it('keeps the background-only button for older hosts and hides unsupported options', async () => {
    library.cases = [{ ...entry, input: { target: 'window', windowTitle: 'Game', count: 3, goal: 'Open' } }];
    await ready();
    click(key('start'));
    await screen.findByText(key('report'));
    expect(confirmWithCheckboxes).not.toHaveBeenCalled();
    expect(api.runCase).toHaveBeenCalledWith(entry.id);
    expect(api.runWindowCase).not.toHaveBeenCalled();
  });
  it('never submits a cancelled window run', async () => {
    library.cases = [{ ...entry, input: { target: 'window', windowTitle: 'Game', count: 3, goal: 'Open' } }];
    api.status.mockResolvedValueOnce({ running: false, windowRunOptions: true });
    confirmWithCheckboxes.mockResolvedValueOnce({ ok: false, checkedIds: ['foreground'] });
    await ready();
    await act(async () => { click(key('start')); });
    expect(api.runWindowCase).not.toHaveBeenCalled();
    expect(api.runCase).not.toHaveBeenCalled();
  });
  it('shows folders and runs the saved ID with the default execution model', async () => {
    await ready();
    expect(screen.getByText(entry.folder)).toBeTruthy();
    expect(screen.queryByLabelText(key('target'))).toBeNull();
    click(key('start'));
    fireEvent.click(await screen.findByText(key('report')));
    expect(api.runCase).toHaveBeenCalledWith(entry.id);
    expect(api.openReport).toHaveBeenCalledWith(result.report);
    click('scheduler.button.delete');
    await waitFor(() => expect(screen.queryByText(entry.name)).toBeNull());
    expect(api.delete).toHaveBeenCalledWith(entry.id);
  });
  it('edits the target in a separate view, binding a stable window title instead of an OS handle', async () => {
    await ready();
    click('scheduler.button.edit');
    expect(screen.queryByText(key('defaults'))).toBeNull();
    select('target', 'window');
    await screen.findByText('VM');
    select('choose', 'machine');
    fill('folder', 'Desktop');
    click('common.save');
    await screen.findByText('Desktop');
    expect(api.save).toHaveBeenCalledWith({
      id: entry.id,
      name: entry.name,
      folder: 'Desktop',
      input: { target: 'window', count: 5, goal: 'Open', windowTitle: 'VM' },
    });
  });
  it('saves complete rules, restores them, and allows clearing the entire set', async () => {
    await ready();
    click('scheduler.button.edit');
    const save = screen.getByText('common.save').closest('button')!;
    expect(save.disabled).toBe(false);
    fill('actWhen', '  Ready  ');
    fill('stopWhen', 'Finished');
    fill('passWhen', ' ');
    expect(save.disabled).toBe(true);
    expect((screen.getByLabelText(key('passWhen')) as HTMLTextAreaElement).maxLength).toBe(800);
    fill('passWhen', 'x'.repeat(801));
    expect(save.disabled).toBe(true);
    fill('passWhen', 'Success');
    click('common.save');
    await screen.findByText(entry.name);
    const rules = { actWhen: 'Ready', stopWhen: 'Finished', passWhen: 'Success' };
    expect(api.save).toHaveBeenCalledWith({ ...entry, input: { ...entry.input, rules } });
    click('scheduler.button.edit');
    for (const [field, value] of Object.entries(rules)) {
      expect((screen.getByLabelText(key(field)) as HTMLTextAreaElement).value).toBe(value);
      fill(field, '');
    }
    click('common.save');
    await screen.findByText(entry.name);
    expect(api.save).toHaveBeenLastCalledWith(entry);
  });
  it('creates a test case without embedding model configuration', async () => {
    await ready();
    click(key('newCase'));
    fill('name', 'Sample');
    fill('folder', 'QA');
    fill('goal', 'Check score');
    click('common.save');
    await screen.findByText('Sample');
    expect(api.save).toHaveBeenCalledWith({
      name: 'Sample',
      folder: 'QA',
      input: { target: 'game', count: 20, goal: 'Check score' },
    });
  });
  it('shows only the chat execution picker and preserves legacy defaults on refresh', async () => {
    await ready();
    const picker = screen.getByLabelText(key('execution')) as HTMLSelectElement;
    expect(picker.dataset.chat).toBe('true');
    expect(picker.value).toBe('vision');
    expect(screen.queryByLabelText(key('decision'))).toBeNull();
    expect(screen.queryByText(key('decision'))).toBeNull();
    expect(screen.queryByText(key('executionOnly'))).toBeNull();
    expect(screen.queryByText(decision.model)).toBeNull();
    click('newChat.modelSelector.retryRemoteModels');
    await waitFor(() => expect(refetch).toHaveBeenCalledOnce());
    expect(api.liveChoices).toHaveBeenCalledTimes(2);
    expect(api.decisionChoices).not.toHaveBeenCalled();
    expect(screen.queryByText(key('decisionUnavailable'))).toBeNull();
    expect(api.defaults).not.toHaveBeenCalled();
    expect(library.defaults).toEqual({ decision, execution });
    expect(screen.getByText(key('start')).closest('button')?.disabled).toBe(false);
    click(key('start'));
    await screen.findByText(key('report'));
    expect(api.runCase).toHaveBeenCalledWith(entry.id);
  });
  it('saves and runs with just the execution model without querying review services', async () => {
    library.defaults = {};
    await ready();
    expect(screen.getByText(key('start')).closest('button')?.disabled).toBe(true);
    expect(screen.getByText(key('pickModels'))).toBeTruthy();
    expect(screen.queryByLabelText(key('decision'))).toBeNull();
    select('execution', 'vision');
    await waitFor(() => expect(screen.queryByText(key('pickModels'))).toBeNull());
    expect(api.defaults).toHaveBeenLastCalledWith({ execution });
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    await ready();
    expect((screen.getByLabelText(key('execution')) as HTMLSelectElement).value).toBe('vision');
    expect(screen.queryByLabelText(key('decision'))).toBeNull();
    click(key('start'));
    await screen.findByText(key('report'));
    expect(api.runCase).toHaveBeenCalledWith(entry.id);
    expect(api.decisionChoices).not.toHaveBeenCalled();
  });
  it('restores a shared execution route, asks before sending screenshots and clears the route when returning to local', async () => {
    await ready();
    select('execution', 'gpt');
    await waitFor(() =>
      expect(api.defaults).toHaveBeenCalledWith({
        decision,
        execution: {
          agentKind: 'codex',
          model: 'gpt',
          providerId: 'openai',
          agentDeviceId: share.deviceId,
        },
      }),
    );
    cleanup();
    await ready();
    const picker = screen.getByLabelText(key('execution')) as HTMLSelectElement;
    expect(picker.value).toBe('gpt');
    expect(picker.dataset.device).toBe(share.deviceId);
    expect(picker.dataset.name).toBe(share.name);
    confirm.mockResolvedValueOnce(false);
    await act(async () => {
      click(key('start'));
    });
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ description: key('remotePrivacy') }),
    );
    expect(api.runCase).not.toHaveBeenCalled();
    click(key('start'));
    await screen.findByText(key('report'));
    expect(api.runCase).toHaveBeenCalledWith(entry.id);
    select('execution', 'vision');
    await waitFor(() => expect(api.defaults).toHaveBeenLastCalledWith({ decision, execution }));
    expect(picker.dataset.device).toBeUndefined();
  });
  it('only switches to live capture on explicit selection and can switch back to a shared model', async () => {
    api.liveChoices.mockResolvedValueOnce([
      { ...live, name: 'Live Vision' },
      { ...execution, name: 'Other' },
    ]);
    await ready();
    expect(api.defaults).not.toHaveBeenCalled();
    expect(screen.getByText(key('privacy'))).toBeTruthy();
    expect(screen.queryByText('Other')).toBeNull();
    select('liveModels', encodeCatalogModelPin(live));
    await screen.findByText(key('livePrivacy'));
    expect(api.defaults).toHaveBeenLastCalledWith({ execution: live, decision });
    expect(screen.getByLabelText(key('execution')).dataset.selectedName).toBe('Live Vision');
    click(key('start'));
    await screen.findByText(key('report'));
    expect(api.runCase).toHaveBeenCalledWith(entry.id);
    select('execution', 'gpt');
    await screen.findByText(key('privacy'));
    expect(library.defaults.execution?.agentDeviceId).toBe(share.deviceId);
  });
  it('preserves a saved live model while offline and resumes only when its exact source is back', async () => {
    library.defaults = { execution: live };
    api.liveChoices.mockResolvedValueOnce([{ ...live, providerId: 'another', name: 'Other' }]);
    await ready();
    await screen.findByText(key('liveUnavailable'));
    expect(api.defaults).not.toHaveBeenCalled();
    expect(screen.getByText(key('start')).closest('button')?.disabled).toBe(true);
    expect(screen.getByLabelText(key('execution')).dataset.selectedName).toBe('vision');
    api.liveChoices.mockResolvedValueOnce([{ ...live, name: 'Live Vision' }]);
    click('newChat.modelSelector.retryRemoteModels');
    await waitFor(() => expect(screen.queryByText(key('liveUnavailable'))).toBeNull());
    await waitFor(() =>
      expect(screen.getByText(key('start')).closest('button')?.disabled).toBe(false),
    );
    expect(library.defaults.execution).toEqual(live);
  });
  it('clears drafts, cases and selections on account change', async () => {
    await ready();
    click('scheduler.button.edit');
    fill('goal', 'private draft');
    library = { defaults: {}, cases: [] };
    act(() => setDataOwnerGeneration('second'));
    await waitFor(() => expect(api.library).toHaveBeenCalledTimes(2));
    expect(screen.queryByDisplayValue('private draft')).toBeNull();
    expect(screen.queryByText(entry.name)).toBeNull();
    expect(screen.queryByLabelText(key('decision'))).toBeNull();
    expect(api.decisionChoices).not.toHaveBeenCalled();
    expect((screen.getByLabelText(key('execution')) as HTMLSelectElement).value).toBe('');
  });
  it('explains supplemental screenshots for shared Terra and displays transport and model counts separately', async () => {
    library.defaults = {
      execution: { ...execution, agentDeviceId: share.deviceId, model: 'gpt-6.1-terra' },
    };
    const completed = {
      ...result,
      realtime: {
        duringInput: 0,
        parallelInferences: 1,
        forwarded: 4,
        overlapMs: 10,
        deliveryOverlapMs: 5,
        confirmMs: 5,
        terra: { sent: 4, accepted: 3, confirmed: 1, stale: 2 },
      },
    };
    api.runCase.mockResolvedValueOnce(completed);
    await ready();
    expect(screen.getByText(key('terraHint'))).toBeTruthy();
    expect(screen.queryByText(key('livePrivacy'))).toBeNull();
    expect(api.defaults).not.toHaveBeenCalled();
    click(key('start'));
    await screen.findByText(key('terraMetrics') + ' 4 3 1 2');
    expect(confirm).toHaveBeenCalledOnce();
  });
  it.each([
    { ...execution, model: 'gpt-6.1-terra' },
    { ...execution, model: 'gpt-6.1-terra', agentDeviceId: 'desktop' },
    {
      ...execution,
      model: 'gpt-6.1-terra',
      agentDeviceId: share.deviceId,
      agentKind: 'pi' as const,
    },
    { ...execution, model: 'gpt-6.3-astra', agentDeviceId: share.deviceId },
  ])('does not advertise supplemental screenshots on an unsupported route %o', async (route) => {
    library.defaults = { execution: route };
    await ready();
    expect(screen.queryByText(key('terraHint'))).toBeNull();
    expect(screen.getByText(key('privacy'))).toBeTruthy();
  });
});
