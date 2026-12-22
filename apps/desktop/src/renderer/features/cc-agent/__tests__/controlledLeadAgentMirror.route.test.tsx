// @vitest-environment jsdom
import { act, useCallback, createElement, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useRemoteDraftDefaults, useRemoteDraftPush, useRemoteDraftSelection } from '../useRemoteDraftDefaults';
import { recallAgentDeviceSelection, rememberAgentDeviceSelection } from '../agentDeviceDraftMemory';
import {
  controlledAgentDeviceDraftDefaults,
  useControlledLeadAgentMirror,
} from '../controlledLeadAgentMirror';
import type { RemoteDraftDefaults } from '../deviceLinkDraftDefaults';
import * as taskDraft from '@/state/newMakerDraft';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AgentCapabilities } from '@/hooks/useAgentCapabilities';

const hostDeviceId = '5dacd1e278578bfe1b8d5102bc3af17c3816cc88afae29ce7f9977268c0f4405';
const shareDeviceId = 'share:40e7a801-4437-4b5e-b33e-52aff6a8fc81';
const shareProviderId = 'anthropic-sub-44037dfa';
const shareName = '来自 李毅 的分享';

function catalog(modelIds: string[]): AgentCapabilities {
  return {
    availableModels: modelIds.map((id) => ({
      id, displayName: id, contextWindow: 200_000, efforts: ['medium', 'xhigh'], defaultEffort: 'medium', supportsFastMode: false,
    })),
    hasFastMode: false,
    effortLevels: [],
    permissionModes: [],
  } as unknown as AgentCapabilities;
}

