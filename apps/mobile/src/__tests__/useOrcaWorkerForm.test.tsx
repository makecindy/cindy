// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { RemoteSession } from '@/session/types';
import { Alert } from 'react-native';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { i18n } from '@/i18n';
import { buildOrcaEnableOptions, narrowOrcaWorkerProvider } from '@/session/orcaTeam';
import { parseHostModelGroupSessionBinding } from '@/session/hostModelGroups';
import { useOrcaWorkerCompanions } from '@/session/useOrcaWorkerCompanions';

const storage = new Map<string, string>();
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
  },
}));
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
const catalogInvoke = vi.fn();
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteOrcaWorkerChanged: () => () => undefined,
  useDeviceLink: () => ({ invoke: catalogInvoke }),
}));
vi.mock('@/session/ContextSheetCollabView', () => ({ canSubmitOrcaWorkerForm: () => true }));

const { orcaLeadModelDefaultFromSession, useOrcaWorkerForm } = await import('@/session/useSessionOrcaCollab');
const { resetOrcaWorkerCreationPrefsMemory, saveOrcaWorkerCreationPrefs, defaultOrcaWorkerCreationPrefs, readOrcaWorkerCreationPrefs } =
  await import('@/session/orcaWorkerPrefs');

let root: Root;
let latest: ReturnType<typeof useOrcaWorkerForm> | null = null;

it('inherits the Lead route only when it belongs to the task host', () => {
  const lead = { agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai' } as RemoteSession;
  const selection = { type: 'route' as const, id: 'lead-route' };
  const binding = { selection, routeName: 'Lead route', autoSwitch: true };
  expect(orcaLeadModelDefaultFromSession({ ...lead, modelGroupBinding: binding }))
    .toMatchObject({ model: 'gpt-5.4', providerId: 'openai', modelGroup: { id: 'lead-route' } });
  const remoteBinding = parseHostModelGroupSessionBinding({
    ...binding, selection: { ...selection, deviceId: 'peer-mac' },
  });
  expect(remoteBinding?.selection.deviceId).toBe('peer-mac');
  const workerDefault = orcaLeadModelDefaultFromSession({ ...lead, modelGroupBinding: remoteBinding });
  expect(workerDefault).toMatchObject({ model: 'gpt-5.4', providerId: 'openai' });
  expect(workerDefault).not.toHaveProperty('modelGroup');
});

function Probe({ maker }: { maker: MobileMakerTransport }) {
  latest = useOrcaWorkerForm({ maker, prefsScope: 'user-1', active: false, setSheetOpen: () => undefined });
  return null;
}

const model = (id: string, efforts = ['low', 'high']) => ({
  id, label: id, efforts, effortDisplayNames: {}, defaultEffort: efforts[0] ?? null, supportsFastMode: true,
});

const oldComputer = () => ({
  getWorkerRoles: vi.fn(async () => { throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] maker:worker-roles:get'); }),
  applyWorkerRoles: vi.fn(async (_mutation: unknown): Promise<{ ok: true }> => {
    throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] maker:worker-roles:apply');
  }),
});

function fakeMaker(): MobileMakerTransport {
  return {
    orca: oldComputer(),
    listAvailableAgents: vi.fn(async () => ['claude-code', 'codex', 'pi']),
    getCapabilities: vi.fn(async (agent: string) => ({
      hasFastMode: true,
      availableModels: agent === 'pi' ? [model('pi-model')] : [model('codex/gpt-5.5'), model('claude-opus-4-7')],
    })),
  } as unknown as MobileMakerTransport;
}

function ExecutionProbe({ maker, target, enabled = true, active = true }: { maker: MobileMakerTransport; target: (id: string) => MobileMakerTransport; enabled?: boolean; active?: boolean }) {
  latest = useOrcaWorkerForm({ maker, executionMakerForDevice: target, executionDevicesEnabled: enabled, prefsScope: 'user-1', active, setSheetOpen: () => undefined });
  return null;
}

it('requires Full access confirmation and keeps the cloud default on submission', async () => {
  const refresh = Promise.withResolvers<unknown>();
  let reads = 0;
  const workerPermissionPreference = vi.fn(async (request?: { kind: 'reset' }) => {
    if (!request && ++reads > 1) return refresh.promise;
    return { defaultMode: 'bypassPermissions', override: request ? null : 'auto' };
  });
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(), workerPermissionPreference, listExecutionDevices: vi.fn(async () => ({ devices: [] })) },
  } as unknown as MobileMakerTransport;
  await act(async () => { root.render(<ExecutionProbe maker={maker} target={() => maker} />); await flush(); });
  expect(latest!.form.permissionMode).toBe('auto');
  const alert = vi.mocked(Alert.alert);
  let reset!: Promise<void>;
  act(() => { reset = latest!.restoreDefaultPermission(); });
  expect(alert.mock.lastCall?.[2]).toHaveLength(2);
  await act(async () => { alert.mock.lastCall?.[2]?.[0]?.onPress?.(); await reset; });
  expect(workerPermissionPreference.mock.calls.filter(([operation]) => operation)).toEqual([]);
  act(() => { reset = latest!.restoreDefaultPermission(); });
  await act(async () => { alert.mock.lastCall?.[2]?.[1]?.onPress?.(); await reset; });
  expect(workerPermissionPreference).toHaveBeenLastCalledWith({ kind: 'reset', confirmedFullAccess: true });
  expect(latest!.form).toMatchObject({ permissionMode: 'bypassPermissions', followPermissionDefault: true });
  expect(buildOrcaEnableOptions(latest!.submission)).not.toHaveProperty('workerPermissionMode');
  await act(async () => {
    latest!.modelPicker.openPicker();
    root.render(<ExecutionProbe maker={maker} target={() => maker} active={false} />);
  });
  await act(async () => {
    latest!.modelPicker.closed();
    root.render(<ExecutionProbe maker={maker} target={() => maker} />);
  });
  expect(reads).toBe(2);
  expect(latest!.form).toMatchObject({ permissionMode: 'bypassPermissions', followPermissionDefault: true });
  expect(buildOrcaEnableOptions(latest!.submission)).not.toHaveProperty('workerPermissionMode');
  await act(async () => refresh.resolve({ defaultMode: 'bypassPermissions', override: null }));
});

it.each([false, true])('clears an explicit Full access default with execution-side check support %s', async (supported) => {
  const workerPermissionPreference = vi.fn(async (request?: { kind: 'reset' }) => ({
    defaultMode: 'bypassPermissions',
    override: request ? null : 'bypassPermissions',
    ...(supported ? { canSkipFullAccessConfirmation: true } : {}),
  }));
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(), workerPermissionPreference, listExecutionDevices: vi.fn(async () => ({ devices: [] })) },
  } as unknown as MobileMakerTransport;
  await act(async () => { root.render(<ExecutionProbe maker={maker} target={() => maker} />); await flush(); });
  vi.mocked(Alert.alert).mockClear();
  await act(async () => {
    const reset = latest!.restoreDefaultPermission();
    vi.mocked(Alert.alert).mock.lastCall?.[2]?.[1]?.onPress?.();
    await reset;
  });
  expect(Alert.alert).toHaveBeenCalledTimes(supported ? 0 : 1);
  expect(workerPermissionPreference).toHaveBeenLastCalledWith({ kind: 'reset', confirmedFullAccess: !supported });
  expect(latest!.form.followPermissionDefault).toBe(true);
});

it.each([
  ['[PRECONDITION_FAILED] worker-prefs-window-unavailable', 'permissionRestoreWindowUnavailable'],
  ['[PRECONDITION_FAILED] Worker permission preference was not cleared', 'permissionRestoreFailed'],
] as const)('shows the appropriate recovery step for %s', async (message, key) => {
  const workerPermissionPreference = vi.fn(async (request?: { kind: 'reset' }) => {
    if (request) throw new Error(message);
    return { defaultMode: 'bypassPermissions', override: 'bypassPermissions', canSkipFullAccessConfirmation: true };
  });
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(), workerPermissionPreference, listExecutionDevices: vi.fn(async () => ({ devices: [] })) },
  } as unknown as MobileMakerTransport;
  await act(async () => { root.render(<ExecutionProbe maker={maker} target={() => maker} />); await flush(); });
  vi.mocked(Alert.alert).mockClear();
  await act(async () => { await latest!.restoreDefaultPermission(); });
  expect(Alert.alert).toHaveBeenCalledExactlyOnceWith(i18n.t(`session.collab.${key}`));
  expect(latest!.form.followPermissionDefault).toBe(false);
});

it.each([false, true])('permits remote providers on the selected work computer only with support %s', async supported => {
  const lead = { ...fakeMaker(), orca: { ...oldComputer(), listExecutionDevices: vi.fn(async () => ({ devices: [
    { deviceId: 'b', name: 'B', supported: true, ...(supported ? { supportsAgentDevice: true } : {}) },
  ] })) } } as unknown as MobileMakerTransport;
  const remote = fakeMaker();
  function Host() { latest = useOrcaWorkerForm({ maker: lead, executionMakerForDevice: () => remote,
    executionDevicesEnabled: true, agentLocationSelectable: true, leadAgentDeviceId: 'lead-model-pc',
    prefsScope: 'user-1', active: true, setSheetOpen: () => undefined }); return null; }
  await act(async () => { root.render(<Host />); await flush(); });
  await act(async () => { latest!.patch({ executionDeviceId: 'b' }); await flush(); });
  expect(latest!.agentLocationSelectable).toBe(supported);
  await act(async () => { await latest!.modelPicker.select({ agent: 'codex', modelId: 'remote-only', providerId: 'remote-openai', effort: 'high', fast: false }, { deviceId: 'c' }); });
  expect(latest!.form.executionDeviceId).toBe('b');
  if (supported) expect(latest!.form).toMatchObject({ agentDeviceId: 'c', model: { id: 'remote-only', providerId: 'remote-openai', effort: 'high' } });
  else expect(latest!.form.agentDeviceId).toBeUndefined();
});

it('applies the Lead computer remote default only while creating on another computer', async () => {
  const lead = { ...fakeMaker(), orca: { ...oldComputer(),
    listExecutionDevices: async () => ({ devices: [{ deviceId: 'b', supported: true }] }),
    getCollaborationSettings: async () => ({ remoteWorkerModel: { agent: 'pi', model: 'target-model', effort: 'low' } }),
  } } as unknown as MobileMakerTransport;
  const remote = fakeMaker();
  await act(async () => { root.render(<ExecutionProbe maker={lead} target={() => remote} />); await flush(); });
  const local = { agent: 'codex' as const, model: { id: 'local-model', effort: 'high', fast: false, providerId: 'work' } };
  await act(async () => { latest!.patch({ ...local, modelSelectionExplicit: true }); await flush(); });
  await act(async () => { latest!.patch({ executionDeviceId: 'b' }); await flush(); });
  expect(latest!.submission).toMatchObject({ executionDeviceId: 'b', agent: 'pi',
    model: { id: 'target-model', effort: 'low', providerId: null } });
  await act(async () => { latest!.patch({ executionDeviceId: undefined }); await flush(); });
  expect(latest!.form).toMatchObject(local);
});

it('reads selectable devices from the Lead and reads Agent/model capabilities from the chosen device', async () => {
  const lead = { ...fakeMaker(), listAvailableAgents: vi.fn(async () => ['codex']), orca: { ...oldComputer(), listExecutionDevices: vi.fn(async () => ({ devices: [
    { deviceId: 'b', name: 'B', supported: true }, { deviceId: 'old', supported: false },
  ] })) } } as unknown as MobileMakerTransport;
  const remote = { ...fakeMaker(), listAvailableAgents: vi.fn(async () => ['pi']), getCapabilities: vi.fn(async () => ({ availableModels: [model('b-model')] })) } as unknown as MobileMakerTransport;
  const target = vi.fn(() => remote);
  await act(async () => { root.render(<ExecutionProbe maker={lead} target={target} />); await flush(); });
  await act(async () => { latest!.patch({ executionDeviceId: 'b' }); await flush(); });
  expect(latest!.maker).toBe(remote);
  expect(latest!.form.agent).toBe('pi');
  expect(remote.getCapabilities).toHaveBeenCalledWith('pi');
  expect(latest!.modelPicker.flatModelOptions.map((option) => option.id)).toEqual(['b-model']);
  expect(latest!.valid).toBe(true);
  expect(lead.orca.listExecutionDevices).toHaveBeenCalledTimes(1);
  await act(async () => { latest!.patch({ remoteDirMode: 'path', remoteDir: '/b' }); latest!.patch({ executionDeviceId: undefined }); await flush(); });
  expect(latest!.maker).toBe(lead);
  expect(latest!.form.remoteDirMode).toBe('dialogue');
  expect(latest!.form.remoteDir).toBe('');
  await act(async () => { latest!.patch({ executionDeviceId: 'old' }); await flush(); });
  expect(latest!.valid).toBe(false);
  await act(async () => { latest!.patch({ executionDeviceId: 'b' }); await flush(); });
  await act(async () => { await latest!.modelPicker.select({ agent: 'pi', modelId: 'b-model', providerId: 'b-provider', effort: '', fast: false }); });
  await act(async () => { root.render(<ExecutionProbe maker={lead} target={target} enabled={false} />); await flush(); });
  expect(latest!.form.executionDeviceId).toBeUndefined();
  expect(latest!.form.agent).toBe('codex');
});

it('does not let a late capability response from A overwrite a model chosen on B', async () => {
  let resolveLead!: (value: unknown) => void;
  const lead = { ...fakeMaker(), getCapabilities: vi.fn(() => new Promise((resolve) => { resolveLead = resolve; })), orca: { ...oldComputer(),
    listExecutionDevices: vi.fn(async () => ({ devices: [{ deviceId: 'b', supported: true }] })),
  } } as unknown as MobileMakerTransport;
  const remote = { ...fakeMaker(), getCapabilities: vi.fn(async () => ({ availableModels: [model('b-model')] })) } as unknown as MobileMakerTransport;
  const target = () => remote;
  await act(async () => { root.render(<ExecutionProbe maker={lead} target={target} />); await flush(); });
  await act(async () => { latest!.patch({ executionDeviceId: 'b' }); await flush(); });
  await act(async () => { await latest!.modelPicker.select({ agent: 'codex', modelId: 'b-model', providerId: '', effort: 'high', fast: false }); });
  await act(async () => { resolveLead({ availableModels: [model('a-model')] }); await flush(); });
  expect(latest!.form.model?.id).toBe('b-model');
  expect(latest!.modelPicker.flatModelOptions.map((option) => option.id)).toEqual(['b-model']);
});

