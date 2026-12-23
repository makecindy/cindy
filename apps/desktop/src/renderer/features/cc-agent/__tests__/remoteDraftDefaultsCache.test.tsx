// @vitest-environment jsdom
import { nextRemoteDraftEngine, resetRemoteDraftEngineFollow } from '../remoteDraftEngineFollow';
import { useRemoteDraftDefaults, useRemoteDraftSelection, useRemoteDraftPush } from '../useRemoteDraftDefaults';
import type { AgentKind, AgentCapabilities } from '@/hooks/useAgentCapabilities';
import type { ProviderView } from '@cindy/model-providers';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  applyPendingRemoteDraftPermission,
  forgetRemoteDraftDefaults,
  getCachedRemoteSelectedAgentKind,
  getRemoteDraftDefaults,
  getRemoteDraftEngineConfirmation,
  reconcileRemoteDraftPermissionBatch,
  rememberRemoteDraftDefaults,
  rememberRemoteDraftPermission,
  rollbackRemoteDraftPermission,
} from '../remoteDraftDefaultsCache';

type ProviderCatalog = { providers?: ProviderView[]; providersError?: string; capabilities?: AgentCapabilities };
function usePageDefaults(bindings: Parameters<typeof useRemoteDraftDefaults>[0] & { capabilities: AgentCapabilities; controlledLeadAgentPending?: boolean } & ProviderCatalog) {
  const remoteDefaults = useRemoteDraftDefaults(bindings);
  useRemoteDraftSelection({
    remoteDefaults, usesDeviceCatalog: true, catalogDeviceId: bindings.effectiveDeviceLinkDeviceId,
    capabilityAgentKind: bindings.capabilityAgentKind, agentCatalogProviders: bindings.providers ?? [], capabilities: bindings.capabilities,
    capabilitiesLoading: false, deviceProvidersUnsupported: !bindings.providers, deviceProvidersLoading: false,
    deviceDraftDefaultsReady: remoteDefaults.remoteDraftState.status === 'ready',
    deviceDraftDefaults: remoteDefaults.remoteDraftState.value, isAgentDeviceDraft: false,
    deviceProvidersError: bindings.providersError ?? null,
    controlledLeadAgentPending: bindings.controlledLeadAgentPending ?? false,
  });
  useRemoteDraftPush({ ...bindings, remoteDefaults, effectiveAgentDeviceId: undefined, agentCatalogProviders: [] });
  return { ...remoteDefaults, touch: () => { remoteDefaults.dlRuntimeTouchedRef.current = true; } };
}
type State = ReturnType<typeof usePageDefaults>;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
beforeEach(() => setDataOwnerGeneration('cache-test'));
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.unstubAllGlobals(); });
function mount(deviceId = 'host', agent: AgentKind = 'codex', catalog: ProviderCatalog = {}, strictMode = false) {
  act(() => root?.unmount());
  let resolveRead!: (value: unknown) => void;
  let rejectRead!: (error: unknown) => void;
  const promise = new Promise((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
  const invoke = vi.fn(() => promise);
  let push!: (event: unknown, stamp: unknown) => void;
  let statusChanged!: (event: { status: string }) => void;
  Object.assign(window, { electronAPI: { deviceLink: { invoke, onPresenceChanged: () => () => {}, onStatusChanged: (callback: typeof statusChanged) => { statusChanged = callback; return () => {}; }, onRemotePush: (callback: typeof push) => { push = callback; return () => {}; } } } });
  const bindings = {
    isDeviceLinkDraft: true, effectiveDeviceLinkDeviceId: deviceId,
    capabilityAgentKind: agent,
    controlledLeadAgentPending: false,
    wtPreferenceTransactionRef: { current: null as { deviceId: string; status: string; enabled?: boolean } | null },
    dataOwnerId: getDataOwnerGeneration().dataOwnerId,
    dataOwnerGeneration: getDataOwnerGeneration().generation,
    capabilities: catalog.capabilities ?? { availableModels: ['chosen', 'new-choice', 'manual'].map(id => ({ id, displayName: id, efforts: [], contextWindow: 100_000, defaultEffort: null })), permissionModes: [], effortLevels: [], hasFastMode: false },
    ...catalog,
  };
  let state!: State;
  function Harness() { state = usePageDefaults(bindings); return null; }
  root = createRoot(document.createElement('div'));
  const render = () => act(() => root!.render(strictMode ? createElement(StrictMode, null, createElement(Harness)) : createElement(Harness)));
  render();
  return {
    bindings, render, invoke, resolveRead, rejectRead,
    reconnect: () => act(() => statusChanged({ status: 'online' })),
    push: (value: unknown) => act(() => push({ deviceId, channel: 'maker:new-maker-draft:changed', payload: { [agent === 'claude-code' ? 'claudeCode' : agent]: value } }, { dataOwnerId: getDataOwnerGeneration().dataOwnerId, ownerGeneration: getDataOwnerGeneration().generation })),
    pushAll: (payload: Record<string, unknown>) => act(() => push({ deviceId, channel: 'maker:new-maker-draft:changed', payload }, { dataOwnerId: getDataOwnerGeneration().dataOwnerId, ownerGeneration: getDataOwnerGeneration().generation })),
    get state() { return state; },
  };
}
const defaults = (model: string) => ({ model, modelChosenByUser: true, worktreeEnabled: false });

it.each(['pull', 'null', 'push', 'unsupported'] as const)('reverts a stale preview and forgets the cached engine after %s confirms no engine', async (source) => {
  resetRemoteDraftEngineFollow();
  rememberRemoteDraftDefaults('host', 'pi', { ...defaults('chosen'), selectedAgentKind: 'codex' });
  rememberRemoteDraftDefaults('host', 'codex', { ...defaults('chosen'), selectedAgentKind: 'codex' });
  const page = mount('host', 'pi', {}, true);
  const follow = (currentVendor: 'pi' | 'codex') => nextRemoteDraftEngine({
    ownerId: getDataOwnerGeneration().dataOwnerId, deviceId: 'host', currentVendor,
    defaultsReady: page.state.confirmedEngineRef.current !== null && !page.state.confirmedEngineRef.current.unpublished,
    selectedAgentKind: page.state.confirmedEngineRef.current?.selectedAgentKind,
    cachedSelectedAgentKind: getCachedRemoteSelectedAgentKind('host'),
  });
  expect(follow('pi')).toBe('codex');
  page.bindings.capabilityAgentKind = 'codex';
  page.render();
  expect(follow('codex')).toBeNull();
  if (source === 'push') {
    page.pushAll({ claudeCode: defaults('new-choice'), codex: defaults('new-choice'), pi: defaults('new-choice') });
    await act(async () => page.resolveRead({ ...defaults('chosen'), selectedAgentKind: 'codex' }));
    expect(page.state.remoteDraftState.value?.model).toBe('new-choice');
  }
  else if (source === 'unsupported') await act(async () => page.rejectRead(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported')));
  else await act(async () => page.resolveRead(source === 'null' ? null : defaults('new-choice')));
  expect(follow('codex')).toBe('pi');
  expect(getCachedRemoteSelectedAgentKind('host')).toBeUndefined();
  expect(mount('host', 'pi').state.remoteDraftState).toEqual({ status: 'ready', value: defaults(source === 'push' ? 'new-choice' : 'chosen') });
  resetRemoteDraftEngineFollow();
});

it('holds the built-in seed while the controlled computer still leads to another Agent device', async () => {
  const page = mount();
  page.bindings.controlledLeadAgentPending = true;
  page.render();
  await act(async () => page.resolveRead(defaults('chosen')));
  expect(page.state.remoteDraftState.status).toBe('ready');
  expect(page.state.remoteDraftState.value?.model).toBe('chosen');
  expect(page.state.dlSel).toBeNull();
  act(() => { page.bindings.controlledLeadAgentPending = false; page.render(); });
  expect(page.state.dlSel?.model).toBe('chosen');
});

it.each(['empty pull', 'error', 'empty push', 'partial push'] as const)('does not confirm a missing engine from %s', async (source) => {
  rememberRemoteDraftDefaults('host', 'codex', { ...defaults('chosen'), selectedAgentKind: 'codex' });
  const page = mount();
  if (source === 'empty pull') await act(async () => page.resolveRead({}));
  else if (source === 'error') await act(async () => page.rejectRead(new Error('offline')));
  else if (source === 'empty push') page.pushAll({ claudeCode: {}, codex: {}, pi: {} });
  else {
    page.pushAll({ pi: defaults('new-choice') });
    expect(page.state.remoteDraftState.value?.model).toBe('chosen');
    page.push(defaults('new-choice'));
    expect(page.state.remoteDraftState.value?.model).toBe('new-choice');
  }
  expect(page.state.confirmedEngineRef.current).toEqual(source === 'empty pull'
    ? { deviceId: 'host', selectedAgentKind: undefined, unpublished: true }
    : null);
  expect(getCachedRemoteSelectedAgentKind('host')).toBe('codex');
  if (source === 'partial push') {
    await act(async () => page.resolveRead(defaults('chosen')));
    expect(page.state.confirmedEngine).toEqual({ deviceId: 'host', selectedAgentKind: undefined });
    expect(getCachedRemoteSelectedAgentKind('host')).toBeUndefined();
    expect(getRemoteDraftDefaults('host', 'codex')?.model).toBe('new-choice');
  }
});

it('treats unpublished inline handoff and RPC results alike without holding defaults in loading', async () => {
  rememberRemoteDraftDefaults('other', 'codex', { ...defaults('chosen'), selectedAgentKind: 'codex' });
  const page = mount();
  const inline = getRemoteDraftEngineConfirmation('other', {});
  act(() => {
    page.bindings.effectiveDeviceLinkDeviceId = 'other';
    page.state.confirmedEngineRef.current = inline;
    page.state.setConfirmedEngine(inline);
    page.state.setRemoteDraftState({ status: 'ready', value: {} });
    page.state.skipDefaultsRefetchRef.current = true;
    page.render();
  });
  expect(page.state.confirmedEngineRef.current).toEqual({ deviceId: 'other', selectedAgentKind: undefined, unpublished: true });
  expect(page.state.remoteDraftState.status).toBe('ready');
  expect(getCachedRemoteSelectedAgentKind('other')).toBe('codex');
  expect(page.invoke).toHaveBeenCalledTimes(1);
  const rpc = mount('other');
  await act(async () => rpc.resolveRead({}));
  expect(rpc.state.confirmedEngine).toEqual(inline);
  expect(rpc.state.remoteDraftState.status).toBe('ready');
  expect(getCachedRemoteSelectedAgentKind('other')).toBe('codex');
});

it('reopens immediately with host defaults, refreshes in the background and preserves them on failure', async () => {
  const first = mount();
  expect(first.state.remoteDraftState.status).toBe('loading');
  await act(async () => first.resolveRead(defaults('chosen')));
  const reopened = mount();
  expect(reopened.state.remoteDraftState).toEqual({ status: 'ready', value: defaults('chosen') });
  expect(reopened.state.dlSel?.model).toBe('chosen');
  expect(reopened.invoke).toHaveBeenCalledTimes(1);
  await act(async () => reopened.resolveRead(defaults('new-choice')));
  expect(reopened.state.remoteDraftState.value?.model).toBe('new-choice');
  expect(reopened.state.dlSel?.model).toBe('new-choice');
  const failedRefresh = mount();
  await act(async () => failedRefresh.rejectRead(new Error('offline')));
  expect(failedRefresh.state.remoteDraftState).toEqual({ status: 'ready', value: defaults('new-choice') });
  const restartingHost = mount();
  await act(async () => restartingHost.resolveRead({}));
  expect(restartingHost.state.remoteDraftState).toEqual({ status: 'ready', value: defaults('new-choice') });
});

it('refreshes untouched selections on push while preserving controller choices', async () => {
  rememberRemoteDraftDefaults('host', 'codex', defaults('chosen'));
  const page = mount();
  page.push(defaults('new-choice'));
  expect(page.state.dlSel?.model).toBe('new-choice');
  page.state.touch();
  page.push(defaults('chosen'));
  expect(page.state.dlSel?.model).toBe('new-choice');
});

it('restarts a pending read after same-owner authentication repair', async () => {
  const page = mount();
  setDataOwnerGeneration('cache-test');
  page.bindings.dataOwnerGeneration = getDataOwnerGeneration().generation;
  page.invoke.mockImplementation(async () => defaults('new-choice'));
  await act(async () => page.render());
  expect(page.invoke).toHaveBeenCalledTimes(2);
  await act(async () => page.resolveRead(defaults('chosen')));
  expect(page.state.dlSel?.model).toBe('new-choice');
});

it.each(['writing', 'reconciling-success', 'reconciling-unknown'])('rejects stale pushes during a %s worktree transaction', async (status) => {
  const page = mount();
  page.bindings.wtPreferenceTransactionRef.current = { deviceId: 'host', status, enabled: true };
  forgetRemoteDraftDefaults('host');
  page.push(defaults('chosen'));
  expect(getRemoteDraftDefaults('host', 'codex')).toBeUndefined();
  page.push({ ...defaults('chosen'), worktreeEnabled: true });
  expect(getRemoteDraftDefaults('host', 'codex')?.worktreeEnabled).toBe(true);
});

it('isolates device, engine and account, and rejects a late response from the old account', async () => {
  rememberRemoteDraftDefaults('host', 'codex', defaults('chosen'));
  expect(mount('other').state.remoteDraftState.status).toBe('loading');
  expect(mount('host', 'pi').state.remoteDraftState.status).toBe('loading');
  const old = mount();
  setDataOwnerGeneration('new-owner');
  await act(async () => old.resolveRead(defaults('old-owner-late')));
  expect(getRemoteDraftDefaults('host', 'codex')).toBeUndefined();
  expect(mount().state.remoteDraftState.status).toBe('loading');
});

it('does not use cached defaults to acknowledge a pending worktree write', async () => {
  rememberRemoteDraftDefaults('host', 'codex', defaults('chosen'));
  const page = mount();
  page.bindings.wtPreferenceTransactionRef.current = { deviceId: 'host', status: 'reconciling-success' };
  act(() => page.state.setRemoteDraftRetryEpoch(epoch => epoch + 1));
  expect(page.state.remoteDraftState.status).toBe('loading');
  await act(async () => page.rejectRead(new Error('offline')));
  expect(page.state.remoteDraftState.status).toBe('error');
  forgetRemoteDraftDefaults('host');
  expect(getRemoteDraftDefaults('host', 'codex')).toBeUndefined();
});

it('keeps initial errors retryable and does not remember an uninitialized host snapshot', async () => {
  const failed = mount();
  await act(async () => failed.rejectRead(new Error('offline')));
  expect(failed.state.remoteDraftState.status).toBe('error');
  const empty = mount();
  await act(async () => empty.resolveRead({}));
  expect(empty.state.remoteDraftState).toEqual({ status: 'ready', value: {} });
  expect(empty.state.confirmedEngine).toEqual({ deviceId: 'host', selectedAgentKind: undefined, unpublished: true });
  expect(getRemoteDraftDefaults('host', 'codex')).toBeUndefined();
  const legacy = mount();
  await act(async () => legacy.rejectRead(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported')));
  expect(legacy.state.remoteDraftState.status).toBe('ready');
});

it('settles shared-task host defaults from what this computer already knows without asking the host', async () => {
  const peer = sharedTaskHostPeer('shared-task', 'host-device');
  const unknown = mount(peer);
  await act(async () => {});
  unknown.reconnect();
  await act(async () => {});
  expect(unknown.state.remoteDraftState).toEqual({ status: 'error', value: null });
  expect(unknown.invoke).not.toHaveBeenCalled();
  rememberRemoteDraftDefaults(peer, 'codex', defaults('chosen'));
  const cached = mount(peer);
  await act(async () => {});
  cached.reconnect();
  await act(async () => {});
  expect(cached.state.remoteDraftState).toEqual({ status: 'ready', value: defaults('chosen') });
  expect(cached.invoke).not.toHaveBeenCalled();
  forgetRemoteDraftDefaults(peer);
});

it('refreshes after relay reconnection without hiding the cached choice', async () => {
  rememberRemoteDraftDefaults('host', 'codex', defaults('chosen'));
  const page = mount();
  await act(async () => page.rejectRead(new Error('offline')));
  page.invoke.mockImplementation(async () => defaults('new-choice'));
  await act(async () => page.reconnect());
  expect(page.invoke).toHaveBeenCalledTimes(2);
  expect(page.state.remoteDraftState.status).toBe('ready');
  expect(page.state.dlSel?.model).toBe('new-choice');
});

it('follows the freshly confirmed engine rather than settling on a cached engine', async () => {
  resetRemoteDraftEngineFollow();
  rememberRemoteDraftDefaults('engine-refresh', 'pi', { ...defaults('chosen'), selectedAgentKind: 'claude-code' });
  const page = mount('engine-refresh', 'pi');
  const follow = () => nextRemoteDraftEngine({
    ownerId: getDataOwnerGeneration().dataOwnerId, deviceId: 'engine-refresh', currentVendor: 'pi',
    defaultsReady: page.state.confirmedEngineRef.current !== null,
    selectedAgentKind: page.state.confirmedEngineRef.current?.selectedAgentKind,
  });
  expect(follow()).toBeNull();
  await act(async () => page.resolveRead({ ...defaults('chosen'), selectedAgentKind: 'codex' }));
  expect(follow()).toBe('codex');
  resetRemoteDraftEngineFollow();
});

const CLOUD_DEVICE = 'cloud-device-0123456789abcdef01234567';
const codexCatalog = (...models: string[]): ProviderView[] => [{
  id: 'gateway', name: 'gateway', source: 'user', connected: true, agents: ['codex'], auth: { method: 'none' },
  routing: { codex: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
  models: { codex: models.map(id => ({ id, name: id, contextWindow: 100_000, efforts: [], defaultEffort: null, effortsUnknown: false })) },
}];

it.each([
  { deviceId: 'host', seeded: 'chosen' },
  { deviceId: CLOUD_DEVICE, seeded: undefined },
])('a failed provider list holds the seed only on a managed cloud instance: $deviceId', ({ deviceId, seeded }) => {
  rememberRemoteDraftDefaults(deviceId, 'codex', defaults('chosen'));
  const page = mount(deviceId, 'codex', { providers: [], providersError: 'offline' });
  expect(page.state.dlSel?.model).toBe(seeded);
});

it.each([
  { deviceId: 'host', after: 'chosen' },
  { deviceId: CLOUD_DEVICE, after: 'manual' },
])('a changed provider catalog recalibrates only a managed cloud instance: $deviceId', ({ deviceId, after }) => {
  rememberRemoteDraftDefaults(deviceId, 'codex', defaults('chosen'));
  const page = mount(deviceId, 'codex', { providers: codexCatalog('chosen', 'manual') });
  expect(page.state.dlSel?.model).toBe('chosen');
  page.bindings.providers = codexCatalog('manual');
  page.render();
  expect(page.state.dlSel?.model).toBe(after);
});

it('suppresses a wrong-vendor cached preview while engine follow is pending and warms all three vendor slots on push', async () => {
  resetRemoteDraftEngineFollow();
  rememberRemoteDraftDefaults('host', 'pi', { ...defaults('old-pi-model'), selectedAgentKind: 'codex' });
  expect(getCachedRemoteSelectedAgentKind('host')).toBe('codex');

  const page = mount('host', 'pi');
  expect(page.state.remoteDraftState.status).toBe('loading');
  expect(page.state.dlSel).toBeNull();

  page.pushAll({
    claudeCode: { ...defaults('claude-sonnet-4-6'), selectedAgentKind: 'claude-code' },
    codex: { ...defaults('gpt-5.4'), selectedAgentKind: 'claude-code' },
    pi: { ...defaults('qwen3'), selectedAgentKind: 'claude-code' },
  });

  expect(getRemoteDraftDefaults('host', 'claude-code')?.model).toBe('claude-sonnet-4-6');
  expect(getRemoteDraftDefaults('host', 'codex')?.model).toBe('gpt-5.4');
  expect(getRemoteDraftDefaults('host', 'pi')?.model).toBe('qwen3');
  expect(getCachedRemoteSelectedAgentKind('host')).toBe('claude-code');
  expect(page.state.confirmedEngine).toEqual({ deviceId: 'host', selectedAgentKind: 'claude-code' });
  resetRemoteDraftEngineFollow();
});

it('confirms engine follow as unsupported on legacy hosts returning DEVICE_LINK_CHANNEL_NOT_ALLOWED', async () => {
  const legacy = mount('legacy-host', 'pi');
  expect(legacy.state.confirmedEngine).toBeNull();
  await act(async () => legacy.rejectRead(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported')));
  expect(legacy.state.remoteDraftState.status).toBe('ready');
  expect(legacy.state.confirmedEngine).toEqual({ deviceId: 'legacy-host', selectedAgentKind: undefined });
});

it('holds a just-written remote permission against stale reads/pushes until confirmed, then follows later remote pushes', async () => {
  const permCaps: AgentCapabilities = {
    availableModels: ['chosen', 'new-choice', 'manual'].map(id => ({ id, displayName: id, efforts: [], contextWindow: 100_000, defaultEffort: null })),
    permissionModes: [
      { id: 'ask', displayName: 'Default' },
      { id: 'auto', displayName: 'Auto' },
      { id: 'bypassPermissions', displayName: 'Full access' },
    ],
    effortLevels: [],
    hasFastMode: false,
  };
  rememberRemoteDraftDefaults('perm-host', 'codex', {
    ...defaults('chosen'),
    permissionMode: 'ask',
    selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'ask' },
  });
  rememberRemoteDraftPermission('perm-host', 'bypassPermissions');

  expect(getRemoteDraftDefaults('perm-host', 'codex')?.permissionMode).toBe('bypassPermissions');
  expect(getRemoteDraftDefaults('perm-host', 'codex')?.selectedPluginEngine?.permissionMode).toBe('bypassPermissions');

  const page = mount('perm-host', 'codex', { capabilities: permCaps });
  expect(page.state.dlSel?.permissionMode).toBe('bypassPermissions');

  await act(async () => page.resolveRead({
    ...defaults('chosen'),
    permissionMode: 'ask',
    selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'ask' },
  }));
  expect(page.state.remoteDraftState.value?.permissionMode).toBe('bypassPermissions');
  expect(page.state.remoteDraftState.value?.selectedPluginEngine?.permissionMode).toBe('bypassPermissions');
  expect(page.state.dlSel?.permissionMode).toBe('bypassPermissions');

  page.push({
    ...defaults('chosen'),
    permissionMode: 'bypassPermissions',
    selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'bypassPermissions' },
  });
  expect(page.state.dlSel?.permissionMode).toBe('bypassPermissions');

  page.pushAll({
    claudeCode: { ...defaults('chosen'), permissionMode: 'bypassPermissions', selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'bypassPermissions' } },
    codex: { ...defaults('chosen'), permissionMode: 'bypassPermissions', selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'bypassPermissions' } },
    pi: { ...defaults('chosen'), permissionMode: 'bypassPermissions', selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'bypassPermissions' } },
  });
  page.pushAll({
    claudeCode: { ...defaults('chosen'), permissionMode: 'auto', selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'auto' } },
    codex: { ...defaults('chosen'), permissionMode: 'auto', selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'auto' } },
    pi: { ...defaults('chosen'), permissionMode: 'auto', selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'auto' } },
  });
  expect(page.state.remoteDraftState.value?.permissionMode).toBe('auto');
  expect(page.state.dlSel?.permissionMode).toBe('auto');
});