interface Page {
  seeds: (string | null)[];
  leadAgent: () => string | null;
  setCatalog: (deviceId: string, capabilities: AgentCapabilities | null) => void;
  setDevicesLoaded: () => void;
  pickModelManually: (model: string) => void;
  pushDefaults: (value: RemoteDraftDefaults) => void;
  read: (value: unknown) => Promise<void>;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let catalogs: Record<string, AgentCapabilities | null>;
let seeds: (string | null)[];
let leadAgent: string | null;
let pending: boolean;
let devicesLoaded: boolean;
let manualTakeover: boolean;
let pickManualModel: ((model: string) => void) | undefined;

beforeEach(() => {
  devicesLoaded = true;
  manualTakeover = false;
  pickManualModel = undefined;
  taskDraft.__resetForTest();
  setDataOwnerGeneration('lead-agent-test');
  taskDraft.patchDraft({ deviceLinkDeviceId: hostDeviceId, deviceLinkDeviceName: 'workbook' });
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function Harness() {
  const draft = taskDraft.useNewMakerDraft();
  const remoteDefaults = useRemoteDraftDefaults({
    isDeviceLinkDraft: true, effectiveDeviceLinkDeviceId: hostDeviceId, capabilityAgentKind: 'claude-code',
    wtPreferenceTransactionRef: { current: null },
    dataOwnerId: getDataOwnerGeneration().dataOwnerId, dataOwnerGeneration: getDataOwnerGeneration().generation,
  });
  const { remoteDraftState } = remoteDefaults;
  const onLeadChange = useCallback((lead: string | null, agentDeviceName: string | null) => {
    remoteDefaults.setDlSel(null);
    remoteDefaults.dlSeedKeyRef.current = null;
    remoteDefaults.dlSeedCapabilitiesRef.current = null;
    remoteDefaults.dlRuntimeTouchedRef.current = false;
    remoteDefaults.dlExplicitChoiceRef.current = false;
    taskDraft.patchDraft(lead
      ? { agentDeviceId: lead, agentDeviceName }
      : { agentDeviceId: null, agentDeviceName: null });
  }, [remoteDefaults]);
  const controlledLeadAgent = useControlledLeadAgentMirror({
    enabled: true,
    deviceId: hostDeviceId,
    remoteDraftStatus: remoteDraftState.status,
    remoteDraft: remoteDraftState.value,
    draftAgentDeviceId: draft.agentDeviceId ?? null,
    remoteAgentDevices: devicesLoaded ? [{ deviceId: shareDeviceId, name: shareName }] : [],
    agentDevicesLoaded: devicesLoaded,
    manualTakeover,
    onLeadChange,
  });
  pickManualModel = (model: string) => {
    manualTakeover = true;
    remoteDefaults.dlRuntimeTouchedRef.current = true;
    remoteDefaults.dlExplicitChoiceRef.current = true;
    remoteDefaults.setDlSel({
      model,
      effort: 'medium',
      fastMode: false,
      providerId: shareProviderId,
    });
  };
  const effectiveAgentDeviceId = draft.agentDeviceId ?? undefined;
  const isAgentDeviceDraft = effectiveAgentDeviceId != null;
  const deviceDraftDefaults = useMemo<RemoteDraftDefaults | null>(() => {
    if (!isAgentDeviceDraft || !effectiveAgentDeviceId) return remoteDraftState.value;
    const recalled = controlledAgentDeviceDraftDefaults(effectiveAgentDeviceId, remoteDraftState.value)
      ?? recallAgentDeviceSelection(effectiveAgentDeviceId, 'claude-code');
    const taskComputerPermission = remoteDraftState.value?.permissionMode;
    return taskComputerPermission ? { ...recalled, permissionMode: taskComputerPermission } : recalled;
  }, [isAgentDeviceDraft, effectiveAgentDeviceId, remoteDraftState.value]);
  const capabilities = catalogs[effectiveAgentDeviceId ?? hostDeviceId] ?? null;
  useRemoteDraftSelection({
    remoteDefaults, usesDeviceCatalog: true, catalogDeviceId: effectiveAgentDeviceId ?? hostDeviceId,
    capabilityAgentKind: 'claude-code', agentCatalogProviders: [], capabilities, capabilitiesLoading: false,
    deviceProvidersUnsupported: true, deviceProvidersLoading: false,
    deviceDraftDefaultsReady: remoteDraftState.status === 'ready', deviceDraftDefaults, isAgentDeviceDraft,
    deviceProvidersError: null, controlledLeadAgentPending: controlledLeadAgent.pending,
  });
  useRemoteDraftPush({
    remoteDefaults, isDeviceLinkDraft: true, effectiveDeviceLinkDeviceId: hostDeviceId, effectiveAgentDeviceId,
    capabilityAgentKind: 'claude-code', capabilities, agentCatalogProviders: [],
    wtPreferenceTransactionRef: { current: null },
  });
  const seeded = remoteDefaults.dlSel?.model ?? null;
  if (seeds[seeds.length - 1] !== seeded) seeds.push(seeded);
  leadAgent = draft.agentDeviceId ?? null;
  pending = controlledLeadAgent.pending;
  return null;
}

function mount(): Page {
  catalogs = { [hostDeviceId]: catalog(['z-ai/glm-5.4', 'xai/grok-4.6']), [shareDeviceId]: null };
  seeds = [];
  let resolveRead!: (value: unknown) => void;
  const read = new Promise((resolve) => { resolveRead = resolve; });
  let push!: (event: unknown, stamp: unknown) => void;
  Object.assign(window, { electronAPI: { deviceLink: {
    invoke: vi.fn(() => read),
    onPresenceChanged: () => () => {},
    onStatusChanged: () => () => {},
    onRemotePush: (callback: typeof push) => { push = callback; return () => {}; },
  } } });
  root = createRoot(document.createElement('div'));
  const render = () => act(() => root!.render(createElement(Harness)));
  render();
  return {
    seeds,
    leadAgent: () => leadAgent,
    setCatalog: (deviceId, capabilities) => {
      catalogs = { ...catalogs, [deviceId]: capabilities };
      render();
    },
    pickModelManually: (model) => {
      act(() => pickManualModel?.(model));
      render();
    },
    pushDefaults: (value) => act(() => push(
      { deviceId: hostDeviceId, channel: 'maker:new-maker-draft:changed', payload: { claudeCode: value } },
      { dataOwnerId: getDataOwnerGeneration().dataOwnerId, ownerGeneration: getDataOwnerGeneration().generation },
    )),
    setDevicesLoaded: () => {
      devicesLoaded = true;
      render();
    },
    read: (value) => act(async () => { resolveRead(value); }),
  };
}

const sharedModelDefaults: RemoteDraftDefaults = {
  model: 'xai/grok-4.6',
  effort: 'medium',
  fastMode: false,
  permissionMode: 'bypassPermissions',
  providerId: null,
  selectedAgentKind: 'claude-code',
  selectedAgentDevice: {
    deviceId: shareDeviceId,
    providerId: shareProviderId,
    model: 'claude-opus-5-5',
    effort: 'xhigh',
    fastMode: false,
  },
};

it('leads a new task on another computer to the device hosting that computer default model and opens on that model', async () => {
  devicesLoaded = false;
  const page = mount();
  expect(pending).toBe(false);
  await page.read(sharedModelDefaults);
  expect(pending).toBe(true);
  expect(page.leadAgent()).toBeNull();
  expect(page.seeds).toEqual([null]);
  page.setDevicesLoaded();
  expect(pending).toBe(false);
  expect(page.seeds).not.toContain('xai/grok-4.6');
  expect(page.leadAgent()).toBe(shareDeviceId);
  expect(taskDraft.getDraft().agentDeviceName).toBe(shareName);
  expect(pending).toBe(false);

  page.setCatalog(shareDeviceId, catalog(['claude-fable-5-2', 'claude-opus-5-5']));
  expect(page.seeds).toEqual([null, 'claude-opus-5-5']);
});

it('returns the draft to the task computer once that computer default model runs at home again', async () => {
  const page = mount();
  await page.read(sharedModelDefaults);
  page.setCatalog(shareDeviceId, catalog(['claude-opus-5-5']));
  expect(page.seeds).toEqual([null, 'claude-opus-5-5']);

  page.pushDefaults({ model: 'z-ai/glm-5.4', modelChosenByUser: true, effort: 'max' });
  expect(page.leadAgent()).toBeNull();
  expect(page.seeds.at(-1)).toBe('z-ai/glm-5.4');
  expect(page.seeds).toContain('claude-opus-5-5');
});

it('leaves an Agent device the draft already uses alone when that computer default later points at one', async () => {
  const page = mount();
  await page.read({ model: 'z-ai/glm-5.4', modelChosenByUser: true, effort: 'max' });
  expect(page.seeds).toEqual([null, 'z-ai/glm-5.4']);
  act(() => taskDraft.patchDraft({ agentDeviceId: 'share:mine', agentDeviceName: 'Mine' }));
  page.setCatalog('share:mine', catalog(['claude-opus-5-5']));
  page.pushDefaults({ ...sharedModelDefaults, selectedAgentDevice: { ...sharedModelDefaults.selectedAgentDevice!, deviceId: 'share:mine' } });
  expect(taskDraft.getDraft().agentDeviceId).toBe('share:mine');
  expect(taskDraft.getDraft().agentDeviceName).toBe('Mine');
  expect(pending).toBe(false);
});

it('prefers the controlled computer default model over stale controller memory for the same Agent device', async () => {
  rememberAgentDeviceSelection(shareDeviceId, 'claude-code', {
    model: 'claude-fable-5-2',
    effort: 'medium',
    fastMode: false,
    providerId: shareProviderId,
  }, true);
  const page = mount();
  await page.read(sharedModelDefaults);
  expect(page.leadAgent()).toBe(shareDeviceId);
  page.setCatalog(shareDeviceId, catalog(['claude-fable-5-2', 'claude-opus-5-5']));
  expect(page.seeds.at(-1)).toBe('claude-opus-5-5');
});

it('stops following remote defaults after the user manually changes models on the followed Agent device', async () => {
  const page = mount();
  await page.read(sharedModelDefaults);
  page.setCatalog(shareDeviceId, catalog(['claude-fable-5-2', 'claude-opus-5-5']));
  expect(page.seeds.at(-1)).toBe('claude-opus-5-5');

  page.pickModelManually('claude-fable-5-2');
  expect(page.seeds.at(-1)).toBe('claude-fable-5-2');

  page.pushDefaults({ model: 'z-ai/glm-5.4', modelChosenByUser: true, effort: 'max' });
  expect(page.leadAgent()).toBe(shareDeviceId);
  expect(page.seeds.at(-1)).toBe('claude-fable-5-2');
});