function LocationProbe({ maker, lead, selectable, host = 'host-a', scope = 'user-1', sshRemote = false }: { maker: MobileMakerTransport; lead: string | null; selectable: boolean; host?: string; scope?: string; sshRemote?: boolean }) {
  latest = useOrcaWorkerForm({
    maker, prefsScope: scope, taskHostDeviceId: host, sshRemote, active: true, setSheetOpen: () => undefined,
    leadAgentDeviceId: lead, agentLocationSelectable: selectable,
  });
  return null;
}

it("defaults the Worker to the Lead's Agent computer and follows remote picks without converging them on the controlled computer", async () => {
  const maker = fakeMaker();
  await act(async () => { root.render(<LocationProbe maker={maker} lead="agent-pc" selectable />); await flush(); });
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.agentDeviceId).toBe('agent-pc');
  expect(latest!.form.model).toBeNull();
  expect(latest!.agentLocationSelectable).toBe(true);

  await act(async () => {
    await latest!.modelPicker.select(
      { agent: 'codex', modelId: 'remote-only-model', providerId: 'spark', effort: 'high', fast: false },
      { deviceId: 'share:s1' },
    );
    await flush();
  });
  await act(async () => { root.render(<LocationProbe maker={maker} lead="agent-pc" selectable />); await flush(); });
  expect(latest!.form).toMatchObject({ agentDeviceId: 'share:s1', model: { id: 'remote-only-model', providerId: 'spark' } });

  await act(async () => {
    await latest!.modelPicker.select(
      { agent: 'codex', modelId: 'codex/gpt-5.5', providerId: 'xd', effort: 'high', fast: false },
      { deviceId: null },
    );
    await flush();
  });
  expect(latest!.form.agentDeviceId).toBeNull();
});

it.each(['agent-pc', 'share:s1', null])('remembers the submitted model route independently of the Lead (%s)', async (location) => {
  const maker = fakeMaker();
  const renderForm = async (lead: string | null, props = {}) => {
    await act(async () => { root.render(<LocationProbe maker={maker} lead={lead} selectable {...props} />); await flush(); });
    await act(async () => { latest!.reset(); await flush(); });
  };
  await renderForm('original-lead');
  await act(async () => { await latest!.modelPicker.select(
    { agent: 'pi', modelId: 'chosen-model', providerId: 'chosen-provider', effort: 'high', fast: true },
    { deviceId: location },
  ); });
  await act(async () => { latest!.remember(latest!.form); await flush(); });
  if (location) expect((await readOrcaWorkerCreationPrefs('user-1')).agents.pi.model)
    .toBe(defaultOrcaWorkerCreationPrefs().agents.pi.model);
  await act(async () => root.render(null));
  resetOrcaWorkerCreationPrefsMemory();
  await renderForm('new-lead');
  expect(latest!.form).toMatchObject({ agent: 'pi', agentDeviceId: location,
    model: { id: 'chosen-model', providerId: 'chosen-provider', effort: 'high', fast: true } });
  const restored = latest!.form;
  const restoredAgent = restored.agent;
  if (restoredAgent === 'acp') throw new Error('expected built-in agent');
  await act(async () => { latest!.changeAgent(restoredAgent); await flush(); });
  expect(latest!.form).toEqual(restored);
  await act(async () => { latest!.remember(latest!.form); await flush(); });
  await act(async () => root.render(null));
  resetOrcaWorkerCreationPrefsMemory();
  await renderForm('new-lead');
  expect(latest!.form).toEqual(restored);
  await renderForm('new-lead', { selectable: false });
  expect(latest!.valid).toBe(false);
  for (const props of [{ host: 'host-b' }, { scope: 'user-2' }, { sshRemote: true }]) {
    await renderForm('new-lead', props);
    expect(latest!.form.agentDeviceId).toBe('new-lead');
    expect(latest!.form.model).toBeNull();
  }
});

it.each([
  { location: null, remembered: 'pi-model', expected: 'pi-model' },
  { location: null, remembered: 'retired', expected: null },
  { location: 'agent-pc', remembered: 'pi-model', expected: null },
])('replaces the saved Agent only after submitting an Agent switch ($location, $remembered)', async ({ location, remembered, expected }) => {
  const maker = fakeMaker();
  const defaults = defaultOrcaWorkerCreationPrefs();
  const otherHostSelection = { agent: 'codex' as const, agentDeviceId: 'other-pc', model: { id: 'other-model', providerId: 'other-provider', effort: 'high', fast: false } };
  saveOrcaWorkerCreationPrefs('user-1', {
    ...defaults,
    modelSelectionByHost: { 'host-b': otherHostSelection },
    agents: { ...defaults.agents, pi: { model: remembered, effort: 'high', fast: false } },
  });
  await act(async () => { root.render(<LocationProbe maker={maker} lead={location} selectable />); await flush(); });
  await act(async () => { latest!.reset(); await flush(); });
  await act(async () => { await latest!.modelPicker.select(
    { agent: 'codex', modelId: 'codex/gpt-5.5', providerId: 'chosen-provider', effort: 'high', fast: true },
    { deviceId: location },
  ); });
  await act(async () => { latest!.remember(latest!.form); await flush(); });
  const original = (await readOrcaWorkerCreationPrefs('user-1')).modelSelectionByHost?.['host-a'];

  await act(async () => { latest!.changeAgent('pi'); await flush(); });
  expect(latest!.form.model?.id ?? null).toBe(expected);
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form).toMatchObject({ agent: 'codex', agentDeviceId: location });
  expect((await readOrcaWorkerCreationPrefs('user-1')).modelSelectionByHost?.['host-a']).toEqual(original);

  await act(async () => { latest!.changeAgent('pi'); await flush(); });
  expect(latest!.form.model?.id ?? null).toBe(expected);
  await act(async () => { latest!.remember(latest!.form); await flush(); });
  await act(async () => root.render(null));
  resetOrcaWorkerCreationPrefsMemory();
  await act(async () => { root.render(<LocationProbe maker={maker} lead={location} selectable />); await flush(); });
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.agent).toBe('pi');
  expect(latest!.form.model?.id ?? null).toBe(expected);
  const saved = await readOrcaWorkerCreationPrefs('user-1');
  expect(saved.agents.pi.model).toBe(remembered);
  expect(saved.modelSelectionByHost?.['host-b']).toEqual(otherHostSelection);
});

it('does not save cancelled picks or let a late saved route replace a new pick', async () => {
  const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
  const maker = fakeMaker();
  let release!: (value: string | null) => void;
  vi.mocked(AsyncStorage.getItem).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  try {
    await act(async () => root.render(<LocationProbe maker={maker} lead="lead-pc" selectable />));
    act(() => latest!.reset());
    await act(async () => { await latest!.modelPicker.select(
      { agent: 'codex', modelId: 'new-pick', providerId: 'new-source', effort: 'high', fast: false },
      { deviceId: 'share:new' },
    ); });
    await act(async () => { release(JSON.stringify({
      ...defaultOrcaWorkerCreationPrefs(), modelSelectionByHost: { 'host-a': {
        agent: 'pi', agentDeviceId: 'share:old', model: { id: 'old', providerId: 'old', effort: 'low', fast: false },
      } },
    })); await flush(); });
    expect(latest!.form).toMatchObject({ agentDeviceId: 'share:new', model: { id: 'new-pick' } });
    await act(async () => { latest!.reset(); await flush(); });
    expect(latest!.form).toMatchObject({ agentDeviceId: 'share:old', model: { id: 'old' } });
    expect(storage.size).toBe(0);
  } finally {
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => storage.get(key) ?? null);
  }
});

it('leaves the Worker location unset when the controlled computer cannot honor it', async () => {
  await act(async () => { root.render(<LocationProbe maker={fakeMaker()} lead="agent-pc" selectable={false} />); await flush(); });
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.agentDeviceId).toBeUndefined();
  expect(latest!.form.model).toBeNull();
  await act(async () => {
    await latest!.modelPicker.select(
      { agent: 'codex', modelId: 'remote-only-model', providerId: 'xd', effort: 'high', fast: false },
      { deviceId: 'agent-pc' },
    );
  });
  expect(latest!.form.agentDeviceId).toBeUndefined();
  expect(latest!.valid).toBe(true);
  await act(async () => { latest!.remember(latest!.form); await flush(); });
  const prefs = await readOrcaWorkerCreationPrefs('user-1');
  expect(prefs.agents.codex.model).toBe(defaultOrcaWorkerCreationPrefs().agents.codex.model);
  expect(prefs.modelSelectionByHost?.['host-a']).toMatchObject({ agentDeviceId: 'agent-pc', model: { id: 'remote-only-model' } });
  act(() => latest!.restore({ ...latest!.form, agentDeviceId: null }));
  expect(latest!.valid).toBe(false);
  act(() => latest!.restore({ ...latest!.form, agentDeviceId: 'agent-pc' }));
  expect(latest!.valid).toBe(true);
});

