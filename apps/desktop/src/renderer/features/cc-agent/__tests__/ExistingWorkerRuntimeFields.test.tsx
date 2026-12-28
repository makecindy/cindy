// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { ExistingWorkerRuntimeFields, useWorkerRuntimeFields } from '../ExistingWorkerRuntimeFields';
import type { WorkerRuntimeRead, WorkerRuntimeSelection, WorkerRuntimeTarget } from '../existingWorkerRuntime';
import type { ExistingWorkerRuntimeState } from '../useExistingWorkerRuntime';
import type { WorkerTeamExistingMember } from '../workerTeamDraft';
import type { ModelGroupsPickerProps } from '@/components/new-chat/ModelGroupsPickerSection';
import { resolveModelSelectorRoutingMode } from '@/components/new-chat/modelSelectorSmartRouting';
import type { ModelGroupsConfig } from '../../../../shared/modelGroups';

const mocks = vi.hoisted(() => ({
  selector: vi.fn(),
  routeDevices: vi.fn(),
  readGroup: vi.fn(),
  readRemoteGroups: vi.fn(),
  selectable: [] as { deviceId: string; name: string; online: boolean }[],
  groups: null as ModelGroupsConfig | null,
  engine: null as object | null,
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: Record<string, unknown>) => { mocks.selector(props); return <div data-testid="model-selector" />; },
}));
vi.mock('@/components/new-chat/PermissionSelector', () => ({ PermissionSelector: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => 'self' }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  useAgentCapabilities: () => ({
    loading: false, error: null,
    capabilities: {
      supportsSessionAgentSwitch: true, supportsSessionAgentSwitchCas: true,
      supportsOrcaAgentRelocation: true, supportsOrcaRemoteWorkerAgentRelocation: true,
      permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    },
  }),
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: mocks.routeDevices }));
vi.mock('@/hooks/useControllableDevices', () => ({ useSelectableDevices: () => ({ devices: mocks.selectable, loaded: true }) }));
vi.mock('@/hooks/usePickerPluginEngines', () => ({
  usePickerPluginEngines: () => ({ engines: mocks.engine ? [mocks.engine] : [], findEngine: () => mocks.engine, isDeviceSettled: () => true, readCatalogue: vi.fn() }),
}));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({ useModelGroups: () => ({ config: mocks.groups }) }));
vi.mock('@/features/model-groups/remoteModelGroups', () => ({
  useDeviceModelGroups: () => ({ config: null, read: mocks.readRemoteGroups }),
}));
vi.mock('@/features/provider-group/sessionProviderGroup', () => ({ readSessionProviderGroup: mocks.readGroup }));
vi.mock('../workerModelName', () => ({ useWorkerModelName: () => 'Sonnet 4.6' }));

const selection: WorkerRuntimeSelection = {
  agentKind: 'claude-code', model: 'sonnet', providerId: 'shared-provider', agentDeviceId: 'share:studio',
  effort: null, fastMode: false, group: null, routeTaskEffort: null,
};

function editorFor(target: WorkerRuntimeTarget, pending: WorkerRuntimeSelection | null = null): ExistingWorkerRuntimeState {
  const read: WorkerRuntimeRead = {
    session: { id: target.sessionId, permissionMode: 'ask' } as Session,
    effective: selection, pending, binding: null, groupSupport: 'available', intentKnown: true, intentFailed: false,
  };
  return {
    scope: 'scope', loaded: { target, read }, loading: false, loadError: undefined,
    runtime: selection, permission: 'ask', runtimeDirty: false, permissionDirty: false, saving: false,
    pending: () => false, runtimeFeedback: undefined, permissionFeedback: undefined,
    changeRuntime: vi.fn(), changePermission: vi.fn(), discardRuntime: vi.fn(), discardPermission: vi.fn(), discard: vi.fn(),
    retryLoad: vi.fn(), validateSections: vi.fn(), saveSections: vi.fn(),
  } as unknown as ExistingWorkerRuntimeState;
}

const member: WorkerTeamExistingMember = { id: 'worker', name: 'Reviewer', executionDeviceId: null, agent: 'claude-code' };

function Fields({ editor }: { editor: ExistingWorkerRuntimeState }) {
  const controls = useWorkerRuntimeFields(member, editor);
  return <ExistingWorkerRuntimeFields member={member} editor={editor} blocked={false} controls={controls} />;
}

function lastSelector() {
  return mocks.selector.mock.lastCall?.[0] as {
    engineIconOnly?: boolean;
    deviceId?: string;
    agentDevice: { deviceId: string; name: string | null } | null;
    readModelGroupDevices?: () => void;
    remoteAgent?: {
      devices: readonly { deviceId: string; name: string }[];
      catalogHostDeviceId?: string;
      homeDeviceId?: string;
      homeDeviceName?: string;
      readProviderGroup?: () => Promise<unknown>;
    };
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.selectable = [];
  mocks.groups = null;
});