it('holds a partial remote permission push until all agent slots agree', () => {
  const page = mount('partial-push-host', 'codex');
  rememberRemoteDraftPermission('partial-push-host', 'bypassPermissions');
  page.push({
    ...defaults('chosen'),
    permissionMode: 'bypassPermissions',
  });
  expect(
    applyPendingRemoteDraftPermission('partial-push-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' })?.permissionMode,
  ).toBe('bypassPermissions');
});

it('keeps pending permission active across multi-slot stale pushes, engine-only reads, and rolls back rejected writes by token', async () => {
  const claudeCaps: AgentCapabilities = {
    availableModels: ['chosen'].map(id => ({ id, displayName: id, efforts: [], contextWindow: 100_000, defaultEffort: null })),
    permissionModes: [
      { id: 'ask', displayName: 'Default' },
      { id: 'acceptEdits', displayName: 'Accept edits' },
      { id: 'auto', displayName: 'Auto' },
      { id: 'bypassPermissions', displayName: 'Full access' },
    ],
    effortLevels: [],
    hasFastMode: false,
  };
  rememberRemoteDraftDefaults('multi-slot-host', 'claude-code', { ...defaults('chosen'), permissionMode: 'acceptEdits' });
  rememberRemoteDraftDefaults('multi-slot-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' });
  rememberRemoteDraftDefaults('multi-slot-host', 'pi', { ...defaults('chosen'), permissionMode: 'ask' });
  const firstToken = rememberRemoteDraftPermission('multi-slot-host', 'ask');
  expect(firstToken).not.toBeNull();

  const page = mount('multi-slot-host', 'claude-code', { capabilities: claudeCaps });
  expect(page.state.dlSel?.permissionMode).toBe('ask');

  page.pushAll({
    claudeCode: { ...defaults('chosen'), permissionMode: 'acceptEdits' },
    codex: { ...defaults('chosen'), permissionMode: 'ask' },
    pi: { ...defaults('chosen'), permissionMode: 'ask' },
  });
  expect(page.state.remoteDraftState.value?.permissionMode).toBe('ask');
  expect(page.state.dlSel?.permissionMode).toBe('ask');
  expect(getRemoteDraftDefaults('multi-slot-host', 'claude-code')?.permissionMode).toBe('ask');

  rememberRemoteDraftDefaults('multi-slot-host', 'claude-code', { ...defaults('chosen'), permissionMode: 'ask' }, undefined, 'engine');
  expect(
    applyPendingRemoteDraftPermission('multi-slot-host', 'claude-code', { ...defaults('chosen'), permissionMode: 'acceptEdits' })?.permissionMode,
  ).toBe('ask');

  page.pushAll({
    claudeCode: { ...defaults('chosen'), permissionMode: 'ask' },
    codex: { ...defaults('chosen'), permissionMode: 'ask' },
    pi: { ...defaults('chosen'), permissionMode: 'ask' },
  });
  page.pushAll({
    claudeCode: { ...defaults('chosen'), permissionMode: 'auto' },
    codex: { ...defaults('chosen'), permissionMode: 'auto' },
    pi: { ...defaults('chosen'), permissionMode: 'auto' },
  });
  expect(page.state.remoteDraftState.value?.permissionMode).toBe('auto');
  expect(page.state.dlSel?.permissionMode).toBe('auto');

  const staleToken = rememberRemoteDraftPermission('rollback-host', 'bypassPermissions');
  rememberRemoteDraftDefaults('rollback-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' });
  expect(getRemoteDraftDefaults('rollback-host', 'codex')?.permissionMode).toBe('bypassPermissions');
  const newerToken = rememberRemoteDraftPermission('rollback-host', 'auto');
  rollbackRemoteDraftPermission('rollback-host', staleToken);
  expect(getRemoteDraftDefaults('rollback-host', 'codex')?.permissionMode).toBe('auto');
  rollbackRemoteDraftPermission('rollback-host', newerToken);
  expect(getRemoteDraftDefaults('rollback-host', 'codex')).toBeUndefined();
  expect(
    applyPendingRemoteDraftPermission('rollback-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' })?.permissionMode,
  ).toBe('ask');
});