it('keeps local Worker creation available on older Leads without the device-list channel', async () => {
  const lead = { ...fakeMaker(), orca: { ...oldComputer(), listExecutionDevices: vi.fn(async () => { throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old'); }) } } as unknown as MobileMakerTransport;
  await act(async () => { root.render(<ExecutionProbe maker={lead} target={() => fakeMaker()} />); await flush(); });
  expect(latest!.executionDevices).toEqual([]);
  expect(latest!.executionDevicesError).toBeNull();
  expect(latest!.valid).toBe(true);
});

const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

const workerRow = (id: string) => ({
  id, title: id, status: 'active', orcaRole: 'worker', updatedAt: '2026-01-01T00:00:00.000Z',
}) as unknown as RemoteSession;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  storage.clear();
  resetOrcaWorkerCreationPrefsMemory();
  latest = null;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

const remoteLead = {
  leadDeviceId: 'lead-device', leadDeviceName: 'Lead computer', leadSessionId: 'lead-1',
  leadTitle: 'Lead task', workerLabel: 'tester',
};

it.each([
  { workspaceKind: 'project', orcaRole: null },
  { workspaceKind: 'dialogue', orcaRole: null },
  { workspaceKind: 'project', orcaRole: 'lead' },
] as const)('keeps a real remote Worker out of collaboration ($workspaceKind, role=$orcaRole)', async (identity) => {
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  const ref: { current: ReturnType<typeof useSessionOrcaCollab> | null } = { current: null };
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(),
      listWorkers: vi.fn(async () => []),
      getTeamByWorkerSession: vi.fn(async () => null),
      getCollabPolicy: vi.fn(async () => ({ effectiveEnabled: true })),
      enable: vi.fn(async () => ({ workerSessionId: 'nested-worker' })),
      createWorker: vi.fn(async () => ({ workerSessionId: 'nested-worker' })),
    },
  } as unknown as MobileMakerTransport;
  const setSheetView = vi.fn();
  function Host() {
    ref.current = useSessionOrcaCollab({
      maker, deviceId: 'run-device', sessionId: 'real-worker', prefsScope: 'user-1', enabled: true,
      session: { id: 'real-worker', ...identity, workingDir: '/repo', agentKind: 'codex', orcaRemoteLead: remoteLead } as RemoteSession,
      sheetView: 'collab', sheetOpen: true, setSheetView, setSheetOpen: vi.fn(), openSession: vi.fn(),
    });
    return null;
  }
  await act(async () => { root.render(<Host />); await flush(); });
  expect(ref.current!.eligible).toBe(false);
  expect(ref.current!.entryBlocked).toBe(true);
  expect(ref.current!.canSubmit).toBe(false);
  expect(ref.current!.isLead).toBe(false);
  expect(ref.current!.workerLeadSessionId).toBeNull();
  expect(setSheetView).toHaveBeenCalledWith('main');
  setSheetView.mockClear();
  await act(async () => {
    ref.current!.openFromMain(); ref.current!.openCreateWorker();
    await ref.current!.submitEnable(); await ref.current!.submitCreate();
  });
  expect(setSheetView).not.toHaveBeenCalled();
  expect(maker.orca.enable).not.toHaveBeenCalled();
  expect(maker.orca.createWorker).not.toHaveBeenCalled();
  expect(maker.orca.listWorkers).not.toHaveBeenCalled();
  expect(maker.orca.getTeamByWorkerSession).not.toHaveBeenCalled();
  expect(maker.getCapabilities).not.toHaveBeenCalled();
});

describe('Worker companion roster diagnostics', () => {
  const log = vi.fn();
  const offline = ['warn', 'device-link', ['orca worker companions failed', { stage: 'list', errorCode: 'SYNC_DEVICE_OFFLINE' }]];
  const empty = { collectionId: 'teammates', view: 'orca-worker', items: [] };
  let companions: ReturnType<typeof useOrcaWorkerCompanions>;

  function Roster({ epoch, deviceId = 'source-host' }: { epoch: number; deviceId?: string }) {
    companions = useOrcaWorkerCompanions({
      enabled: true, deviceId, sessionId: 'task', prefsScope: 'user-1', connectionEpoch: epoch, workers: [],
    });
    return null;
  }

  beforeEach(() => setMobileDebugSink(log));
  afterEach(() => {
    setMobileDebugSink(undefined);
    log.mockClear();
    catalogInvoke.mockReset();
  });

  it('logs only controlled codes across reconnects and rearms after recovery', async () => {
    const failure = Object.assign(new Error('private response'), { code: 'DEVICE_OFFLINE', cause: 'private cause' });
    catalogInvoke.mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(new Error('[IPC_ERROR] [DEVICE_OFFLINE] private details'))
      .mockRejectedValueOnce({ code: 'arbitrary-code', message: 'private body' })
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(failure);
    for (let epoch = 1; epoch <= 6; epoch++) {
      await act(async () => root.render(<Roster epoch={epoch} />));
      expect(companions).toEqual([]);
    }
    expect(catalogInvoke).toHaveBeenCalledTimes(6);
    expect(log.mock.calls).toEqual([
      offline,
      ['warn', 'device-link', ['orca worker companions failed', { stage: 'list', errorCode: 'SYNC_FAILED' }]],
      ['info', 'device-link', ['orca worker companions recovered', { stage: 'list' }]],
      offline,
    ]);
  });

  it('ignores aborted and superseded reads and isolates failures between hosts', async () => {
    const old = Promise.withResolvers<unknown>();
    catalogInvoke.mockReturnValueOnce(old.promise)
      .mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
      .mockRejectedValueOnce({ code: 'CANCELLED' })
      .mockRejectedValue({ code: 'DEVICE_OFFLINE' });
    await act(async () => root.render(<Roster epoch={1} />));
    await act(async () => root.render(<Roster epoch={2} />));
    await act(async () => old.reject(new Error('private late failure')));
    await act(async () => root.render(<Roster epoch={3} />));
    expect(log).not.toHaveBeenCalled();
    await act(async () => root.render(<Roster epoch={4} />));
    await act(async () => root.render(<Roster epoch={4} deviceId="another-host" />));
    expect(log.mock.calls).toEqual([offline, offline]);
  });
});

it('only offers active buddies from the Lead host and blocks a stale choice after reconnect', async () => {
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  const ref: { current: ReturnType<typeof useSessionOrcaCollab> | null } = { current: null };
  const createWorker = vi.fn(async () => ({ workerSessionId: 'new-worker' }));
  const maker = {
    ...fakeMaker(),
    getCapabilities: vi.fn(async () => ({ supportsOrcaWorkerPermissionMode: true, supportsOrcaWorkerCompanion: true })),
    orca: {
      ...oldComputer(), createWorker,
      listWorkers: vi.fn(async () => [
        { id: 'one', sessionId: 's1', bot: { id: 'taken', name: 'Taken' } },
        { id: 'two', sessionId: 's2', bot: { id: 'available', name: 'Remote' },
          executionDevice: { deviceId: 'remote', remoteSessionId: 'remote-session' } },
      ]),
      listExecutionDevices: vi.fn(async () => ({ devices: [] })),
      getCollaborationSettings: vi.fn(async () => ({})),
    },
  } as unknown as MobileMakerTransport;
  const row = (id: string, kind = 'bot') => ({
    ref: { id, collectionId: 'teammates', kind }, revision: '1', links: [], display: { title: id },
  });
  const items = [row('lead'), row('taken'), row('available'), row('available'), row('group', 'bot-group')];
  catalogInvoke.mockResolvedValueOnce({ collectionId: 'teammates', view: 'orca-worker', items })
    .mockResolvedValueOnce({ collectionId: 'teammates', items }).mockRejectedValueOnce(new Error('offline'));
  function Host({ supported = true, epoch = 1, ssh = false, open = true, deviceId = 'host' }) {
    ref.current = useSessionOrcaCollab({
      maker, deviceId, sessionId: 'task', prefsScope: null, enabled: true,
      session: { id: 'task', workspaceKind: 'dialogue', orcaRole: 'lead', agentKind: 'codex',
        remoteHostId: ssh ? 'ssh' : null, companion: { id: 'lead', role: 'collab' } } as RemoteSession,
      sheetView: 'collab-create', sheetOpen: open, setSheetView: vi.fn(), setSheetOpen: vi.fn(), openSession: vi.fn(),
      workerCompanionSelectable: supported, connectionEpoch: epoch,
    });
    return null;
  }
  try {
    await act(async () => root.render(<Host supported={false} />));
    await act(async () => root.render(<Host open={false} />));
    await act(async () => root.render(<Host ssh />));
    await act(async () => root.render(<Host deviceId={sharedTaskHostPeer('task', 'host')} />));
    await act(async () => root.render(<Host deviceId={providerShareHostPeer('share', 'host')} />));
    expect(catalogInvoke).not.toHaveBeenCalled();
    await act(async () => root.render(<Host />));
    expect(catalogInvoke).toHaveBeenCalledWith('host', 'maker:remote-resources:list', [expect.objectContaining({ collectionId: 'teammates', view: 'orca-worker' })]);
    expect(ref.current!.companions).toEqual([{ id: 'available', name: 'available' }]);
    const ordinaryCreate = ref.current!.submitCreate;
    await act(async () => ref.current!.workerForm.selectCompanion('available'));
    expect(ref.current!.canSubmit).toBe(true);
    await act(async () => ordinaryCreate());
    expect(createWorker).not.toHaveBeenCalled();
    await act(async () => ref.current!.submitCreate());
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ botId: 'available', leadSessionId: 'task' }));
    expect(maker.orca.applyWorkerRoles).not.toHaveBeenCalled();
    const staleCreate = ref.current!.submitCreate;
    await act(async () => root.render(<Host epoch={2} />));
    expect(ref.current!.companions).toEqual([]);
    expect(ref.current!.canSubmit).toBe(false);
    await act(async () => ref.current!.submitCreate());
    await act(async () => staleCreate());
    await act(async () => ordinaryCreate());
    expect(createWorker).toHaveBeenCalledOnce();
    await act(async () => root.render(<Host epoch={3} />));
    expect(ref.current!.companions).toEqual([]);
    await act(async () => ref.current!.workerForm.selectCompanion(undefined));
    expect(ref.current!.canSubmit).toBe(true);
  } finally {
    catalogInvoke.mockReset();
  }
});

it('rejects callbacks captured before fresh metadata identifies a remote Worker', async () => {
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  const ref: { current: ReturnType<typeof useSessionOrcaCollab> | null } = { current: null };
  const maker = {
    ...fakeMaker(),
    getCapabilities: vi.fn(async () => ({ supportsOrcaWorkerPermissionMode: true })),
    orca: { ...oldComputer(),
      listExecutionDevices: vi.fn(async () => ({ devices: [] })),
      getCollabPolicy: vi.fn(async () => ({ effectiveEnabled: true })),
      enable: vi.fn(async () => ({ workerSessionId: 'nested-worker' })),
      createWorker: vi.fn(async () => ({ workerSessionId: 'nested-worker' })),
    },
  } as unknown as MobileMakerTransport;
  const setSheetView = vi.fn();
  function Host({ marked }: { marked: boolean }) {
    ref.current = useSessionOrcaCollab({
      maker, deviceId: 'run-device', sessionId: 'real-worker', prefsScope: 'user-1', enabled: true,
      session: { id: 'real-worker', orcaRole: null, workspaceKind: 'project', workingDir: '/repo',
        agentKind: 'codex', orcaRemoteLead: marked ? remoteLead : null } as RemoteSession,
      sheetView: 'collab', sheetOpen: true, setSheetView, setSheetOpen: vi.fn(), openSession: vi.fn(),
    });
    return null;
  }
  await act(async () => { root.render(<Host marked={false} />); await flush(); });
  expect(ref.current!.eligible).toBe(true);
  expect(ref.current!.entryBlocked).toBe(false);
  expect(ref.current!.canSubmit).toBe(true);
  const stale = ref.current!;
  await act(async () => { root.render(<Host marked />); await flush(); });
  expect(setSheetView).toHaveBeenCalledWith('main');
  setSheetView.mockClear();
  await act(async () => {
    stale.openFromMain(); stale.openCreateWorker();
    await stale.submitEnable(); await stale.submitCreate();
  });
  expect(setSheetView).not.toHaveBeenCalled();
  expect(maker.orca.enable).not.toHaveBeenCalled();
  expect(maker.orca.createWorker).not.toHaveBeenCalled();
});

it('restores the last Agent and its remembered model, and drops models the computer cannot run', async () => {
  saveOrcaWorkerCreationPrefs('user-1', {
    ...defaultOrcaWorkerCreationPrefs(),
    lastAgent: 'pi',
    workerPermissionMode: 'auto',
    agents: { ...defaultOrcaWorkerCreationPrefs().agents, pi: { model: 'retired', effort: 'high', fast: false } },
  });
  resetOrcaWorkerCreationPrefsMemory();
  await act(async () => root.render(<Probe maker={fakeMaker()} />));
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.agent).toBe('pi');
  expect(latest!.form.permissionMode).toBe('auto');
  expect(latest!.form.model).toBeNull();

  await act(async () => { latest!.changeAgent('codex'); await flush(); });
  expect(latest!.form.model).toEqual({ id: 'codex/gpt-5.5', providerId: null, effort: 'high', fast: false });
  await act(async () => { latest!.changeAgent('pi'); await flush(); });
  expect(latest!.form.agent).toBe('pi');
  expect(latest!.form.model).toBeNull();
});

it('remembers the submitted choice for next time', async () => {
  await act(async () => root.render(<Probe maker={fakeMaker()} />));
  await act(async () => { latest!.reset(); await flush(); });
  await act(async () => {
    latest!.remember({
      ...latest!.form,
      agent: 'claude-code',
      model: { id: 'claude-opus-4-7', providerId: 'anthropic', effort: 'low', fast: true },
      permissionMode: 'auto',
      initialTask: 'not remembered',
    });
  });
  resetOrcaWorkerCreationPrefsMemory();
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form).toEqual({
    role: 'reviewer',
    agent: 'claude-code',
    model: { id: 'claude-opus-4-7', providerId: null, effort: 'low', fast: true },
    permissionMode: 'auto',
    initialTask: 'Take a look at the Lead’s work and give some suggestions.',
  });
});

it('never lets a late memory read overwrite a permission the user already chose', async () => {
  saveOrcaWorkerCreationPrefs('user-1', { ...defaultOrcaWorkerCreationPrefs(), workerPermissionMode: 'bypassPermissions' });
  resetOrcaWorkerCreationPrefsMemory();
  await act(async () => root.render(<Probe maker={fakeMaker()} />));
  act(() => { latest!.reset(); });
  await act(async () => { await latest!.changePermission('auto'); });
  await act(async () => { await flush(); });
  expect(latest!.form.permissionMode).toBe('auto');
});

it('browses a companion Lead team and opens its Worker without managing it', async () => {
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  let collab: ReturnType<typeof useSessionOrcaCollab> | null = null;
  const listWorkers = vi.fn(async () => [{ id: 'w', sessionId: 'worker', status: 'done' }]);
  const getCollaborationSettings = vi.fn();
  const acknowledgeDone = vi.fn(async () => undefined);
  const maker = { ...fakeMaker(), orca: { ...oldComputer(), listWorkers, getCollaborationSettings, acknowledgeDone } } as unknown as MobileMakerTransport;
  const setSheetView = vi.fn();
  const openSession = vi.fn();
  function Host({ browse }: { browse: boolean }) {
    collab = useSessionOrcaCollab({
      maker, deviceId: 'dev', sessionId: 'buddy', prefsScope: null,
      session: { id: 'buddy', source: 'bot', orcaRole: 'lead' } as RemoteSession,
      enabled: false, browseCompanionTeam: browse, sheetView: 'collab', sheetOpen: true,
      setSheetView, setSheetOpen: () => undefined, openSession,
    });
    return null;
  }
  await act(async () => root.render(<Host browse={false} />));
  expect(collab!.isLead).toBe(false);
  expect(listWorkers).not.toHaveBeenCalled();
  setSheetView.mockClear();
  await act(async () => root.render(<Host browse />));
  expect(listWorkers).toHaveBeenCalledWith('buddy');
  expect(collab!.isLead).toBe(true);
  expect(collab!.eligible).toBe(false);
  expect(setSheetView).not.toHaveBeenCalled();
  act(() => collab!.openFromMain());
  expect(setSheetView).toHaveBeenCalledWith('collab');
  act(() => collab!.openWorker(collab!.team.workers[0]!));
  expect(openSession).toHaveBeenCalledWith('worker');
  expect(acknowledgeDone).not.toHaveBeenCalled();
  expect(getCollaborationSettings).not.toHaveBeenCalled();
});

it('opens a Worker on tap and keeps the long-press action menu within three buttons for Android', async () => {
  const { Alert } = await import('react-native');
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  let collab: ReturnType<typeof useSessionOrcaCollab> | null = null;
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(),
      listWorkers: vi.fn(async () => []),
      getCollaborationSettings: vi.fn(async () => ({})),
      getTeamByWorkerSession: vi.fn(async () => null),
    },
  } as unknown as MobileMakerTransport;
  const setSheetView = vi.fn();
  function Host() {
    collab = useSessionOrcaCollab({
      maker, deviceId: 'dev-1', sessionId: 'lead-1', prefsScope: 'user-1', enabled: true,
      session: { id: 'lead-1', orcaRole: 'lead', workspaceKind: 'project', workingDir: '/repo', agentKind: 'codex' } as never,
      sheetView: null, sheetOpen: false, setSheetView, setSheetOpen: () => undefined, openSession,
    });
    return null;
  }
  const openSession = vi.fn();
  await act(async () => root.render(<Host />));
  const alert = vi.mocked(Alert.alert);
  const worker = { workerId: 'w-1', sessionId: 's-1', role: 'developer', label: null, status: 'idle' as const, focused: false, agentKind: 'codex' as const, model: null, effort: null, title: null };
  const alertsBefore = alert.mock.calls.length;
  act(() => collab!.openWorker(worker));
  expect(openSession).toHaveBeenCalledWith('s-1');
  expect(alert.mock.calls.length).toBe(alertsBefore);
  act(() => collab!.showWorkerActions(worker));
  expect(setSheetView).toHaveBeenLastCalledWith('collab-worker');
  expect(alert.mock.calls.length).toBe(alertsBefore);
  act(() => collab!.confirmArchive(worker));
  expect(alert.mock.calls.at(-1)![2]!.map((button) => button.style)).toEqual(['cancel', 'destructive']);
});