it('lists shared providers for a local member and names the selected one instead of another computer', () => {
  mocks.routeDevices.mockReturnValue({
    leadAgentDeviceId: 'share:studio',
    devices: [{ deviceId: 'laptop', name: 'Laptop' }, { deviceId: 'share:studio', name: 'Studio share' }],
  });
  render(<Fields editor={editorFor({ sessionId: 'worker-session', deviceId: null, crossDevice: false })} />);
  expect(mocks.routeDevices).toHaveBeenLastCalledWith({
    controlledDeviceId: null, leadAgentDeviceId: 'share:studio', pendingAgentDeviceId: null,
  });
  const props = lastSelector();
  expect(props.engineIconOnly).toBeUndefined();
  expect(props.agentDevice).toEqual({ deviceId: 'share:studio', name: 'Studio share' });
  expect(props.remoteAgent?.devices.map(device => device.name)).toEqual(['Laptop', 'Studio share']);
  expect(props.remoteAgent?.homeDeviceId).toBeUndefined();
  expect(props.readModelGroupDevices).toBeUndefined();
  void props.remoteAgent?.readProviderGroup?.();
  expect(mocks.readGroup).toHaveBeenCalledWith('worker-session', undefined);
});

it('passes the task computer name, route catalog host and remote group reader for a remote member', () => {
  mocks.selectable = [{ deviceId: 'host', name: 'Build Mac', online: true }];
  mocks.routeDevices.mockReturnValue({
    leadAgentDeviceId: 'share:studio', catalogHostDeviceId: 'host',
    devices: [{ deviceId: 'share:studio', name: 'Studio share' }],
  });
  render(<Fields editor={editorFor({ sessionId: 'remote-session', deviceId: 'host', crossDevice: true })} />);
  const props = lastSelector();
  expect(props.remoteAgent).toMatchObject({ catalogHostDeviceId: 'host', homeDeviceId: 'host', homeDeviceName: 'Build Mac' });
  expect(props.agentDevice?.name).toBe('Studio share');
  expect(props.readModelGroupDevices).toBe(mocks.readRemoteGroups);
  void props.remoteAgent?.readProviderGroup?.();
  expect(mocks.readGroup).toHaveBeenCalledWith('remote-session', 'host');
});

it('keeps the remote agent picker for a selected device and skips the bound group while a switch is pending', () => {
  mocks.routeDevices.mockReturnValue({ leadAgentDeviceId: 'share:studio', devices: [] });
  const pending = { ...selection, agentDeviceId: 'share:next' };
  render(<Fields editor={editorFor({ sessionId: 'worker-session', deviceId: null, crossDevice: false }, pending)} />);
  expect(mocks.routeDevices).toHaveBeenLastCalledWith(expect.objectContaining({ pendingAgentDeviceId: 'share:next' }));
  const props = lastSelector();
  expect(props.remoteAgent?.devices).toEqual([]);
  expect(props.remoteAgent?.readProviderGroup).toBeUndefined();
  expect(props.agentDevice).toEqual({ deviceId: 'share:studio', name: null });
});

it('shows the merged route on an existing member only while the member is bound to it', () => {
  mocks.routeDevices.mockReturnValue({ leadAgentDeviceId: 'share:studio', devices: [{ deviceId: 'share:studio', name: 'Studio share' }] });
  mocks.groups = { routes: [{ id: 'src:sonnet', name: 'Sonnet', strategy: 'order', parent: { id: 'auto:shared', name: 'Shared' }, candidates: [
    { agentKind: 'cc', providerId: 'shared-provider', model: 'sonnet', agentDeviceId: 'share:studio' },
    { agentKind: 'cc', providerId: 'shared-provider', model: 'sonnet', agentDeviceId: 'share:other' },
  ] }] };
  const target = { sessionId: 'worker-session', deviceId: null, crossDevice: false };
  const shownRoute = () => {
    const { modelGroups } = mocks.selector.mock.lastCall?.[0] as { modelGroups?: ModelGroupsPickerProps };
    expect(modelGroups?.onAttach).toBeUndefined();
    return resolveModelSelectorRoutingMode({
      modelGroups, hasUnifiedSelect: true, providersOverride: false, sshCatalog: false,
      currentProviderId: 'shared-provider', modelId: 'sonnet', remoteAgentDeviceId: 'share:studio',
    }).effectiveActive?.id ?? null;
  };
  const view = render(<Fields editor={editorFor(target)} />);
  expect(shownRoute()).toBeNull();
  view.unmount();
  const bound = { ...selection, group: { type: 'route' as const, id: 'src:sonnet' } };
  render(<Fields editor={{ ...editorFor(target), runtime: bound }} />);
  expect(shownRoute()).toBe('src:sonnet');
});

it('changes only the speed of an engine member and keeps its route', () => {
  const providerId = 'acp-plugin:example:engine';
  mocks.engine = {
    key: 'example:engine', providerId, ghostId: 'example', harnessId: 'engine', name: 'Engine', availability: { state: 'available' },
    models: [{ id: 'm', displayName: 'M', speeds: ['standard', 'fast'] }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
  };
  const runtime: WorkerRuntimeSelection = {
    ...selection, agentKind: 'acp', model: 'm', providerId, agentDeviceId: null, effort: 'high',
    group: { type: 'route', id: 'r1' }, routeTaskEffort: 'high',
  };
  const base = editorFor({ sessionId: 'worker', deviceId: null, crossDevice: false });
  const editor = { ...base, runtime, loaded: { ...base.loaded!, read: { ...base.loaded!.read, effective: runtime } } };
  render(<Fields editor={editor} />);
  const props = mocks.selector.mock.lastCall![0] as { pluginEngineSession: { onSelectSpeed(speed: true): void } };
  props.pluginEngineSession.onSelectSpeed(true);
  expect(editor.changeRuntime).toHaveBeenCalledExactlyOnceWith({ ...runtime, fastMode: true });
  mocks.engine = null;
});
