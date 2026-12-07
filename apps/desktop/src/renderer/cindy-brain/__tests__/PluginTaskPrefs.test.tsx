// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginTaskPrefs } from '../PluginTaskPrefs';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';

const state = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  auxiliaryModelLabel: 'Grok 4.6' as string | null | undefined,
  ready: undefined as boolean | undefined,
  save: vi.fn(),
  listeners: new Set<(payload: { ghostId: string | null }) => void>(),
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values?.model ? `${key}:${values.model}` : key,
  }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => [] }));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  // Like the real hook: a controlled computer that lists its own sources reads them through itself.
  useModelRouteDevices: ({ controlledDeviceId }: { controlledDeviceId: string | null }) => ({
    leadAgentDeviceId: null,
    devices: [{ deviceId: 'share:abc', name: 'Shared' }],
    ...(controlledDeviceId ? { catalogHostDeviceId: controlledDeviceId } : {}),
  }),
}));
vi.mock('@/state/newMakerDraft', () => ({
  getEffortForModel: () => undefined, getFastModeForModel: () => false,
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({ ModelSelector: (props: any) => (
  <>
  <button disabled={props.disabled} data-testid="model" onClick={() => props.onUnifiedSelect({ engine: 'codex', providerId: 'openai', modelId: 'chosen', effort: 'high', fast: false })}>
    {props.fallbackOption?.active ? props.fallbackOption.label : `${props.vendorKey}/${props.currentProviderId}/${props.modelId}`}
  </button>
  <button data-testid="follow" onClick={() => props.fallbackOption?.onSelect()}>follow</button>
  {props.remoteAgent ? <button data-testid="remote-row" onClick={() => props.onUnifiedSelect({ engine: 'codex',
    providerId: 'openai', modelId: 'chosen', effort: 'high', fast: false,
    agentDevice: { deviceId: props.remoteAgent.devices[0].deviceId, name: 'Shared' } })}>remote</button> : null}
  <button data-testid="fast" onClick={() => props.onFastModeChange(true)}>Fast</button>
  {props.pluginEngines ? <button data-testid="acp-engine" onClick={() => props.pluginEngines.onSelect({
    providerId: 'acp-plugin:antigravity:agy', modelId: 'gemini-4-neon', effort: 'high',
  })}>acp</button> : null}
  <span data-testid="trigger-catalog">{props.deviceId ?? 'local'}</span>
  {props.modelGroups?.onPickMerged ? (
    <button
      data-testid="pick-merged"
      onClick={() => {
        void props.modelGroups.onPickMerged(
          { type: 'route', id: 'src:auto:openai:gpt-6.2-sol' },
          { effort: 'xhigh', fastMode: 'ultrafast' },
        );
      }}
    >
      merged
    </button>
  ) : null}
  {props.deviceId ? (
    <button onClick={props.readModelGroupDevices}>
      {props.modelGroups?.config.routes[0]?.name ?? 'Open model picker'}
    </button>
  ) : null}
  </>
) }));
vi.mock('@/components/new-chat/PermissionSelector', () => ({ PermissionSelector: (props: any) => (
  <>
  <button disabled={props.disabled} data-testid="permission" data-legacy-label={props.fallbackModeLabel}
    onClick={() => props.onPermissionModeChange('ask')}>{props.permissionMode}</button>
  {(props.allowedModes ?? ['ask', 'acceptEdits', 'auto', 'bypassPermissions']).map((mode: string) =>
    <button key={mode} data-testid={`permission-mode-${mode}`} disabled={props.disabled || !!props.disabledModes?.[mode]}
      onClick={() => props.onPermissionModeChange(mode)}>{mode}</button>)}
  </>
) }));

beforeEach(() => {
  state.config = {};
  state.auxiliaryModelLabel = 'Grok 4.6';
  state.ready = undefined;
  state.listeners.clear();
  // The real store replaces the whole card; the next synchronous mirror read sees it.
  state.save.mockReset().mockImplementation(async (_id, config) => {
    state.config = (config ?? {}) as Record<string, unknown>;
    return { config: state.config };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { ghosts: {
    errandPrefsSync: () => ({
      config: state.config,
      auxiliaryModelLabel: state.auxiliaryModelLabel,
      ...(state.ready === undefined ? {} : { ready: state.ready }),
    }),
    setErrandConfig: state.save,
    onErrandPrefsChanged: (listener: (payload: { ghostId: string | null }) => void) => {
      state.listeners.add(listener);
      return () => { state.listeners.delete(listener); };
    },
  } };
});
afterEach(cleanup);
// unit: the shared picker must expose and persist the ordinary three modes,
// without silently changing a retained legacy setting just by opening the page.
it('offers full access and saves only after the user changes the legacy choice', async () => {
  state.config = { permissionMode: 'acceptEdits' };
  render(<PluginTaskPrefs ghostId="plugin" />);
  expect(screen.getByTestId('permission').textContent).toBe('acceptEdits');
  expect(screen.getByTestId('permission').getAttribute('data-legacy-label')).toBeTruthy();
  expect(screen.queryByTestId('permission-mode-acceptEdits')).toBeNull();
  expect(state.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('permission-mode-bypassPermissions'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', { permissionMode: 'bypassPermissions' }));
});
// Client mode: the mirror answers an empty card until the Host snapshot lands. Saving then
// would post `{}` as the authoritative whole-card config and erase the saved model.
it('blocks a whole-card save until the client-mode snapshot lands, then re-reads it', async () => {
  state.ready = false;
  render(<PluginTaskPrefs ghostId="plugin" />);
  fireEvent.click(screen.getByTestId('permission-mode-auto'));
  expect(state.save).not.toHaveBeenCalled();

  // Snapshot arrives: the same mounted card re-reads through the same synchronous entry.
  state.ready = true;
  state.config = { agentKind: 'codex', providerId: 'openai', model: 'synth-model' };
  act(() => { for (const listener of state.listeners) listener({ ghostId: 'plugin' }); });

  expect(screen.getByTestId('model').textContent).toBe('codex/openai/synth-model');
  fireEvent.click(screen.getByTestId('permission-mode-auto'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', {
    agentKind: 'codex', providerId: 'openai', model: 'synth-model', permissionMode: 'auto',
  }));
});

it('re-reads once after subscribing so a snapshot that lands in the gap is not missed', async () => {
  let reads = 0;
  (window as unknown as { electronAPI: { ghosts: { errandPrefsSync: () => unknown } } }).electronAPI.ghosts.errandPrefsSync = () => {
    reads += 1;
    return reads === 1
      ? { config: {}, auxiliaryModelLabel: null, ready: false }
      : { config: { agentKind: 'codex', providerId: 'openai', model: 'snap-model' }, auxiliaryModelLabel: null, ready: true };
  };
  render(<PluginTaskPrefs ghostId="plugin" />);
  await waitFor(() => expect(screen.getByTestId('model').textContent).toBe('codex/openai/snap-model'));
  fireEvent.click(screen.getByTestId('permission-mode-auto'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', {
    agentKind: 'codex', providerId: 'openai', model: 'snap-model', permissionMode: 'auto',
  }));
});

// Client mode: a whole-card save receipt describes the request, not the mirror. A Host
// notification that lands mid-save must be merged after the receipt, or the card unlocks on
// a stale value and the next edit posts an empty whole-card config. tier: unit (jsdom).
it('keeps the card locked when a not-ready notification lands during a whole-card save', async () => {
  state.config = { permissionMode: 'ask' };
  let settle!: (value: { config: Record<string, unknown> }) => void;
  state.save.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  render(<PluginTaskPrefs ghostId="plugin" />);

  fireEvent.click(screen.getByTestId('permission-mode-auto'));
  await waitFor(() => expect(state.save).toHaveBeenCalledTimes(1));

  // The Host reports it cannot read a preference source while the save is in flight.
  state.ready = false;
  act(() => { for (const listener of state.listeners) listener({ ghostId: 'plugin' }); });
  // The receipt was computed before that notification and must not unlock the card.
  await act(async () => { settle({ config: { permissionMode: 'auto' } }); });

  await waitFor(() => expect((screen.getByTestId('permission') as HTMLButtonElement).disabled).toBe(true));
  fireEvent.click(screen.getByTestId('permission-mode-bypassPermissions'));
  expect(state.save).toHaveBeenCalledTimes(1);
});

// Client mode: the stale receipt of an earlier save must not overwrite a model the mirror
// restored while it was in flight, or the next permission-only edit erases the saved model.
it('re-reads the mirror after a stale save receipt so the next edit keeps the recovered model', async () => {
  state.config = { permissionMode: 'ask' };
  let settle!: (value: { config: Record<string, unknown> }) => void;
  state.save.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  render(<PluginTaskPrefs ghostId="plugin" />);

  fireEvent.click(screen.getByTestId('permission-mode-auto'));
  await waitFor(() => expect(state.save).toHaveBeenCalledTimes(1));

  // The authoritative mirror recovers the plugin's saved model while the save is in flight.
  state.config = { agentKind: 'codex', providerId: 'openai', model: 'fixture-old-model', permissionMode: 'ask' };
  act(() => { for (const listener of state.listeners) listener({ ghostId: 'plugin' }); });
  // The receipt predates that recovery and arrives without the model.
  await act(async () => { settle({ config: { permissionMode: 'ask' } }); });

  expect(screen.getByTestId('model').textContent).toBe('codex/openai/fixture-old-model');
  state.save.mockImplementationOnce(async (_id, config) => ({ config }));
  fireEvent.click(screen.getByTestId('permission-mode-bypassPermissions'));
  await waitFor(() => expect(state.save).toHaveBeenCalledTimes(2));
  expect(state.save.mock.calls[1][1]).toEqual({
    agentKind: 'codex',
    providerId: 'openai',
    model: 'fixture-old-model',
    permissionMode: 'bypassPermissions',
  });
});

it.each([undefined, 'medium'])('changing Fast preserves only the configured effort (%s), never the display fallback', async effort => {
  state.config = {agentKind:'codex',providerId:'openai',model:'configured-model',effort};
  render(<PluginTaskPrefs ghostId="plugin" />);
  fireEvent.click(screen.getByTestId('fast'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', {...state.config, fastMode:true}));
});
it('follows the system auxiliary model by default, without previewing a new-task draft', () => {
  render(<PluginTaskPrefs ghostId="plugin" />);
  expect(screen.getByTestId('model').textContent).toBe('settings.ghosts.detail.errandPrefs.followAuxiliary:Grok 4.6');
  expect(screen.getByText('settings.ghosts.detail.errandPrefs.title')).toBeTruthy();
  expect(screen.getByText('settings.ghosts.detail.errandPrefs.desc')).toBeTruthy();
  expect(screen.getByTestId('permission').textContent).toBe('ask');
  // Following the default is already the state; selecting it again writes nothing.
  fireEvent.click(screen.getByTestId('follow'));
  expect(state.save).not.toHaveBeenCalled();
});
it('names the follow-default row even when no auxiliary model is configured (older hosts omit the label)', () => {
  state.auxiliaryModelLabel = undefined;
  render(<PluginTaskPrefs ghostId="plugin" />);
  expect(screen.getByTestId('model').textContent).toBe('settings.ghosts.detail.errandPrefs.followAuxiliaryUnset');
});
it('saves the complete selected combination as the plugin model', async () => {
  state.config = { permissionMode: 'auto' };
  render(<PluginTaskPrefs ghostId="plugin" />);
  fireEvent.click(screen.getByTestId('model'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', {
    permissionMode: 'auto', agentKind: 'codex', providerId: 'openai', model: 'chosen', agentDeviceId: null, effort: 'high', fastMode: false,
  }));
  expect(screen.getByTestId('model').textContent).toBe('codex/openai/chosen');
});
// Rule (2026-11-16, model-selector-unified.md): a task-creating plugin lists other computers and
// shares like an ordinary task, and a row there is saved with its run location. tier: unit.
it('saves a remote row together with its run location and explains the quick-answer fallback', async () => {
  render(<PluginTaskPrefs ghostId="plugin" />);
  fireEvent.click(screen.getByTestId('remote-row'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', {
    agentKind: 'codex', providerId: 'openai', model: 'chosen', agentDeviceId: 'share:abc', effort: 'high', fastMode: false,
  }));
  expect(screen.getByText('settings.ghosts.detail.errandPrefs.remoteQuickAnswerHint')).toBeTruthy();
});
// Production entry: the real PluginTaskPrefs hands the saved route's catalog to the model field
// (ModelSelector's deviceId contract: non-empty = resolve the trigger on that catalog).
// Bug: a model saved from another computer or a received share was saved, but the field resolved it
// on the plugin computer's own catalog and showed "model info unavailable". Gap: the case above
// checks only the save, not how the saved route is shown again. Minimal failing input: a saved
// agentDeviceId 'share:abc', locally or on a controlled plugin computer. tier: unit (jsdom).
it.each([
  ['a saved share on this computer resolves on its own catalog', 'share:abc', false, true, 'share:abc'],
  ['a saved share of a controlled computer is read through that computer', 'share:abc', true, true,
    modelCatalogKey('share:abc', 'host')],
  ['a local route stays on the local catalog', null, false, true, 'local'],
  ['the controlled computer itself stays on its catalog', null, true, true, 'host'],
  ['a quick-answer-only plugin stays local', 'share:abc', false, false, 'local'],
] as const)('model field: %s', (_name, agentDeviceId, controlled, showTaskRows, expected) => {
  const config = { agentKind: 'codex' as const, providerId: 'openai', model: 'chosen', agentDeviceId };
  state.config = config;
  render(<PluginTaskPrefs ghostId="plugin" showTaskRows={showTaskRows} {...(controlled ? { remote: {
    deviceId: 'host',
    value: { revision: '1', config, permissionModes: ['ask'], defaultPermissionMode: 'ask', remoteRoutes: true },
    auxiliaryModelLabel: null,
    onChange: vi.fn(),
  } } : {})} />);
  expect(screen.getByTestId('trigger-catalog').textContent).toBe(expected);
});
// Test value (unit/jsdom): model-groups.md §6.3 requires reopening to fetch the remote
// snapshot. The existing panel test covers mounting the selector, but not the settings
// caller's wiring. A transient failure in the first GET must still allow a successful
// GET from the model field. The picker double only exposes the read and returned routes.
it('reloads remote plugin routes from the model field after the initial read fails', async () => {
  const owner = getDataOwnerGeneration();
  setDataOwnerGeneration('plugin-prefs-test', owner.generation + 1);
  const invoke = vi.fn(async (_deviceId: string, channel: string) => {
    if (channel !== 'model-groups:get') return {};
    return { routes: [{ id: 'fallback', name: 'Remote fallback', strategy: 'order', candidates: [] }] };
  });
  invoke.mockRejectedValueOnce(new Error('Temporary model-groups read failure'));
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  const reads = () => invoke.mock.calls.filter(([, channel]) => channel === 'model-groups:get');

  try {
    await act(async () => {
      render(<PluginTaskPrefs ghostId="plugin" remote={{
        deviceId: 'host',
        value: { revision: '1', config: {}, permissionModes: ['ask'], defaultPermissionMode: 'ask' },
        auxiliaryModelLabel: null,
        onChange: vi.fn(),
      }} />);
    });
    expect(reads()).toHaveLength(1);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open model picker' })));
    expect(reads()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Remote fallback' })).toBeTruthy();
  } finally {
    cleanup();
    setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
  }
});

it('quick-answer-only plugins show just the model row', () => {
  render(<PluginTaskPrefs ghostId="plugin" showTaskRows={false} />);
  expect(screen.queryByTestId('remote-row')).toBeNull();
  expect(screen.getByTestId('model')).toBeTruthy();
  expect(screen.getByText('settings.ghosts.detail.errandPrefs.descModelOnly')).toBeTruthy();
  expect(screen.queryByTestId('permission')).toBeNull();
  expect(screen.queryByText('settings.ghosts.detail.errandPrefs.workdir')).toBeNull();
});
it('keeps the label column outside the full-width picker so its tooltip cannot cover the label', () => {
  render(<PluginTaskPrefs ghostId="plugin" />);
  const label = screen.getByText('settings.ghosts.detail.errandPrefs.model');
  expect(label.className).toContain('shrink-0');
  expect(label.contains(screen.getByTestId('model'))).toBe(false);
  expect(label.closest('[data-plugin-task-row="model"]')).toBeTruthy();
});
it('preserves legacy permissions until the user explicitly chooses an ordinary mode', async () => {
  render(<PluginTaskPrefs ghostId="plugin" legacyDefault />);
  expect(screen.getByTestId('permission').textContent).toBe('plan');
  expect(screen.getByTestId('permission').getAttribute('data-legacy-label')).toBe('settings.ghosts.detail.errandPrefs.legacyPermission');
  expect(screen.getByText('settings.ghosts.detail.errandPrefs.legacyPermissionHint')).toBeTruthy();
  expect(state.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('permission'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', { permissionMode: 'ask' }));
  expect(screen.queryByText('settings.ghosts.detail.errandPrefs.legacyPermissionHint')).toBeNull();
});
it('resetting the model via the follow row preserves explicitly selected permissions and directory', async () => {
  state.config = { agentKind: 'codex', model: 'old', providerId: 'old-connection', permissionMode: 'auto', workingDir: '/selected' };
  render(<PluginTaskPrefs ghostId="plugin" />);
  fireEvent.click(screen.getByTestId('follow'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', { permissionMode: 'auto', workingDir: '/selected' }));
  expect(screen.getByTestId('model').textContent).toBe('settings.ghosts.detail.errandPrefs.followAuxiliary:Grok 4.6');
});
it('shows actionable host validation errors and restores the saved selection', async () => {
  state.save.mockRejectedValue(new Error('[INVALID_PARAMS] 供应商未连接，请修复连接后重试'));
  render(<PluginTaskPrefs ghostId="plugin" />);
  fireEvent.click(screen.getByTestId('model'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('修复连接'));
  expect(screen.getByTestId('model').textContent).toBe('settings.ghosts.detail.errandPrefs.followAuxiliary:Grok 4.6');
  expect((screen.getByTestId('model') as HTMLButtonElement).disabled).toBe(false);
});
it('saves a plugin-engine (acp) selection with fastMode false for task-capable plugins', async () => {
  state.config = {
    agentKind: 'acp',
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    effort: 'low',
    fastMode: false,
  };
  render(<PluginTaskPrefs ghostId="plugin" />);
  fireEvent.click(screen.getByTestId('acp-engine'));
  await waitFor(() => expect(state.save).toHaveBeenCalledWith('plugin', {
    agentKind: 'acp',
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    agentDeviceId: null,
    effort: 'high',
    fastMode: false,
  }));
});

// 回归依据：PluginTaskPrefs 此前对合并供应商路由走 onAttach，既跳过实时选路又触发二次保存；
// 改为 onPickMerged 后须 dry-run 解析带 effort/fastMode 上下文并单次落盘，快问快答模式限定本机。tier: unit。
it('resolves merged provider routes via onPickMerged with context and localOnly when showTaskRows is false', async () => {
  const resolve = vi.fn(async () => ({
    outcome: 'routed',
    groupName: 'GPT-6.2-Sol',
    route: {
      agentKind: 'codex',
      providerId: 'openai-b',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      fastMode: 'ultrafast',
    },
    modelName: 'GPT-6.2-Sol',
    sourceName: 'OpenAI',
    why: 'expiring',
    quota: null,
    trace: [],
  }));
  Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
    modelGroups: {
      get: vi.fn(async () => ({ routes: [] })),
      resolve,
      onChanged: () => () => {},
    },
  });
  render(<PluginTaskPrefs ghostId="plugin" showTaskRows={false} />);
  fireEvent.click(screen.getByTestId('pick-merged'));
  await waitFor(() => expect(state.save).toHaveBeenCalledTimes(1));
  expect(resolve).toHaveBeenCalledWith({
    selection: { type: 'route', id: 'src:auto:openai:gpt-6.2-sol' },
    dryRun: true,
    context: { effort: 'xhigh', fastMode: 'ultrafast' },
    location: { agentDeviceId: null },
  });
  expect(state.save).toHaveBeenCalledWith('plugin', {
    agentKind: 'codex',
    providerId: 'openai-b',
    model: 'gpt-6.2-sol',
    agentDeviceId: null,
    effort: 'xhigh',
    fastMode: 'ultrafast',
    modelGroup: 'src:auto:openai:gpt-6.2-sol',
  });
});

it('resolves remote plugin merged provider routes with dryRun on the remote host', async () => {
  const owner = getDataOwnerGeneration();
  setDataOwnerGeneration('plugin-prefs-merged-test', owner.generation + 1);
  const onChange = vi.fn();
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'model-groups:get') {
      return { routes: [{ id: 'src:auto:openai:gpt-6.2-sol', name: 'GPT-6.2-Sol', strategy: 'expiring', candidates: [] }] };
    }
    if (channel === 'model-groups:resolve') {
      return {
        outcome: 'routed',
        groupName: 'GPT-6.2-Sol',
        route: {
          agentKind: 'codex',
          providerId: 'openai-host',
          model: 'gpt-6.2-sol',
          effort: 'xhigh',
          fastMode: true,
        },
        modelName: 'GPT-6.2-Sol',
        sourceName: 'OpenAI',
        why: 'expiring',
        quota: null,
        trace: [],
      };
    }
    return {};
  });
  Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
    deviceLink: { invoke },
  });
  try {
    render(<PluginTaskPrefs ghostId="plugin" remote={{
      deviceId: 'host-merged',
      value: { revision: '1', config: {}, permissionModes: ['ask'], defaultPermissionMode: 'ask' },
      auxiliaryModelLabel: null,
      onChange,
    }} />);
    fireEvent.click(await screen.findByTestId('pick-merged'));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith('host-merged', 'model-groups:resolve', [{
      selection: { type: 'route', id: 'src:auto:openai:gpt-6.2-sol' },
      context: { effort: 'xhigh', fastMode: 'ultrafast' },
      dryRun: true,
    }]);
    expect(onChange).toHaveBeenCalledWith({
      agentKind: 'codex',
      providerId: 'openai-host',
      model: 'gpt-6.2-sol',
      agentDeviceId: null,
      effort: 'xhigh',
      fastMode: true,
      modelGroup: 'src:auto:openai:gpt-6.2-sol',
    });
  } finally {
    cleanup();
    setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
  }
});