it('moves an untouched form off an Agent the computer does not have', async () => {
  const maker = { ...fakeMaker(), listAvailableAgents: vi.fn(async () => ['claude-code']) } as unknown as MobileMakerTransport;
  function ActiveProbe() {
    latest = useOrcaWorkerForm({ maker, prefsScope: 'user-1', active: true, setSheetOpen: () => undefined });
    return null;
  }
  await act(async () => root.render(<ActiveProbe />));
  act(() => { latest!.reset(); });
  await act(async () => { await flush(); });
  expect(latest!.agents).toEqual(['claude-code']);
  expect(latest!.form.agent).toBe('claude-code');
  expect(latest!.form.model?.id).toBe('claude-opus-4-7');
});

it('reopens a confirmed draft on its saved role instead of the unfinished add-role input', async () => {
  await act(async () => root.render(<Probe maker={fakeMaker()} />));
  await act(async () => { latest!.reset(); await flush(); });
  const saved = { ...latest!.form, role: 'developer' };
  await act(async () => { latest!.selectRole(null); });
  expect(latest!.customRoleMode).toBe(true);
  await act(async () => { latest!.restore(saved); await flush(); });
  expect(latest!.customRoleMode).toBe(false);
  expect(latest!.form.role).toBe('developer');

  await act(async () => { latest!.restore({ ...saved, role: 'Security Auditor' }); await flush(); });
  expect(latest!.customRoleMode).toBe(false);
  expect(latest!.roles).toEqual(['Security Auditor', 'reviewer', 'developer', 'tester']);
});

describe('worker roles kept on the task computer', () => {
  const route = { agent: 'claude-code', agentDeviceId: null, model: 'claude-opus-4-7', effort: 'low', fast: false, providerId: 'anthropic' };
  function hostWithRoles(
    roles: unknown[],
    applyWorkerRoles = vi.fn(async (_mutation: unknown) => ({ ok: true })),
    defaults?: unknown,
  ) {
    const getWorkerRoles = vi.fn(async () => ({ roles, ...(defaults ? { defaults } : {}) }));
    const maker = { ...fakeMaker(), orca: { ...oldComputer(), getWorkerRoles, applyWorkerRoles } } as unknown as MobileMakerTransport;
    return { maker, getWorkerRoles, applyWorkerRoles };
  }
  const settle = async () => { await flush(); await flush(); };

  it('isolates the selected companion from remembered role models and restores the ordinary draft', async () => {
    const host = hostWithRoles([{ role: 'Docs', model: route }, { role: 'Review', model: route }]);
    await act(async () => root.render(<Probe maker={host.maker} />));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.form.modelSelectionExplicit).toBe(true);
    await act(async () => latest!.selectCompanion('buddy'));
    await act(async () => latest!.selectRole('Review'));
    expect(latest!.submission).toMatchObject({ botId: 'buddy', role: 'Review', model: null, modelSelectionExplicit: false });
    await act(async () => {
      await latest!.modelPicker.select({ agent: 'codex', modelId: 'picked', providerId: 'source', effort: 'high', fast: false });
    });
    expect(latest!.submission).toMatchObject({ botId: 'buddy', model: { id: 'picked' }, modelSelectionExplicit: true });
    await act(async () => latest!.selectCompanion('other'));
    expect(latest!.submission).toMatchObject({ botId: 'other', model: null, modelSelectionExplicit: false });
    await act(async () => latest!.selectCompanion(undefined));
    expect(latest!.submission.botId).toBeUndefined();
    expect(latest!.submission.model?.id).toBe(route.model);
    await act(async () => latest!.selectCompanion('buddy'));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.form.botId).toBeUndefined();
  });

  it.each([
    { saved: 'bypassPermissions', choice: 'auto', model: route },
    { saved: 'auto', choice: 'bypassPermissions', model: undefined },
    { saved: 'bypassPermissions', choice: 'default', model: route },
  ] as const)('keeps the $choice permission when switching back from a companion after changing roles', async ({ saved, choice, model }) => {
    const { createOrcaWorker } = await import('@/session/orcaTeam');
    const host = hostWithRoles([{ role: 'Docs' }, { role: 'Review', permission: saved, model }]);
    const createWorker = vi.fn(async (_input: unknown) => ({ workerSessionId: 'worker' }));
    const maker = {
      ...host.maker,
      getCapabilities: async () => ({ supportsOrcaWorkerPermissionMode: true }),
      orca: {
        ...host.maker.orca,
        createWorker,
        workerPermissionPreference: async (request?: { kind: 'reset' }) => ({
          defaultMode: 'auto', override: request ? null : saved,
        }),
      },
    } as unknown as MobileMakerTransport;
    function Host() {
      latest = useOrcaWorkerForm({
        maker, prefsScope: 'user-1', active: true, leadPermissionMode: 'auto', setSheetOpen: () => undefined,
      });
      return null;
    }
    await act(async () => root.render(<Host />));
    await act(async () => { latest!.reset(); await settle(); });
    await act(async () => latest!.selectCompanion('buddy'));
    await act(async () => latest!.selectRole('Review'));
    expect(latest!.form.permissionMode).toBe(saved);
    if (choice === 'default') {
      await act(async () => { await latest!.restoreDefaultPermission(); });
    } else {
      await act(async () => latest!.changePermission(choice));
    }
    const permission = { permissionMode: choice === 'default' ? 'auto' : choice, followPermissionDefault: choice === 'default' };
    expect(latest!.form).toMatchObject(permission);
    await act(async () => latest!.selectCompanion('other'));
    await act(async () => latest!.selectCompanion(undefined));
    expect(latest!.form).toMatchObject({ role: 'Review', ...permission });
    if (model) expect(latest!.submission.model?.id).toBe(model.model);
    await createOrcaWorker(maker, 'lead', latest!.submission, []);
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining(
      choice === 'default' ? { followsWorkerPermissionDefault: true } : { workerPermissionMode: choice },
    ));
    expect(createWorker.mock.calls[0]?.[0]).not.toHaveProperty(choice === 'default' ? 'workerPermissionMode' : 'followsWorkerPermissionDefault');
  });

  it('opens on the computer’s most recent role with the task, permission and model it remembered', async () => {
    const host = hostWithRoles([
      { role: 'Docs', task: 'Update the API reference', permission: 'auto', model: route },
      { role: 'tester' },
    ]);
    await act(async () => root.render(<Probe maker={host.maker} />));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.roles).toEqual(['Docs', 'tester']);
    expect(latest!.rolesEditable).toBe(true);
    expect(latest!.form).toMatchObject({
      role: 'Docs',
      initialTask: 'Update the API reference',
      permissionMode: 'auto',
      agent: 'claude-code',
      model: { id: 'claude-opus-4-7', providerId: 'anthropic', effort: 'low', fast: false },
      modelSelectionExplicit: true,
    });

    await act(async () => { latest!.selectRole('tester'); });
    expect(latest!.form.initialTask).toBe('Test the Lead’s work so far and report what failed, with steps to reproduce.');
    await act(async () => { latest!.patch({ initialTask: 'Only the login flow' }); });
    await act(async () => { latest!.selectRole('Docs'); });
    expect(latest!.form).toMatchObject({ role: 'Docs', initialTask: 'Only the login flow' });
  });

  it('leaves the task empty for a new-task draft, where the Lead has no work to review yet', async () => {
    const host = hostWithRoles([{ role: 'reviewer' }, { role: 'Docs', task: 'Update the API reference' }]);
    function DraftProbe() {
      latest = useOrcaWorkerForm({ maker: host.maker, prefsScope: 'user-1', active: false, setSheetOpen: () => undefined, leadHasWork: false });
      return null;
    }
    await act(async () => root.render(<DraftProbe />));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.form).toMatchObject({ role: 'reviewer', initialTask: '' });
    await act(async () => { latest!.selectRole('Docs'); });
    expect(latest!.form.initialTask).toBe('Update the API reference');
  });

  it('keeps the provider the computer remembered for an Agent when switching to it and submitting', async () => {
    const agentModel = (id: string, providerId: string | null) => ({ model: id, effort: 'low', fast: false, providerId });
    const host = hostWithRoles([{ role: 'developer' }], undefined, {
      agent: 'claude-code',
      permission: 'auto',
      agents: { codex: agentModel('codex/gpt-5.5', 'openai'), 'claude-code': agentModel('claude-opus-4-7', 'anthropic'), pi: agentModel('pi-model', null) },
    });
    await act(async () => root.render(<Probe maker={host.maker} />));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.form.model).toMatchObject({ id: 'claude-opus-4-7', providerId: 'anthropic' });
    await act(async () => { latest!.changeAgent('codex'); await settle(); });
    expect(latest!.form.model).toMatchObject({ id: 'codex/gpt-5.5', providerId: 'openai' });
    await act(async () => { latest!.remember(latest!.submission); await settle(); });
    expect(host.applyWorkerRoles).toHaveBeenLastCalledWith(expect.objectContaining({
      choice: expect.objectContaining({ agent: 'codex', agentModel: expect.objectContaining({ providerId: 'openai' }) }),
    }));
    act(() => { latest!.reset(); });
    await act(async () => { latest!.changeAgent('claude-code'); });
    await act(async () => { latest!.changeAgent('codex'); });
    expect(latest!.form.model).toMatchObject({ id: 'codex/gpt-5.5', providerId: 'openai' });
  });

  it('keeps a form the user already changed when the role list arrives late', async () => {
    const host = hostWithRoles([{ role: 'Docs', task: 'Update the API reference', permission: 'auto' }]);
    await act(async () => root.render(<Probe maker={host.maker} />));
    await act(async () => {
      latest!.reset();
      latest!.patch({ initialTask: 'Mine' });
      await settle();
    });
    expect(latest!.roles).toEqual(['reviewer', 'Docs']);
    expect(latest!.form).toMatchObject({ role: 'reviewer', initialTask: 'Mine', permissionMode: 'bypassPermissions' });
  });

  it('keeps working with a computer too old to hold the memory: built-in roles only, last choice kept on the phone', async () => {
    const maker = fakeMaker();
    await act(async () => root.render(<Probe maker={maker} />));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.roles).toEqual(['reviewer', 'developer', 'tester']);
    expect(latest!.rolesEditable).toBe(false);
    await act(async () => {
      latest!.remember({ ...latest!.form, permissionMode: 'auto', initialTask: 'Check the migration' });
      await settle();
    });
    expect(maker.orca.applyWorkerRoles).not.toHaveBeenCalled();
    const stored = [...storage.values()].join('\n');
    expect(stored).toContain('"workerPermissionMode":"auto"');
    expect(stored).not.toMatch(/Check the migration|reviewer/);
  });

  it('starts from the computer’s last choice, not the phone’s, and switches Agents with the computer’s models', async () => {
    saveOrcaWorkerCreationPrefs('user-1', { ...defaultOrcaWorkerCreationPrefs(), lastAgent: 'pi', workerPermissionMode: 'bypassPermissions' });
    resetOrcaWorkerCreationPrefsMemory();
    const agentModel = (id: string) => ({ model: id, effort: 'low', fast: false, providerId: null });
    const host = hostWithRoles([{ role: 'developer' }], undefined, {
      agent: 'claude-code',
      permission: 'auto',
      agents: { codex: agentModel('codex/gpt-5.5'), 'claude-code': agentModel('claude-opus-4-7'), pi: agentModel('pi-model') },
    });
    await act(async () => root.render(<Probe maker={host.maker} />));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.form).toMatchObject({
      role: 'developer',
      agent: 'claude-code',
      permissionMode: 'auto',
      model: { id: 'claude-opus-4-7', effort: 'low' },
    });
    await act(async () => { latest!.changeAgent('codex'); await settle(); });
    expect(latest!.form.model).toMatchObject({ id: 'codex/gpt-5.5', effort: 'low' });
  });

  it('does not fall back to the phone’s memory when the computer is only unreachable, and catches up after reconnecting', async () => {
    saveOrcaWorkerCreationPrefs('user-1', { ...defaultOrcaWorkerCreationPrefs(), workerPermissionMode: 'auto' });
    resetOrcaWorkerCreationPrefsMemory();
    let online = false;
    const host = hostWithRoles([{ role: 'Docs', permission: 'auto' }]);
    host.getWorkerRoles.mockImplementation(async () => {
      if (!online) throw new Error('[DEVICE_OFFLINE] offline');
      return { roles: [{ role: 'Docs', permission: 'auto' }] };
    });
    function EpochProbe({ epoch }: { epoch: number }) {
      latest = useOrcaWorkerForm({ maker: host.maker, prefsScope: 'user-1', active: true, setSheetOpen: () => undefined, connectionEpoch: epoch });
      return null;
    }
    await act(async () => root.render(<EpochProbe epoch={1} />));
    await act(async () => { latest!.reset(); await settle(); });
    expect(latest!.form).toMatchObject({ role: 'reviewer', permissionMode: 'bypassPermissions' });
    expect(latest!.rolesEditable).toBe(false);
    online = true;
    await act(async () => { root.render(<EpochProbe epoch={2} />); await settle(); });
    expect(latest!.form).toMatchObject({ role: 'Docs', permissionMode: 'auto' });
  });

  it('remembers a submission on the computer and writes nothing to the phone', async () => {
    const host = hostWithRoles([{ role: 'reviewer' }, { role: 'developer' }, { role: 'tester' }]);
    await act(async () => root.render(<Probe maker={host.maker} />));
    await act(async () => { latest!.reset(); await settle(); });
    await act(async () => { latest!.selectRole(null); });
    await act(async () => { latest!.patch({ role: ' review ', initialTask: 'Check the migration' }); });
    expect(latest!.submission.role).toBe('reviewer');
    await act(async () => { await latest!.modelPicker.select({ agent: 'claude-code', modelId: 'claude-opus-4-7', providerId: 'anthropic', effort: 'low', fast: false }); });
    await act(async () => { latest!.remember(latest!.submission); await settle(); });
    const agentModel = { model: 'claude-opus-4-7', effort: 'low', fast: false, providerId: 'anthropic' };
    expect(host.applyWorkerRoles).toHaveBeenLastCalledWith({
      kind: 'remember', role: 'reviewer', task: 'Check the migration', permission: 'bypassPermissions', model: route,
      choice: { agent: 'claude-code', agentModel, route },
    });
    expect(storage.size).toBe(0);

    await act(async () => {
      latest!.remember({
        ...latest!.submission,
        initialTask: 'Take a look at the Lead’s work and give some suggestions.',
        modelSelectionExplicit: false,
      });
      await settle();
    });
    expect(host.applyWorkerRoles).toHaveBeenLastCalledWith({
      kind: 'remember', role: 'reviewer', permission: 'bypassPermissions',
      choice: { agent: 'claude-code', agentModel, route: null },
    });
    expect(storage.size).toBe(0);

    act(() => { latest!.reset(); });
    expect(latest!.customRoleMode).toBe(false);
    expect(latest!.form).toMatchObject({
      role: 'reviewer', agent: 'claude-code', model: { id: 'claude-opus-4-7', providerId: 'anthropic' },
    });
    await act(async () => { await settle(); });
  });

  it('removes a role only after confirmation, moves off it, and rereads the list if the computer refuses', async () => {
    const { Alert } = await import('react-native');
    const applyWorkerRoles = vi.fn(async (_mutation: unknown): Promise<{ ok: true }> => ({ ok: true }));
    const host = hostWithRoles([{ role: 'reviewer' }, { role: 'Docs', task: 'Update the API reference' }], applyWorkerRoles);
    await act(async () => root.render(<Probe maker={host.maker} />));
    await act(async () => { latest!.reset(); await settle(); });
    const confirmRemoval = async () => {
      const confirm = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!.find((button) => button.style !== 'cancel')!;
      await act(async () => { confirm.onPress?.(); await settle(); });
    };

    act(() => latest!.removeRole('reviewer'));
    expect(applyWorkerRoles).not.toHaveBeenCalled();
    expect(latest!.roles).toEqual(['reviewer', 'Docs']);
    await confirmRemoval();
    expect(applyWorkerRoles).toHaveBeenCalledWith({ kind: 'forget', role: 'reviewer' });
    expect(latest!.roles).toEqual(['Docs']);
    expect(latest!.form).toMatchObject({ role: 'Docs', initialTask: 'Update the API reference' });

    applyWorkerRoles.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] roles not ready'));
    act(() => latest!.removeRole('Docs'));
    await confirmRemoval();
    expect(host.getWorkerRoles).toHaveBeenCalledTimes(2);
    expect(latest!.roles).toEqual(['reviewer', 'Docs']);
  });
});