it('confirms a pending permission only after every agent slot reports it', () => {
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    rememberRemoteDraftDefaults('batch-host', agent, { ...defaults('chosen'), permissionMode: 'ask' });
  }
  rememberRemoteDraftPermission('batch-host', 'bypassPermissions');

  reconcileRemoteDraftPermissionBatch('batch-host', [
    ['codex', { ...defaults('chosen'), permissionMode: 'bypassPermissions' }],
  ]);
  expect(
    applyPendingRemoteDraftPermission('batch-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' })?.permissionMode,
  ).toBe('bypassPermissions');

  reconcileRemoteDraftPermissionBatch('batch-host', [
    ['claude-code', { ...defaults('chosen'), permissionMode: 'bypassPermissions' }],
    ['codex', { ...defaults('chosen'), permissionMode: 'bypassPermissions' }],
    ['pi', { ...defaults('chosen'), permissionMode: 'bypassPermissions' }],
  ]);
  expect(
    applyPendingRemoteDraftPermission('batch-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' })?.permissionMode,
  ).toBe('ask');
});

it('keeps a pending permission over a single-slot read', () => {
  rememberRemoteDraftDefaults('single-read-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' });
  rememberRemoteDraftPermission('single-read-host', 'bypassPermissions');
  rememberRemoteDraftDefaults('single-read-host', 'codex', { ...defaults('chosen'), permissionMode: 'bypassPermissions' });
  expect(
    applyPendingRemoteDraftPermission('single-read-host', 'codex', { ...defaults('chosen'), permissionMode: 'ask' })?.permissionMode,
  ).toBe('bypassPermissions');
});

it('reloads an open draft after a rejected permission write-back', async () => {
  const page = mount('rollback-refresh-host', 'codex');
  await act(async () => page.resolveRead({ ...defaults('chosen'), permissionMode: 'ask' }));
  const token = rememberRemoteDraftPermission('rollback-refresh-host', 'bypassPermissions');
  const readsBeforeRollback = page.invoke.mock.calls.length;
  act(() => rollbackRemoteDraftPermission('rollback-refresh-host', token));
  await act(async () => {});
  expect(page.invoke.mock.calls.length).toBe(readsBeforeRollback + 1);
  expect(page.state.remoteDraftState.value?.permissionMode).toBe('ask');
});