it('drops a memory read that lands after switching to another account', async () => {
  saveOrcaWorkerCreationPrefs('user-1', { ...defaultOrcaWorkerCreationPrefs(), lastAgent: 'pi', workerPermissionMode: 'auto' });
  resetOrcaWorkerCreationPrefsMemory();
  const maker = fakeMaker();
  function ScopedProbe({ scope }: { scope: string }) {
    latest = useOrcaWorkerForm({ maker, prefsScope: scope, active: false, setSheetOpen: () => undefined });
    return null;
  }
  act(() => root.render(<ScopedProbe scope="user-1" />));
  act(() => { latest!.reset(); });
  act(() => root.render(<ScopedProbe scope="user-2" />));
  await act(async () => { await flush(); });
  expect(latest!.form.agent).toBe('codex');
  expect(latest!.form.permissionMode).toBe('bypassPermissions');
});

it('moves off an unavailable Agent even after unrelated edits, keeping those edits', async () => {
  let resolveAgents: (agents: string[]) => void = () => undefined;
  const maker = {
    ...fakeMaker(),
    listAvailableAgents: vi.fn(() => new Promise<string[]>((resolve) => { resolveAgents = resolve; })),
  } as unknown as MobileMakerTransport;
  function ActiveProbe() {
    latest = useOrcaWorkerForm({ maker, prefsScope: 'user-1', active: true, setSheetOpen: () => undefined });
    return null;
  }
  await act(async () => root.render(<ActiveProbe />));
  act(() => { latest!.reset(); });
  act(() => { latest!.patch({ role: 'reviewer', initialTask: 'check tests' }); });
  await act(async () => { resolveAgents(['claude-code']); await flush(); });
  expect(latest!.form.agent).toBe('claude-code');
  expect(latest!.form.role).toBe('reviewer');
  expect(latest!.form.initialTask).toBe('check tests');
});

it('rereads Agents and model capabilities on an open form after reconnecting', async () => {
  saveOrcaWorkerCreationPrefs('user-1', {
    ...defaultOrcaWorkerCreationPrefs(),
    agents: { ...defaultOrcaWorkerCreationPrefs().agents, codex: { model: 'retired', effort: 'high', fast: false } },
  });
  const base = fakeMaker();
  let online = false;
  const maker = {
    orca: oldComputer(),
    listAvailableAgents: vi.fn(async () => {
      if (!online) throw new Error('[DEVICE_OFFLINE] offline');
      return base.listAvailableAgents();
    }),
    getCapabilities: vi.fn(async (agent: string) => {
      if (!online) throw new Error('[DEVICE_OFFLINE] offline');
      return base.getCapabilities(agent as never);
    }),
  } as unknown as MobileMakerTransport;
  function EpochProbe({ epoch }: { epoch: number }) {
    latest = useOrcaWorkerForm({ maker, prefsScope: 'user-1', active: true, setSheetOpen: () => undefined, connectionEpoch: epoch });
    return null;
  }
  await act(async () => root.render(<EpochProbe epoch={1} />));
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.model?.id).toBe('retired');
  online = true;
  await act(async () => { root.render(<EpochProbe epoch={2} />); await flush(); });
  expect(latest!.form.model).toBeNull();
});

it('still restores remembered choices when the Agent list lands before the memory read', async () => {
  const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
  saveOrcaWorkerCreationPrefs('user-1', { ...defaultOrcaWorkerCreationPrefs(), workerPermissionMode: 'auto' });
  resetOrcaWorkerCreationPrefsMemory();
  const releases: Array<() => void> = [];
  vi.mocked(AsyncStorage.getItem).mockImplementation((key: string) => new Promise((resolve) => {
    releases.push(() => resolve(storage.get(key) ?? null));
  }));
  const base = fakeMaker();
  let releaseAgents: () => void = () => undefined;
  const maker = {
    ...base,
    listAvailableAgents: vi.fn(() => new Promise<string[]>((resolve) => {
      releaseAgents = () => resolve(['claude-code', 'codex', 'pi']);
    })),
  } as unknown as MobileMakerTransport;
  try {
    function ActiveProbe() {
      latest = useOrcaWorkerForm({ maker, prefsScope: 'user-1', active: true, setSheetOpen: () => undefined });
      return null;
    }
    await act(async () => root.render(<ActiveProbe />));
    act(() => { latest!.reset(); });
    await act(async () => { releaseAgents(); await flush(); });
    expect(latest!.form.permissionMode).toBe('bypassPermissions');
    await act(async () => { for (const release of releases) release(); await flush(); });
    expect(latest!.form.permissionMode).toBe('auto');
  } finally {
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => storage.get(key) ?? null);
  }
});

it('treats a timed-out Worker archive as unconfirmed when the recheck still lists it, and rolls back', async () => {
  const { Alert } = await import('react-native');
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  const { remoteSessionStore, sessionPendingWrites } = await import('@/session/remoteSessionStore');
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [workerRow('s-1')]);
  const reseeds = vi.fn();
  const unregister = remoteSessionStore.registerReseedHandler('dev-1', reseeds);
  let collab: ReturnType<typeof useSessionOrcaCollab> | null = null;
  const listWorkers = vi.fn(async () => [{ id: 'w-1', sessionId: 's-1', role: 'developer', status: 'idle' }]);
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(),
      listWorkers,
      getCollaborationSettings: vi.fn(async () => ({})),
      getTeamByWorkerSession: vi.fn(async () => null),
      archiveWorker: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }),
    },
  } as unknown as MobileMakerTransport;
  function Host() {
    collab = useSessionOrcaCollab({
      maker, deviceId: 'dev-1', sessionId: 'lead-1', prefsScope: 'user-1', enabled: true,
      session: { id: 'lead-1', orcaRole: 'lead', workspaceKind: 'project', workingDir: '/repo', agentKind: 'codex' } as never,
      sheetView: null, sheetOpen: false, setSheetView: () => undefined, setSheetOpen: () => undefined, openSession: () => undefined,
    });
    return null;
  }
  try {
    await act(async () => { root.render(<Host />); await flush(); });
    const loads = listWorkers.mock.calls.length;
    const worker = collab!.team.workers[0]!;
    act(() => collab!.confirmArchive(worker));
    const confirm = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!.find((button) => button.style === 'destructive')!;
    await act(async () => { confirm.onPress?.(); await flush(); await flush(); });
    expect(collab!.error).toMatch(/timed out|超时|confirm/i);
    expect(listWorkers.mock.calls.length).toBeGreaterThan(loads);
    expect(remoteSessionStore.getSessions().map((item) => item.id)).toEqual(['s-1']);
    expect(collab!.team.workers.map((item) => item.workerId)).toEqual(['w-1']);
    expect(sessionPendingWrites.pendingFields('s-1')).toEqual([]);
    expect(reseeds).toHaveBeenCalled();
  } finally {
    unregister();
    remoteSessionStore.clear();
  }
});

it('restores the remembered Agent after a device switch instead of the previous computer fallback', async () => {
  saveOrcaWorkerCreationPrefs('user-1', { ...defaultOrcaWorkerCreationPrefs(), lastAgent: 'claude-code' });
  const codexOnly = { ...fakeMaker(), listAvailableAgents: vi.fn(async () => ['codex']) } as unknown as MobileMakerTransport;
  let releaseB: () => void = () => undefined;
  const both = {
    ...fakeMaker(),
    listAvailableAgents: vi.fn(() => new Promise<string[]>((resolve) => {
      releaseB = () => resolve(['claude-code', 'codex']);
    })),
  } as unknown as MobileMakerTransport;
  function DeviceProbe({ maker }: { maker: MobileMakerTransport }) {
    latest = useOrcaWorkerForm({ maker, prefsScope: 'user-1', active: true, setSheetOpen: () => undefined });
    return null;
  }
  await act(async () => root.render(<DeviceProbe maker={codexOnly} />));
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.agent).toBe('codex');
  await act(async () => root.render(<DeviceProbe maker={both} />));
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.agents).toEqual(['claude-code', 'codex', 'pi']);
  await act(async () => { releaseB(); await flush(); });
  expect(latest!.form.agent).toBe('claude-code');
});

it('lets a Worker task archive itself back to the Lead', async () => {
  const { Alert } = await import('react-native');
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  let collab: ReturnType<typeof useSessionOrcaCollab> | null = null;
  const archiveWorker = vi.fn(async () => ({}));
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(),
      listWorkers: vi.fn(async () => [{ id: 'w-1', sessionId: 'worker-1', role: 'tester', focused: false }]),
      getCollaborationSettings: vi.fn(async () => ({})),
      getTeamByWorkerSession: vi.fn(async () => ({ leadSessionId: 'lead-1' })),
      archiveWorker,
    },
  } as unknown as MobileMakerTransport;
  const openSession = vi.fn();
  function Host() {
    collab = useSessionOrcaCollab({
      maker, deviceId: 'dev-1', sessionId: 'worker-1', prefsScope: 'user-1', enabled: true,
      session: { id: 'worker-1', orcaRole: 'worker', workspaceKind: 'project', workingDir: '/repo', agentKind: 'pi' } as never,
      sheetView: null, sheetOpen: false, setSheetView: () => undefined, setSheetOpen: () => undefined, openSession,
    });
    return null;
  }
  await act(async () => { root.render(<Host />); await flush(); });
  await act(async () => { await flush(); });
  expect(collab!.workerLeadSessionId).toBe('lead-1');
  expect(collab!.workerSelf?.workerId).toBe('w-1');
  const closeMenu = vi.fn();
  act(() => collab!.confirmArchiveSelf(closeMenu));
  expect(closeMenu).not.toHaveBeenCalled();
  const confirm = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!.find((button) => button.style === 'destructive')!;
  await act(async () => { confirm.onPress?.(); await flush(); });
  expect(closeMenu).toHaveBeenCalledTimes(1);
  expect(archiveWorker).toHaveBeenCalledWith('lead-1', 'w-1');
  expect(openSession).toHaveBeenCalledWith('lead-1');
});

it('offers the Agent capability models as a flat fallback for computers without the provider catalog', async () => {
  await act(async () => root.render(<Probe maker={fakeMaker()} />));
  await act(async () => { latest!.reset(); await flush(); });
  const options = latest!.modelPicker.flatModelOptions;
  expect(options.map((option) => option.id)).toEqual(['codex/gpt-5.5', 'claude-opus-4-7']);
  await act(async () => { latest!.modelPicker.selectFlatModel(options[1]!); await flush(); });
  expect(latest!.form.model).toMatchObject({ id: 'claude-opus-4-7', providerId: null });
});

it('returns to the Lead when a timed-out self-archive is confirmed by a recheck', async () => {
  const { Alert } = await import('react-native');
  const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
  let collab: ReturnType<typeof useSessionOrcaCollab> | null = null;
  let archived = false;
  const maker = {
    ...fakeMaker(),
    orca: { ...oldComputer(),
      listWorkers: vi.fn(async () => (archived ? [] : [{ id: 'w-1', sessionId: 'worker-1', role: 'tester' }])),
      getCollaborationSettings: vi.fn(async () => ({})),
      getTeamByWorkerSession: vi.fn(async () => ({ leadSessionId: 'lead-1' })),
      archiveWorker: vi.fn(async () => { archived = true; throw new Error('[INVOKE_TIMEOUT] timed out'); }),
    },
  } as unknown as MobileMakerTransport;
  const openSession = vi.fn();
  function Host() {
    collab = useSessionOrcaCollab({
      maker, deviceId: 'dev-1', sessionId: 'worker-1', prefsScope: 'user-1', enabled: true,
      session: { id: 'worker-1', orcaRole: 'worker', workspaceKind: 'project', workingDir: '/repo', agentKind: 'pi' } as never,
      sheetView: null, sheetOpen: false, setSheetView: () => undefined, setSheetOpen: () => undefined, openSession,
    });
    return null;
  }
  await act(async () => { root.render(<Host />); await flush(); });
  await act(async () => { await flush(); });
  act(() => collab!.confirmArchiveSelf());
  const confirm = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!.find((button) => button.style === 'destructive')!;
  await act(async () => { confirm.onPress?.(); await flush(); await flush(); });
  expect(openSession).toHaveBeenCalledWith('lead-1');
});

it('does not let a late capability response from the previous computer fill the flat model list', async () => {
  let releaseA: () => void = () => undefined;
  const makerA = {
    ...fakeMaker(),
    getCapabilities: vi.fn(() => new Promise((resolve) => {
      releaseA = () => resolve({ hasFastMode: true, availableModels: [model('a-only-model')] });
    })),
  } as unknown as MobileMakerTransport;
  const makerB = {
    ...fakeMaker(),
    getCapabilities: vi.fn(async () => ({ hasFastMode: true, availableModels: [model('b-model')] })),
  } as unknown as MobileMakerTransport;
  function DeviceProbe({ maker }: { maker: MobileMakerTransport }) {
    latest = useOrcaWorkerForm({ maker, prefsScope: 'user-1', active: false, setSheetOpen: () => undefined });
    return null;
  }
  await act(async () => root.render(<DeviceProbe maker={makerA} />));
  act(() => { latest!.reset(); });
  await act(async () => root.render(<DeviceProbe maker={makerB} />));
  await act(async () => { latest!.reset(); await flush(); });
  await act(async () => { releaseA(); await flush(); });
  expect(latest!.modelPicker.flatModelOptions.map((option) => option.id)).toEqual(['b-model']);
});

describe('optimistic Worker archive', () => {
  type Deferred = { promise: Promise<unknown>; resolve(value?: unknown): void; reject(error: unknown): void };
  const deferred = (): Deferred => {
    let resolve!: (value?: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  async function mountCollab(params: {
    sessionId: string;
    role: 'lead' | 'worker';
    listWorkers: ReturnType<typeof vi.fn>;
    archiveWorker: ReturnType<typeof vi.fn>;
    openSession?: ReturnType<typeof vi.fn>;
  }) {
    const { useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
    const ref: { current: ReturnType<typeof useSessionOrcaCollab> | null } = { current: null };
    const maker = {
      ...fakeMaker(),
      orca: { ...oldComputer(),
        listWorkers: params.listWorkers,
        getCollaborationSettings: vi.fn(async () => ({})),
        getTeamByWorkerSession: vi.fn(async () => ({ leadSessionId: 'lead-1' })),
        archiveWorker: params.archiveWorker,
      },
    } as unknown as MobileMakerTransport;
    function Host() {
      ref.current = useSessionOrcaCollab({
        maker, deviceId: 'dev-1', sessionId: params.sessionId, prefsScope: 'user-1', enabled: true,
        session: { id: params.sessionId, orcaRole: params.role, workspaceKind: 'project', workingDir: '/repo', agentKind: 'codex' } as never,
        sheetView: null, sheetOpen: false, setSheetView: () => undefined, setSheetOpen: () => undefined,
        openSession: params.openSession ?? vi.fn(),
      });
      return null;
    }
    await act(async () => { root.render(<Host />); await flush(); });
    await act(async () => { await flush(); });
    return ref;
  }

  async function confirmLatestAlert() {
    const { Alert } = await import('react-native');
    const confirm = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!.find((button) => button.style === 'destructive')!;
    await act(async () => { confirm.onPress?.(); await flush(); });
  }

  it('removes the Worker from the panel and the store at once, and keeps it gone until the host confirms', async () => {
    const { Alert } = await import('react-native');
    const { remoteSessionStore, sessionPendingWrites } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('dev-old', 'Old Mac', [workerRow('s-1'), workerRow('s-2')]);
    let hostArchived = false;
    const listWorkers = vi.fn(async () => [
      ...(hostArchived ? [] : [{ id: 'w-1', sessionId: 's-1', role: 'developer', status: 'idle' }]),
      { id: 'w-2', sessionId: 's-2', role: 'tester', status: 'idle' },
    ]);
    const rpc = deferred();
    const archiveWorker = vi.fn(() => rpc.promise);
    const collab = await mountCollab({ sessionId: 'lead-1', role: 'lead', listWorkers, archiveWorker });
    const reseeds = vi.fn();
    const unregister = remoteSessionStore.registerReseedHandler('dev-old', reseeds);
    try {
      act(() => collab.current!.confirmArchive(collab.current!.team.workers[0]!));
      await confirmLatestAlert();
      expect(archiveWorker).toHaveBeenCalledWith('lead-1', 'w-1');
      expect(collab.current!.busy).toBe(false);
      expect(collab.current!.team.workers.map((worker) => worker.workerId)).toEqual(['w-2']);
      expect(remoteSessionStore.getSessions().map((item) => item.id)).toEqual(['s-2']);
      expect(sessionPendingWrites.pendingFields('s-1')).toEqual(['status']);

      remoteSessionStore.setDeviceSessions('dev-old', 'Old Mac', [workerRow('s-1'), workerRow('s-2')]);
      remoteSessionStore.upsertDeviceSession('dev-old', 'Old Mac', workerRow('s-1'));
      await act(async () => { await collab.current!.team.refresh(); });
      expect(remoteSessionStore.getSessions().map((item) => item.id)).toEqual(['s-2']);
      expect(collab.current!.team.workers.map((worker) => worker.workerId)).toEqual(['w-2']);

      hostArchived = true;
      await act(async () => { rpc.resolve({ ok: true }); await flush(); await flush(); });
      expect(collab.current!.error).toBeNull();
      expect(sessionPendingWrites.pendingFields('s-1')).toEqual([]);
      expect(collab.current!.team.workers.map((worker) => worker.workerId)).toEqual(['w-2']);
      expect(remoteSessionStore.getSessions().map((item) => item.id)).toEqual(['s-2']);
      expect(reseeds).toHaveBeenCalled();
    } finally {
      unregister();
      remoteSessionStore.clear();
    }
  });

  it('settles a timed-out panel archive as success when the recheck no longer lists the Worker', async () => {
    const { Alert } = await import('react-native');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [workerRow('s-1')]);
    let hostArchived = false;
    const listWorkers = vi.fn(async () => (hostArchived ? [] : [{ id: 'w-1', sessionId: 's-1', role: 'developer' }]));
    const archiveWorker = vi.fn(async () => { hostArchived = true; throw new Error('[INVOKE_TIMEOUT] timed out'); });
    const collab = await mountCollab({ sessionId: 'lead-1', role: 'lead', listWorkers, archiveWorker });
    try {
      act(() => collab.current!.confirmArchive(collab.current!.team.workers[0]!));
      await confirmLatestAlert();
      await act(async () => { await flush(); });
      expect(collab.current!.error).toBeNull();
      expect(collab.current!.team.workers).toEqual([]);
      expect(remoteSessionStore.getSessions()).toEqual([]);
    } finally {
      remoteSessionStore.clear();
    }
  });

  it('returns a self-archiving Worker to the Lead before the host replies', async () => {
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [workerRow('worker-1')]);
    const rpc = deferred();
    const archiveWorker = vi.fn(() => rpc.promise);
    const openSession = vi.fn();
    const listWorkers = vi.fn(async () => [{ id: 'w-1', sessionId: 'worker-1', role: 'tester' }]);
    const collab = await mountCollab({ sessionId: 'worker-1', role: 'worker', listWorkers, archiveWorker, openSession });
    try {
      expect(collab.current!.workerSelf?.workerId).toBe('w-1');
      const closeMenu = vi.fn();
      act(() => collab.current!.confirmArchiveSelf(closeMenu));
      await confirmLatestAlert();
      expect(closeMenu).toHaveBeenCalledTimes(1);
      expect(openSession).toHaveBeenCalledWith('lead-1');
      expect(remoteSessionStore.getSessions()).toEqual([]);
      await act(async () => { rpc.resolve({ ok: true }); await flush(); });
      expect(remoteSessionStore.getSessions()).toEqual([]);
    } finally {
      remoteSessionStore.clear();
    }
  });

  it('rolls a failed self-archive back into the same shard and tells the user', async () => {
    const { Alert } = await import('react-native');
    const { remoteSessionStore, sessionPendingWrites } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [workerRow('worker-1')]);
    const reseeds = vi.fn();
    const unregister = remoteSessionStore.registerReseedHandler('dev-1', reseeds);
    const rpc = deferred();
    const openSession = vi.fn();
    const listWorkers = vi.fn(async () => [{ id: 'w-1', sessionId: 'worker-1', role: 'tester' }]);
    const collab = await mountCollab({
      sessionId: 'worker-1', role: 'worker', listWorkers, archiveWorker: vi.fn(() => rpc.promise), openSession,
    });
    try {
      act(() => collab.current!.confirmArchiveSelf());
      await confirmLatestAlert();
      expect(openSession).toHaveBeenCalledWith('lead-1');
      vi.mocked(Alert.alert).mockClear();
      await act(async () => { rpc.reject(new Error('[WORKER_NOT_FOUND] gone')); await flush(); await flush(); });
      expect(remoteSessionStore.getSessions().map((item) => item.id)).toEqual(['worker-1']);
      expect(remoteSessionStore.getSessionDeviceId('worker-1')).toBe('dev-1');
      expect(collab.current!.workerSelf?.workerId).toBe('w-1');
      expect(sessionPendingWrites.pendingFields('worker-1')).toEqual([]);
      expect(reseeds).toHaveBeenCalled();
      expect(Alert.alert).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
      remoteSessionStore.clear();
    }
  });

  it('leaves the row to a newer write when the archive was superseded before it failed', async () => {
    const { remoteSessionStore, sessionMetaWriteGuard } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [workerRow('worker-1')]);
    const reseeds = vi.fn();
    const unregister = remoteSessionStore.registerReseedHandler('dev-1', reseeds);
    const rpc = deferred();
    const listWorkers = vi.fn(async () => [{ id: 'w-1', sessionId: 'worker-1', role: 'tester' }]);
    const collab = await mountCollab({
      sessionId: 'worker-1', role: 'worker', listWorkers, archiveWorker: vi.fn(() => rpc.promise),
    });
    try {
      act(() => collab.current!.confirmArchiveSelf());
      await confirmLatestAlert();
      sessionMetaWriteGuard.begin('worker-1', ['status', 'title', 'pinnedAt']);
      await act(async () => { rpc.reject(new Error('[INTERNAL] failed')); await flush(); await flush(); });
      expect(remoteSessionStore.getSessions()).toEqual([]);
      expect(reseeds).toHaveBeenCalled();
    } finally {
      unregister();
      remoteSessionStore.clear();
    }
  });
});

it('applies Full access immediately without opening an alert', async () => {
  const { Alert } = await import('react-native');
  await act(async () => { root.render(<Probe maker={fakeMaker()} />); await flush(); });
  await act(async () => { latest!.changePermission('auto'); });
  vi.mocked(Alert.alert).mockClear();
  await act(async () => { latest!.changePermission('bypassPermissions'); });
  expect(latest!.form.permissionMode).toBe('bypassPermissions');
  expect(Alert.alert).not.toHaveBeenCalled();
});

it('switches back to a built-in agent and clears the plugin model when choosing a model group', async () => {
  const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
  const { clearPluginEngineCache } = await import('@/session/pluginEngines');
  const { resetHostModelGroupsCacheForTests } = await import('@/session/hostModelGroups');
  setMobileAuthOwner('orca-acp-group-owner');
  clearPluginEngineCache();
  resetHostModelGroupsCacheForTests();
  try {
    const maker = {
      ...fakeMaker(),
      listPluginEngines: vi.fn(async () => [{
        key: 'dsh:dsh',
        providerId: 'acp-plugin:dsh:dsh',
        name: 'DeepSeek Harness',
        availability: { state: 'available' },
        models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['high'] }],
        permissionModes: [{ id: 'default', displayName: 'Default' }],
        defaultPermissionMode: 'default',
      }]),
      refreshPluginEngines: vi.fn(async () => undefined),
      listModelGroups: vi.fn(async () => ({
        routes: [{
          id: 'smart',
          name: 'Smart Route',
          strategy: 'order',
          candidates: [{ agentKind: 'codex', model: 'codex/gpt-5.5', providerId: 'openai' }],
        }],
      })),
    } as unknown as MobileMakerTransport;
    function Host() {
      latest = useOrcaWorkerForm({
        maker,
        taskHostDeviceId: 'host-acp-group',
        prefsScope: 'user-1',
        active: true,
        modelGroupSelectable: true,
        setSheetOpen: () => undefined,
      });
      return null;
    }
    await act(async () => { root.render(<Host />); await flush(); });
    await act(async () => { latest!.modelPicker.openPicker(); await flush(); });
    expect(latest!.modelPicker.pluginEngines?.engines).toHaveLength(1);
    expect(latest!.modelPicker.modelGroups?.rows).toHaveLength(1);

    await act(async () => {
      latest!.modelPicker.pluginEngines!.onSelect({
        providerId: 'acp-plugin:dsh:dsh',
        modelId: 'deepseek-v4',
        effort: 'high',
      });
      await flush();
    });
    expect(latest!.form.agent).toBe('acp');
    expect(latest!.form.model).toMatchObject({ id: 'deepseek-v4', providerId: 'acp-plugin:dsh:dsh' });
    expect(latest!.valid).toBe(true);

    await act(async () => {
      latest!.modelPicker.modelGroups!.onSelect('smart');
      await flush();
    });
    expect(latest!.form.agent).toBe('claude-code');
    expect(latest!.form.model).toBeNull();
    expect(latest!.form.modelGroup).toEqual({ id: 'smart', name: 'Smart Route' });
    expect(latest!.valid).toBe(true);
  } finally {
    clearPluginEngineCache();
    resetHostModelGroupsCacheForTests();
    setMobileAuthOwner(null);
  }
});

it('creates a Worker with the selected shared plugin even when the Lead uses another computer', async () => {
  const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
  const { clearPluginEngineCache } = await import('@/session/pluginEngines');
  const { createOrcaWorker } = await import('@/session/orcaTeam');
  const providerId = 'acp-plugin:dsh:dsh';
  const deviceId = 'share:worker-engine';
  const createWorker = vi.fn(async () => ({ ok: true, workerSessionId: 'worker' }));
  const maker = {
    ...fakeMaker(),
    getCapabilities: async () => ({ supportsOrcaWorkerAgentDevice: true, supportsOrcaWorkerPermissionMode: true }),
    orca: { ...oldComputer(), createWorker },
    listPluginEngines: async () => [],
  } as unknown as MobileMakerTransport;
  catalogInvoke.mockImplementation(async (host, channel, [request]) => {
    expect(host).toBe('task-pc');
    expect(channel).toBe('maker:model-catalog:read');
    if (request.op === 'locations') return { locations: [{ agentDeviceId: deviceId, name: 'Shared DSH',
      favoriteSource: { shareId: 'worker-engine', memberId: 'alice', providerId, owner: { region: 'global' } } }] };
    expect(request.agentDeviceId).toBe(deviceId);
    return [{ key: 'dsh:dsh', providerId, name: 'Shared DSH', availability: { state: 'available' },
      remoteUse: { supported: true, enabled: true }, models: [{ id: 'deepseek', displayName: 'DeepSeek' }] }];
  });
  setMobileAuthOwner('orca-share-owner');
  try {
    await act(async () => { root.render(<LocationProbe maker={maker} lead="lead-pc" host="task-pc" selectable />); });
    await act(async () => { latest!.reset(); });
    expect(latest!.form.agentDeviceId).toBe('lead-pc');
    await act(async () => { latest!.modelPicker.openPicker(); });
    expect(latest!.modelPicker.pluginEngines?.engines).toEqual([expect.objectContaining({ providerId, deviceId })]);
    await act(async () => { latest!.modelPicker.pluginEngines!.onOpen(); });
    expect(catalogInvoke.mock.calls.map(([, , [request]]) => request.op)).toEqual(['locations', 'read', 'locations', 'read']);
    act(() => { latest!.modelPicker.pluginEngines!.onSelect({ providerId, deviceId, modelId: 'deepseek' }); });
    act(() => { latest!.modelPicker.close(); });
    await act(async () => { latest!.modelPicker.openPicker(); });
    expect(latest!.modelPicker.pluginEngines?.active).toMatchObject({ providerId, deviceId, modelId: 'deepseek' });
    expect(buildOrcaEnableOptions(latest!.submission)).toMatchObject({ workerAgent: 'acp', providerId, agentDeviceId: deviceId });
    await createOrcaWorker(maker, 'lead', latest!.submission, []);
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ agent: 'acp', providerId, model: 'deepseek', agentDeviceId: deviceId }));
  } finally {
    act(() => { clearPluginEngineCache(); setMobileAuthOwner(null); });
    catalogInvoke.mockReset();
  }
});

it.each([true, false])('does not submit implicit Full access to a remote host (inherits Lead: %s)', async (followsLeadPermissionDefault) => {
  const applyWorkerRoles = vi.fn(async () => ({ ok: true }));
  const createWorker = vi.fn(async () => ({ ok: true, workerSessionId: 'w-follow-default' }));
  const maker = {
    ...fakeMaker(),
    getCapabilities: vi.fn(async (agent: string) => ({
      hasFastMode: true,
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerModelGroup: true,
      availableModels: agent === 'pi' ? [model('pi-model')] : [model('codex/gpt-5.5'), model('claude-opus-4-7')],
    })),
    orca: {
      ...oldComputer(),
      createWorker,
      getWorkerRoles: async () => ({
        roles: [
          { role: 'review', permission: 'auto' },
          { role: 'developer', permission: 'auto' },
        ],
        defaults: {
          agent: 'codex',
          permission: 'auto',
          agents: {
            codex: { model: 'codex/gpt-5.5', effort: 'high', fast: false, providerId: null },
            'claude-code': { model: 'claude-opus-4-7', effort: 'high', fast: false, providerId: null },
            pi: { model: 'pi-model', effort: 'high', fast: false, providerId: null },
          },
        },
      }),
      applyWorkerRoles,
      workerPermissionPreference: async () => ({
        defaultMode: 'bypassPermissions', override: 'auto',
        ...(followsLeadPermissionDefault ? { followsLeadPermissionDefault: true } : {}),
      }),
    },
  } as unknown as MobileMakerTransport;

  function Host() {
    latest = useOrcaWorkerForm({
      maker,
      taskHostDeviceId: 'pc-1',
      prefsScope: 'user-1',
      active: true,
      leadPermissionMode: 'bypassPermissions',
      setSheetOpen: () => undefined,
    });
    return null;
  }

  await act(async () => { root.render(<Host />); await flush(); });
  const expectedMode = followsLeadPermissionDefault ? 'bypassPermissions' : 'auto';
  expect(latest!.form.permissionMode).toBe(expectedMode);
  expect(latest!.form.followPermissionDefault).toBe(followsLeadPermissionDefault);

  act(() => { latest!.selectRole('developer'); });
  expect(latest!.form.permissionMode).toBe(expectedMode);
  if (!followsLeadPermissionDefault) {
    expect(buildOrcaEnableOptions(latest!.submission)).toMatchObject({ workerPermissionMode: 'auto' });
    expect(buildOrcaEnableOptions(latest!.submission)).not.toHaveProperty('followsWorkerPermissionDefault');
    return;
  }
  expect(buildOrcaEnableOptions(latest!.submission)).not.toHaveProperty('workerPermissionMode');
  expect(buildOrcaEnableOptions(latest!.submission)).toMatchObject({ followsWorkerPermissionDefault: true });

  const { createOrcaWorker } = await import('@/session/orcaTeam');
  await act(async () => { await createOrcaWorker(maker, 'lead-1', latest!.submission, []); });
  expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ followsWorkerPermissionDefault: true }));
  expect(createWorker).toHaveBeenLastCalledWith(expect.not.objectContaining({ workerPermissionMode: expect.anything() }));

  await act(async () => { latest!.remember(latest!.submission); await flush(); });
  expect(applyWorkerRoles).toHaveBeenCalledWith(expect.not.objectContaining({ permission: expect.anything() }));

  act(() => { latest!.changePermission('auto'); });
  expect(latest!.form.permissionMode).toBe('auto');
  expect(buildOrcaEnableOptions(latest!.submission)).toMatchObject({ workerPermissionMode: 'auto' });
  expect(buildOrcaEnableOptions(latest!.submission)).not.toHaveProperty('followsWorkerPermissionDefault');
});

it('exposes sourceRoutesPayload and attaches merged source routes for Orca Worker creation', async () => {
  const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
  const { resetHostModelGroupsCacheForTests } = await import('@/session/hostModelGroups');
  const { createOrcaWorker } = await import('@/session/orcaTeam');
  const createWorker = vi.fn(async () => ({ ok: true, workerSessionId: 'worker-sroute' }));
  const maker = {
    ...fakeMaker(),
    getCapabilities: async () => ({ supportsOrcaWorkerModelGroup: true, supportsOrcaWorkerPermissionMode: true }),
    orca: { ...oldComputer(), createWorker },
    listPluginEngines: async () => [],
    listModelGroups: vi.fn(async () => ({
      routes: [],
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai' }] }],
      expandedRoutes: [{
        id: 'auto:openai:gpt-6',
        name: 'GPT-6',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }],
      }],
    })),
  } as unknown as MobileMakerTransport;
  setMobileAuthOwner('orca-sroute-owner');
  resetHostModelGroupsCacheForTests();
  try {
    function ModelGroupProbe() {
      latest = useOrcaWorkerForm({
        maker,
        prefsScope: null,
        taskHostDeviceId: 'task-pc',
        active: true,
        setSheetOpen: () => undefined,
        modelGroupSelectable: true,
      });
      return null;
    }
    await act(async () => { root.render(<ModelGroupProbe />); await flush(); });
    await act(async () => { latest!.modelPicker.openPicker(); await flush(); });
    expect(latest!.modelPicker.modelGroups?.sourceRoutesPayload?.sourceRoutes).toHaveLength(1);
    act(() => {
      latest!.modelPicker.select({ agent: 'codex', modelId: 'gpt-6', providerId: 'openai', effort: 'high', fast: false });
      latest!.modelPicker.modelGroups!.onAttach!('auto:openai:gpt-6');
    });
    expect(latest!.form.modelGroup).toEqual({ id: 'auto:openai:gpt-6', name: 'GPT-6' });
    expect(latest!.valid).toBe(true);
    await createOrcaWorker(maker, 'lead', latest!.submission, []);
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ modelGroup: 'auto:openai:gpt-6' }));
  } finally {
    resetHostModelGroupsCacheForTests();
    act(() => { setMobileAuthOwner(null); });
  }
});

it.each(['before', 'after'])('revalidates the ordinary model when the old response arrives %s leaving a buddy', async timing => {
  const { createOrcaWorker } = await import('@/session/orcaTeam');
  const defaults = defaultOrcaWorkerCreationPrefs();
  saveOrcaWorkerCreationPrefs('user-1', {
    ...defaults, lastAgent: 'claude-code',
    agents: { ...defaults.agents, pi: { ...defaults.agents.pi, model: 'retired' } },
  });
  const createWorker = vi.fn(async (_input: unknown) => ({ workerSessionId: 'worker' }));
  const maker = { ...fakeMaker(), orca: { ...oldComputer(), createWorker } } as unknown as MobileMakerTransport;
  await act(async () => root.render(<Probe maker={maker} />));
  await act(async () => { latest!.reset(); await flush(); });
  const first = Promise.withResolvers<unknown>();
  vi.mocked(maker.getCapabilities).mockReturnValueOnce(first.promise)
    .mockResolvedValue({ availableModels: [model('pi-model')], supportsOrcaWorkerPermissionMode: true });
  await act(async () => latest!.changeAgent('pi'));
  expect(latest!.form.model?.id).toBe('retired');
  await act(async () => latest!.selectCompanion('buddy'));
  const finish = async () => {
    first.resolve({ availableModels: [model('retired')] });
    await flush();
  };
  if (timing === 'before') await act(finish);
  expect(latest!.submission).toMatchObject({ botId: 'buddy', model: null });
  await act(async () => latest!.selectCompanion('other'));
  await act(async () => latest!.selectCompanion(undefined));
  if (timing === 'after') await act(finish);
  expect(latest!.submission).toMatchObject({ agent: 'pi', model: null });
  expect(latest!.modelPicker.flatModelOptions.map(option => option.id)).toEqual(['pi-model']);
  await createOrcaWorker(maker, 'lead', latest!.submission, []);
  expect(createWorker.mock.calls[0]?.[0]).toMatchObject({ agent: 'pi' });
  expect(createWorker.mock.calls[0]?.[0]).not.toHaveProperty('model');
});

it.each(['before', 'after'])('uses the available engines when their list arrives %s leaving a buddy', async timing => {
  const agents = Promise.withResolvers<'codex'[]>();
  const maker = fakeMaker();
  vi.mocked(maker.listAvailableAgents).mockReturnValue(agents.promise);
  await act(async () => root.render(<ExecutionProbe maker={maker} target={() => maker} enabled={false} />));
  await act(async () => { latest!.reset(); await flush(); });
  await act(async () => latest!.changeAgent('pi'));
  await act(async () => latest!.selectCompanion('buddy'));
  const finish = async () => { agents.resolve(['codex']); await flush(); };
  if (timing === 'before') await act(finish);
  expect(latest!.submission).toMatchObject({ botId: 'buddy', model: null });
  await act(async () => latest!.selectCompanion(undefined));
  if (timing === 'after') await act(finish);
  expect(latest!.submission.agent).toBe('codex');
  expect(maker.listAvailableAgents).toHaveBeenCalledTimes(1);
});

it('preserves a manually picked ordinary model outside the local catalog when leaving a buddy', async () => {
  const maker = fakeMaker();
  await act(async () => root.render(<Probe maker={maker} />));
  await act(async () => { latest!.reset(); await flush(); });
  await act(async () => latest!.changeAgent('codex'));
  await act(async () => latest!.selectCompanion('buddy'));
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(maker.getCapabilities).mockClear().mockReturnValueOnce(pending.promise);
  await act(async () => latest!.selectCompanion(undefined));
  expect(maker.getCapabilities).toHaveBeenLastCalledWith('codex');
  await act(async () => {
    await latest!.modelPicker.select({ agent: 'codex', modelId: 'picked', providerId: 'provider', effort: 'high', fast: false });
  });
  const picked = latest!.submission;
  await act(async () => pending.resolve({ availableModels: [model('other')] }));
  expect(latest!.submission).toEqual(picked);
  vi.mocked(maker.getCapabilities).mockClear();
  await act(async () => latest!.selectCompanion('buddy'));
  await act(async () => latest!.selectCompanion(undefined));
  expect(latest!.submission).toEqual(picked);
  expect(maker.getCapabilities).not.toHaveBeenCalled();
});

it.each([
  { kind: 'remote', route: { agentDeviceId: 'peer' } },
  { kind: 'plugin', route: { agent: 'acp' } },
  { kind: 'group', route: { modelGroup: { id: 'group', name: 'Group' }, model: null } },
] as const)('skips local model lookup for a $kind route when leaving a buddy', async ({ route }) => {
  const maker = fakeMaker();
  await act(async () => root.render(<Probe maker={maker} />));
  await act(async () => { latest!.restore({ ...latest!.form, ...route }); await flush(); });
  const ordinary = latest!.submission;
  vi.mocked(maker.getCapabilities).mockClear();
  await act(async () => latest!.selectCompanion('buddy'));
  await act(async () => latest!.selectCompanion(undefined));
  expect(latest!.submission).toEqual(ordinary);
  expect(maker.getCapabilities).not.toHaveBeenCalled();
});

it.each(['lead', 'manual'])('keeps the ordinary %s route after leaving a buddy and cancelling the picker', async source => {
  const maker = fakeMaker();
  const defaults = defaultOrcaWorkerCreationPrefs();
  saveOrcaWorkerCreationPrefs('user-1', {
    ...defaults, lastAgent: 'claude-code',
    agents: { ...defaults.agents, pi: { ...defaults.agents.pi, model: 'pi-model' } },
  });
  function WorkerForm() {
    const [active, setSheetOpen] = useState(true);
    latest = useOrcaWorkerForm({
      maker, prefsScope: 'user-1', active, setSheetOpen,
      leadModel: { agent: 'codex', model: 'codex/gpt-5.5', providerId: 'lead-provider' },
    });
    return null;
  }

  await act(async () => root.render(<WorkerForm />));
  await act(async () => { latest!.reset(); await flush(); });
  if (source === 'manual') await act(async () => latest!.changeAgent('pi'));
  const ordinary = latest!.submission;
  expect(ordinary).toMatchObject(source === 'lead'
    ? { agent: 'codex', model: { id: 'codex/gpt-5.5', providerId: 'lead-provider' } }
    : { agent: 'pi', model: { id: 'pi-model' } });
  await act(async () => latest!.selectCompanion('buddy'));
  await act(async () => latest!.selectCompanion('other'));
  await act(async () => latest!.selectCompanion(undefined));
  expect(latest!.submission).toEqual(ordinary);
  await act(async () => latest!.modelPicker.openPicker());
  await act(async () => { latest!.modelPicker.close(); latest!.modelPicker.closed(); });
  expect(maker.listAvailableAgents).toHaveBeenCalledTimes(2);
  expect(latest!.submission).toEqual(ordinary);
});

it('follows leadModel (built-in, plugin engine, or custom model group) when host has no saved Worker selection', async () => {
  const host = {
    ...fakeMaker(),
    listAvailableAgents: async () => ['codex', 'claude-code'],
    getCapabilities: async (agent: string) => ({
      availableModels: agent === 'claude-code'
        ? [{ id: 'claude-opus-5-5', efforts: ['high'], defaultEffort: 'high', supportsFastMode: false }]
        : [{ id: 'xai/grok-4.7', efforts: ['high'], defaultEffort: 'high', supportsFastMode: false }],
    }),
    orca: {
      ...oldComputer(),
      getWorkerRoles: async () => ({
        roles: [{ role: 'reviewer' }],
        defaults: {
          agent: 'codex',
          permission: 'bypassPermissions',
          agents: {
            codex: { model: 'xai/grok-4.7', effort: 'high', fast: false, providerId: null },
            'claude-code': { model: 'claude-opus-4-7', effort: 'high', fast: false, providerId: null },
            pi: { model: 'pi-model', effort: 'high', fast: false, providerId: null },
          },
        },
      }),
    },
  } as unknown as MobileMakerTransport;

  let leadModel: Parameters<typeof useOrcaWorkerForm>[0]['leadModel'] = {
    agent: 'claude-code',
    model: 'claude-opus-5-5',
    effort: 'high',
    fast: false,
    providerId: 'anthropic',
  };
  function LeadDefaultProbe() {
    latest = useOrcaWorkerForm({
      maker: host,
      prefsScope: 'acct-lead',
      taskHostDeviceId: 'task-pc',
      active: true,
      setSheetOpen: () => undefined,
      modelGroupSelectable: true,
      leadModel,
    });
    return null;
  }

  await act(async () => { root.render(<LeadDefaultProbe />); });
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.agent).toBe('claude-code');
  expect(latest!.form.model).toMatchObject({ id: 'claude-opus-5-5', providerId: 'anthropic' });

  leadModel = { agent: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:agy:agy', effort: 'high' };
  await act(async () => { root.render(<LeadDefaultProbe />); });
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.agent).toBe('acp');
  expect(latest!.form.model).toMatchObject({ id: 'gemini-4-neon', providerId: 'acp-plugin:agy:agy', effort: 'high' });

  leadModel = {
    agent: 'claude-code',
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    modelGroup: { id: 'route-aesthetic', name: '顶级审美', isSourceRoute: false },
  };
  await act(async () => { root.render(<LeadDefaultProbe />); });
  await act(async () => { latest!.reset(); await flush(); });
  expect(latest!.form.model).toBeNull();
  expect(latest!.form.modelGroup).toEqual({ id: 'route-aesthetic', name: '顶级审美' });
});

it.each([
  { leadDeviceId: 'peer-pc', selectable: true, deletedRoute: false, expectedAgent: 'pi', expectedDevice: 'peer-pc' },
  { leadDeviceId: 'peer-pc', selectable: false, deletedRoute: false, expectedAgent: 'pi', expectedDevice: undefined },
  { leadDeviceId: 'peer-pc', selectable: true, deletedRoute: true, expectedAgent: 'pi', expectedDevice: 'peer-pc' },
  { leadDeviceId: null, selectable: true, deletedRoute: false, expectedAgent: 'codex', expectedDevice: null },
] as const)('checks the Lead Agent against the correct computer ($leadDeviceId, location selectable: $selectable, deleted route: $deletedRoute)', async ({
  leadDeviceId, selectable, deletedRoute, expectedAgent, expectedDevice,
}) => {
  const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
  const { resetHostModelGroupsCacheForTests } = await import('@/session/hostModelGroups');
  const host = {
    ...fakeMaker(),
    listAvailableAgents: vi.fn(async () => ['codex']),
    getCapabilities: vi.fn(async () => ({ availableModels: [model('host-model')] })),
    orca: { ...oldComputer(), getWorkerRoles: async () => ({ roles: [{ role: 'reviewer' }] }) },
    listModelGroups: vi.fn(async () => ({ routes: [] })),
    listPluginEngines: vi.fn(async () => []),
  } as unknown as MobileMakerTransport;
  function LeadLocationProbe({ connectionEpoch }: { connectionEpoch: number }) {
    latest = useOrcaWorkerForm({
      maker: host,
      prefsScope: 'user-1',
      taskHostDeviceId: 'host-pc',
      active: true,
      setSheetOpen: () => undefined,
      connectionEpoch,
      leadAgentDeviceId: leadDeviceId,
      agentLocationSelectable: selectable,
      modelGroupSelectable: deletedRoute,
      leadModel: {
        agent: 'pi', model: 'peer-model', providerId: 'peer-provider', effort: 'high',
        modelGroup: deletedRoute ? { id: 'deleted-route' } : undefined,
      },
    });
    return null;
  }

  if (deletedRoute) setMobileAuthOwner('orca-lead-location');
  try {
    await act(async () => { root.render(<LeadLocationProbe connectionEpoch={0} />); await flush(); });
    await act(async () => { latest!.reset(); await flush(); });
    await act(async () => { root.render(<LeadLocationProbe connectionEpoch={1} />); await flush(); });
    expect(latest!.agents).toEqual(['codex']);
    expect(latest!.form.agent).toBe(expectedAgent);
    expect(latest!.form.agentDeviceId).toBe(expectedDevice);
    if (deletedRoute) expect(host.listModelGroups).toHaveBeenCalledTimes(1);
    if (expectedAgent === 'pi') {
      const options = buildOrcaEnableOptions(narrowOrcaWorkerProvider(latest!.submission, [], leadDeviceId));
      expect(options).toMatchObject({ workerAgent: 'pi', model: 'peer-model', providerId: 'peer-provider', effort: 'high' });
      expect(options).not.toHaveProperty('modelGroup');
      if (selectable) expect(options.agentDeviceId).toBe('peer-pc');
      else expect(options).not.toHaveProperty('agentDeviceId');
    }
  } finally {
    if (deletedRoute) {
      resetHostModelGroupsCacheForTests();
      act(() => { setMobileAuthOwner(null); });
    }
  }
});

it('remembers plugin engine (with merged source route) and custom model group on host and restores on reopen', async () => {
  const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
  const { resetHostModelGroupsCacheForTests } = await import('@/session/hostModelGroups');
  let hostState: {
    roles: Array<{ role: string; pluginEngine?: unknown; model?: unknown; modelGroup?: string }>;
    defaults: {
      agent: 'codex' | 'claude-code' | 'pi';
      permission: 'auto' | 'bypassPermissions';
      agents: Record<'codex' | 'claude-code' | 'pi', { model: string; effort: string; fast: boolean; providerId: null }>;
      pluginEngine?: unknown;
      model?: unknown;
      modelGroup?: string;
    };
  } = {
    roles: [{ role: 'reviewer' }],
    defaults: {
      agent: 'codex',
      permission: 'bypassPermissions',
      agents: {
        codex: { model: 'gpt-5.5', effort: 'high', fast: false, providerId: null },
        'claude-code': { model: 'claude-opus-4-7', effort: 'high', fast: false, providerId: null },
        pi: { model: 'pi-model', effort: 'high', fast: false, providerId: null },
      },
    },
  };
  const applyWorkerRoles = vi.fn(async (mutation: Record<string, unknown>) => {
    if (mutation.kind === 'remember' && typeof mutation.role === 'string') {
      const choice = mutation.choice as Record<string, unknown> | undefined;
      hostState = {
        roles: [
          {
            role: mutation.role,
            ...(mutation.pluginEngine ? { pluginEngine: mutation.pluginEngine } : {}),
            ...(mutation.model ? { model: mutation.model } : {}),
            ...(typeof mutation.modelGroup === 'string' ? { modelGroup: mutation.modelGroup } : {}),
          },
          ...hostState.roles.filter((item) => item.role !== mutation.role),
        ],
        defaults: {
          ...hostState.defaults,
          pluginEngine: choice?.pluginEngine ?? undefined,
          model: choice?.route ?? undefined,
          modelGroup: typeof choice?.modelGroup === 'string' ? choice.modelGroup : undefined,
        },
      };
    }
    return { ok: true };
  });
  const maker = {
    ...fakeMaker(),
    orca: {
      ...oldComputer(),
      getWorkerRoles: async () => hostState,
      applyWorkerRoles,
    },
    listPluginEngines: async () => [{
      key: 'agy:agy',
      providerId: 'acp-plugin:agy:agy',
      ghostId: 'agy',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      permissionModes: [{ id: 'auto' }, { id: 'bypassPermissions' }],
      defaultPermissionMode: 'auto',
    }],
    listModelGroups: vi.fn(async () => ({
      routes: [{ id: 'route-aesthetic', name: '顶级审美', strategy: 'priority', candidates: [] }],
      sourceRoutes: [{ id: 'merged-agy', name: 'Antigravity', sources: [{ providerId: 'acp-plugin:agy:agy' }] }],
      expandedRoutes: [{
        id: 'src:merged-agy:gemini-4-neon',
        name: 'Gemini 4 Neon',
        parent: { id: 'merged-agy', name: 'Antigravity' },
        candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon' }],
      }],
    })),
  } as unknown as MobileMakerTransport;

  setMobileAuthOwner('orca-full-route-memory-owner');
  resetHostModelGroupsCacheForTests();
  try {
    function RouteMemoryProbe() {
      latest = useOrcaWorkerForm({
        maker,
        prefsScope: 'acct-route',
        taskHostDeviceId: 'task-pc',
        active: true,
        setSheetOpen: () => undefined,
        modelGroupSelectable: true,
        leadModel: { agent: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
      });
      return null;
    }
    await act(async () => { root.render(<RouteMemoryProbe />); await flush(); });
    await act(async () => { latest!.reset(); await flush(); });
    await act(async () => { latest!.modelPicker.openPicker(); await flush(); });

    act(() => {
      latest!.modelPicker.pluginEngines!.onSelect({
        providerId: 'acp-plugin:agy:agy',
        modelId: 'gemini-4-neon',
        effort: 'high',
      });
      latest!.modelPicker.modelGroups!.onAttach!('src:merged-agy:gemini-4-neon');
    });
    expect(latest!.form.agent).toBe('acp');
    expect(latest!.form.model).toMatchObject({ id: 'gemini-4-neon', providerId: 'acp-plugin:agy:agy', effort: 'high' });
    expect(latest!.form.modelGroup).toEqual({ id: 'src:merged-agy:gemini-4-neon', name: 'Gemini 4 Neon' });
    expect(latest!.valid).toBe(true);

    await act(async () => { latest!.remember(latest!.submission); await flush(); });
    const expectedPlugin = {
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-4-neon',
      effort: 'high',
      agentDeviceId: null,
      modelGroup: 'src:merged-agy:gemini-4-neon',
    };
    expect(applyWorkerRoles).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'remember',
      role: 'reviewer',
      pluginEngine: expectedPlugin,
      choice: { agent: 'codex', route: null, pluginEngine: expectedPlugin, modelGroup: null },
    }));

    await act(async () => { latest!.reset(); await flush(); });
    expect(latest!.form.agent).toBe('acp');
    expect(latest!.form.agentDeviceId).toBeUndefined();
    expect(latest!.form.model).toMatchObject({ id: 'gemini-4-neon', providerId: 'acp-plugin:agy:agy', effort: 'high' });
    expect(latest!.form.modelGroup?.id).toBe('src:merged-agy:gemini-4-neon');
    expect(latest!.valid).toBe(true);

    await act(async () => { latest!.modelPicker.openPicker(); await flush(); });
    await act(async () => { await latest!.modelPicker.modelGroups!.rowEffort!.onPick('route-aesthetic', 'high'); });
    expect(latest!.form.model).toBeNull();
    expect(latest!.form.modelGroup).toEqual({ id: 'route-aesthetic', name: '顶级审美', effort: 'high' });
    await act(async () => { latest!.remember(latest!.submission); await flush(); });
    expect(applyWorkerRoles).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'remember',
      role: 'reviewer',
      modelGroup: 'route-aesthetic',
      choice: { agent: 'claude-code', route: null, pluginEngine: null, modelGroup: 'route-aesthetic' },
    }));

    await act(async () => { latest!.reset(); await flush(); });
    expect(latest!.form.model).toBeNull();
    expect(latest!.form.modelGroup?.id).toBe('route-aesthetic');
  } finally {
    resetHostModelGroupsCacheForTests();
    act(() => { setMobileAuthOwner(null); });
  }
});
