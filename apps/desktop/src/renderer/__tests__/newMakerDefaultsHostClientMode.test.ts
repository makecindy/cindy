import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { __testing as dataOwnerGenerationTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as draft from '@/state/newMakerDraft';
import * as memory from '@/state/providerModelMemory';
import * as deviceMemory from '@/state/agentDeviceModelMemory';
import {
  beginHostDefaultsImportRecording,
  cancelHostDefaultsImportRecording,
  consumeHostDefaultsImportActions,
  runHostDefaultsImportReplay,
} from '@/state/hostDefaultsImportReplay';
import {
  __resetHostNewMakerDefaultsSyncForTests,
  canSendHostDefaultsSync,
  hydrateHostNewMakerDefaults,
  syncHostDefaultsRecordingForOwner,
  syncNewMakerPrefs,
} from '@/state/hostNewMakerDefaultsSync';

class MemLocalStorage {
  private store = new Map<string, string>();
  getItem(k: string): string | null {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.store.set(k, v);
  }
  removeItem(k: string): void {
    this.store.delete(k);
  }
  clear(): void {
    this.store.clear();
  }
}

let memStorage: MemLocalStorage;

beforeEach(() => {
  memStorage = new MemLocalStorage();
  vi.stubGlobal('window', { localStorage: memStorage, location: { search: '' } });
  vi.stubGlobal('localStorage', memStorage);
  dataOwnerGenerationTesting.reset();
  __resetHostNewMakerDefaultsSyncForTests();
  draft.__resetForTest();
  memory.__resetForTest();
  deviceMemory.__resetForTest();
});

afterEach(() => {
  dataOwnerGenerationTesting.reset();
  __resetHostNewMakerDefaultsSyncForTests();
  draft.__resetForTest();
  memory.__resetForTest();
  deviceMemory.__resetForTest();
});

describe('hostClientMode newMakerDraft defaults sync', () => {
  it('adopts Host new-maker defaults snapshot and provider memory without clobbering local workingDir or leaking across owners', () => {
    vi.stubGlobal('window', { localStorage: memStorage, electronAPI: { hostClientMode: true } });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    draft.patchDraft({ workingDir: '/tmp/my-local-project' });

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      permissionMode: 'bypassPermissions',
      lastByVendor: {
        cc: { model: 'claude-opus-4-8', effort: 'max', permissionMode: 'bypassPermissions', providerId: 'anthropic' },
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'claude-opus-4-8': true },
      effortByModel: { 'gpt-5-4': 'high' },
      worktreeEnabled: false,
    });
    memory.applyHostProviderModelMemory('owner-a', {
      'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': false } },
    });

    const current = draft.getDraft();
    expect(current.workingDir).toBe('/tmp/my-local-project');
    expect(current.vendor).toBe('codex');
    expect(current.lastByVendor.codex.model).toBe('gpt-5-4');
    expect(current.lastByVendor.cc.model).toBe('claude-opus-4-8');
    expect(current.permissionMode).toBe('bypassPermissions');
    expect(current.worktreeEnabled).toBe(false);
    expect(current.worktreePreferenceCustomized).toBe(true);
    expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');

    draft.applyHostNewMakerDefaultsSnapshot('owner-b', {
      permissionMode: 'auto',
      worktreeEnabled: true,
    });
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().defaultTupleCustomized).toBe(true);
    expect(draft.getDraft().defaultTupleSelectionCustomized).toBe(true);

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedModelGroup: { type: 'route', id: 'group-1' },
      selectedPluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
    });
    expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'group-1' });
    expect(draft.getDraft().pluginEngine?.providerId).toBe('acp-plugin:cindy-codex-acp:codex');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      permissionMode: 'auto',
      worktreeEnabled: false,
      selectedModelGroup: null,
      selectedPluginEngine: null,
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      },
      fastModeByModel: {},
      effortByModel: {},
    });
    expect(draft.getDraft().modelGroup).toBeNull();
    expect(draft.getDraft().pluginEngine).toBeNull();
    expect(draft.getDraft().fastModeByModel).toEqual({});
    expect(draft.getDraft().effortByModel).toEqual({});

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: {
        harness: 'codex',
        providerId: 'openai',
        model: 'gpt-5-4',
        agentDeviceId: 'peer-mac-1',
        effort: 'high',
        fastMode: true,
      },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      },
      worktreeEnabled: false,
    });
    expect(draft.getDraft().agentDeviceId).toBe('peer-mac-1');
    expect(draft.getDraft().remoteModelChoice?.model).toBe('gpt-5-4');
    expect(draft.getDraft().remoteModelChoice?.deviceId).toBe('peer-mac-1');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      },
      worktreeEnabled: false,
    });
    expect(draft.getDraft().agentDeviceId).toBeNull();
    expect(draft.getDraft().remoteModelChoice).toBeUndefined();
    expect(draft.getDraft().vendor).toBe('cc');

    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', {
      'peer-mac-1': {
        'codex:openai': {
          effortByModel: { 'gpt-5-4': 'max' },
          fastByModel: { 'gpt-5-4': true },
          thinkingByModel: { 'gpt-5-4': true },
        },
      },
    });
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
    deviceMemory.applyHostAgentDeviceModelMemory('owner-b', {});
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
  });

  it('Rule 1a: adopts Host values when Host is populated and window has no prior values', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');

    const hostSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' } },
      selectedModelGroup: null,
      permissionMode: 'bypassPermissions',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': true },
      effortByModel: { 'gpt-5-4': 'high' },
      providerModelMemory: {
        'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: {} },
      },
      agentDeviceModelMemory: {
        'peer-mac-1': {
          'codex:openai': { effortByModel: { 'gpt-5-4': 'max' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: { 'gpt-5-4': true } },
        },
      },
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    };
    memory.applyHostProviderModelMemory('owner-a', hostSnapshot.providerModelMemory);
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', hostSnapshot.agentDeviceModelMemory);
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', hostSnapshot);

    expect(draft.getDraft().vendor).toBe('codex');
    expect(draft.getDraft().sourcePinned).toBe(true);
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'plugin-alpha', modelId: 'alpha-1' });
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
  });

  it('Rule 1b: clears local state when complete Host snapshot carries explicit null or empty objects', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');

    draft.patchDraft({
      modelGroup: { type: 'route', id: 'group-local' },
      pluginModel: { pluginId: 'plugin-local', modelId: 'local-1' },
      pluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
    });
    memory.setProviderModelEffort('codex', 'openai', 'gpt-5-4', 'high');
    deviceMemory.setAgentDeviceModelEffort('peer-mac-1', 'codex', 'openai', 'gpt-5-4', 'max');
    deviceMemory.setAgentDeviceModelFast('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);

    const explicitEmptyHost = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: null,
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'medium', providerId: 'openai' },
      },
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    };
    memory.applyHostProviderModelMemory('owner-a', explicitEmptyHost.providerModelMemory);
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', explicitEmptyHost.agentDeviceModelMemory);
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', explicitEmptyHost);

    expect(draft.getDraft().modelGroup).toBeNull();
    expect(draft.getDraft().pluginModel).toBeNull();
    expect(draft.getDraft().pluginEngine).toBeNull();
    expect(draft.getDraft().sourcePinned).toBe(false);
    expect(draft.getDraft().pluginEngineSourcePinned).toBe(false);
    expect(memory.snapshotForSeed('owner-a')).toEqual({});
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')).toEqual({});
  });

  it('Rule 1c: preserves local state for fields omitted by an older Host snapshot', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');

    draft.patchDraft({
      modelGroup: { type: 'route', id: 'group-local' },
      pluginModel: { pluginId: 'plugin-local', modelId: 'local-1' },
      pluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
    });
    memory.setProviderModelEffort('codex', 'openai', 'gpt-5-4', 'high');
    deviceMemory.setAgentDeviceModelEffort('peer-mac-1', 'codex', 'openai', 'gpt-5-4', 'high');
    deviceMemory.setAgentDeviceModelFast('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);
    deviceMemory.setAgentDeviceModelThinking('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);

    const legacyPartialHost: Record<string, unknown> = {
      worktreeEnabled: false,
    };
    memory.applyHostProviderModelMemory('owner-a', legacyPartialHost.providerModelMemory);
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', legacyPartialHost.agentDeviceModelMemory);
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', legacyPartialHost);

    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'group-local' });
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'plugin-local', modelId: 'local-1' });
    expect(draft.getDraft().pluginEngine?.providerId).toBe('acp-plugin:cindy-codex-acp:codex');
    expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    const preservedDevice = deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a');
    expect(preservedDevice?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    expect(preservedDevice?.['peer-mac-1']?.['codex:openai']?.fastByModel['gpt-5-4']).toBe(true);
    expect(preservedDevice?.['peer-mac-1']?.['codex:openai']?.thinkingByModel['gpt-5-4']).toBe(true);
  });

  it('Rule 2a: replays a model change made during import on top of Host snapshot without losing Host preferences', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    try {
      beginHostDefaultsImportRecording('owner-a:1');
      draft.applyLocalBuiltinDraftRoute('cc', { model: 'claude-opus-4-8', providerId: 'anthropic', effort: 'max' });
      memory.setProviderModelEffort('claude-code', 'anthropic', 'claude-opus-4-8', 'max');

      const actions = consumeHostDefaultsImportActions('owner-a:1');
      const hostSnapshot = {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: { 'gpt-5-4': true },
        effortByModel: { 'gpt-5-4': 'high' },
        providerModelMemory: {
          'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: {} },
        },
        agentDeviceModelMemory: {
          'peer-mac-1': {
            'codex:openai': { effortByModel: { 'gpt-5-4': 'max' }, fastByModel: {}, thinkingByModel: {} },
          },
        },
        worktreeEnabled: false,
        worktreeMode: null,
        worktreeCustomized: true,
        windowImported: true,
      };
      memory.applyHostProviderModelMemory('owner-a', hostSnapshot.providerModelMemory);
      deviceMemory.applyHostAgentDeviceModelMemory('owner-a', hostSnapshot.agentDeviceModelMemory);
      draft.applyHostNewMakerDefaultsSnapshot('owner-a', hostSnapshot);
      runHostDefaultsImportReplay(actions);

      expect(draft.getDraft().vendor).toBe('cc');
      expect(draft.getDraft().lastByVendor.cc.model).toBe('claude-opus-4-8');
      expect(draft.getDraft().lastByVendor.cc.effort).toBe('max');
      expect(draft.getDraft().worktreeEnabled).toBe(false);
      expect(draft.getDraft().permissionMode).toBe('auto');
      expect(draft.getDraft().lastByVendor.codex.model).toBe('gpt-5-4');
      expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
      expect(memory.snapshotForSeed('owner-a')?.['claude-code:anthropic']?.effortByModel['claude-opus-4-8']).toBe('max');
      expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('Rule 2b: replays a model-group change made during import without overwriting Host route or unchanged pluginModel', () => {
    draft.setNewMakerDraftOwner('owner-a');
    try {
      beginHostDefaultsImportRecording('owner-a:1');
      draft.patchDraft({ modelGroup: { type: 'route', id: 'group-fast' }, sourcePinned: false });

      const actions = consumeHostDefaultsImportActions('owner-a:1');
      draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedOverlay: { modelGroupId: null, pluginModel: { pluginId: 'plugin-host', modelId: 'host-1' } },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: {},
        effortByModel: {},
        worktreeEnabled: false,
        worktreeMode: null,
        worktreeCustomized: true,
        windowImported: true,
      });
      runHostDefaultsImportReplay(actions);

      expect(draft.getDraft().vendor).toBe('codex');
      expect(draft.getDraft().lastByVendor.codex.model).toBe('gpt-5-4');
      expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'group-fast' });
      expect(draft.getDraft().sourcePinned).toBe(false);
      expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'plugin-host', modelId: 'host-1' });
      expect(draft.getDraft().worktreeEnabled).toBe(false);
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('Rule 2c: replays plugin-engine effort tuning via updatePluginEngineEffortIfCurrent without resurrecting stale engine', () => {
    draft.setNewMakerDraftOwner('owner-a');
    try {
      draft.applyPluginEngineDraftRoute({
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        modelId: 'gpt-5-4',
        effort: 'medium',
      });
      beginHostDefaultsImportRecording('owner-a:1');
      expect(
        draft.updatePluginEngineEffortIfCurrent(
          {
            providerId: 'acp-plugin:cindy-codex-acp:codex',
            modelId: 'gpt-5-4',
            effort: 'high',
            fastMode: true,
          },
          { modelGroupId: null, modelGroupDeviceId: null, sourcePinned: true },
        ),
      ).toBe(true);
      const actions = consumeHostDefaultsImportActions('owner-a:1');

      draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: { codex: { model: 'gpt-5-4', effort: 'medium', providerId: 'openai' } },
        modelChosenByVendor: { codex: true },
        fastModeByModel: {},
        effortByModel: {},
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      });
      runHostDefaultsImportReplay(actions);
      expect(draft.getDraft().pluginEngine).toBeNull();
      expect(draft.getDraft().vendor).toBe('codex');

      draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
        selectedRoute: null,
        selectedAppDefaultRoute: {
          harness: 'acp',
          providerId: 'acp-plugin:cindy-codex-acp:codex',
          model: 'gpt-5-4',
          effort: 'medium',
          fastMode: false,
        },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: {
          providerId: 'acp-plugin:cindy-codex-acp:codex',
          modelId: 'gpt-5-4',
          effort: 'medium',
        },
        lastByVendor: {},
        modelChosenByVendor: {},
        fastModeByModel: {},
        effortByModel: {},
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      });
      runHostDefaultsImportReplay(actions);
      expect(draft.getDraft().pluginEngine).toMatchObject({
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        modelId: 'gpt-5-4',
        effort: 'high',
        fastMode: true,
      });
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('Rule 2d: replays multiple consecutive edits made during import in chronological order', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    try {
      beginHostDefaultsImportRecording('owner-a:1');
      draft.setWorktreePreference(false);
      draft.setDraftPermissionMode('bypassPermissions');
      draft.setEffortForModel('claude-sonnet-4-6', 'high');
      draft.setEffortForModel('claude-sonnet-4-6', 'max');
      deviceMemory.setAgentDeviceModelEffort('peer-mac-2', 'codex', 'openai', 'gpt-5-4', 'high');

      const actions = consumeHostDefaultsImportActions('owner-a:1');
      const hostSnapshot = {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'medium', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: { 'gpt-5-4': true },
        effortByModel: { 'gpt-5-4': 'medium' },
        providerModelMemory: {
          'codex:openai': { effortByModel: { 'gpt-5-4': 'medium' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: {} },
        },
        agentDeviceModelMemory: {
          'peer-mac-1': {
            'codex:openai': { effortByModel: { 'gpt-5-4': 'low' }, fastByModel: {}, thinkingByModel: {} },
          },
        },
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      };
      memory.applyHostProviderModelMemory('owner-a', hostSnapshot.providerModelMemory);
      deviceMemory.applyHostAgentDeviceModelMemory('owner-a', hostSnapshot.agentDeviceModelMemory);
      draft.applyHostNewMakerDefaultsSnapshot('owner-a', hostSnapshot);
      runHostDefaultsImportReplay(actions);

      expect(draft.getDraft().worktreeEnabled).toBe(false);
      expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
      expect(draft.getDraft().effortByModel['claude-sonnet-4-6']).toBe('max');
      expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('medium');
      expect(draft.getDraft().fastModeByModel['gpt-5-4']).toBe(true);
      expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('medium');
      const devMem = deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a');
      expect(devMem?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('low');
      expect(devMem?.['peer-mac-2']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('preserves active remote deviceLink task target and workspace fields when hydrating Host defaults', () => {
    draft.setNewMakerDraftOwner('owner-a');
    draft.patchDraft({
      deviceLinkDeviceId: 'peer-mac-remote',
      deviceLinkDeviceName: 'Studio Mac',
      workingDir: '/Users/peer/project-a',
      extraDirs: ['/Users/peer/extra'],
      writableDirs: ['/Users/peer/writable'],
    });
    expect(draft.getDraft().deviceLinkDeviceId).toBe('peer-mac-remote');
    expect(draft.getDraft().workingDir).toBe('/Users/peer/project-a');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': true },
      effortByModel: { 'gpt-5-4': 'high' },
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    });

    const after = draft.getDraft();
    expect(after.deviceLinkDeviceId).toBe('peer-mac-remote');
    expect(after.deviceLinkDeviceName).toBe('Studio Mac');
    expect(after.workingDir).toBe('/Users/peer/project-a');
    expect(after.extraDirs).toEqual(['/Users/peer/extra']);
    expect(after.writableDirs).toEqual(['/Users/peer/writable']);
    expect(after.vendor).toBe('codex');
    expect(after.worktreeEnabled).toBe(false);
    expect(after.permissionMode).toBe('auto');
  });

  it('preserves edits made before, during, and after a failed importFromWindow and replays them onto an already-migrated Host snapshot on reconnect', async () => {
    let rejectFirstImport: ((reason?: unknown) => void) | null = null;
    let attempt = 0;
    const hostSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'default',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'low', permissionMode: 'default', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': false },
      effortByModel: { 'gpt-5-4': 'low' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    };
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    const importFromWindow = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<Record<string, unknown>>((_resolve, reject) => {
          rejectFirstImport = reject;
        });
      }
      return Promise.resolve(hostSnapshot);
    });
    const getSnapshot = vi.fn(async () => hostSnapshot);
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);

    draft.setWorktreePreference(false);
    expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(false);

    const firstAttempt = hydrateHostNewMakerDefaults(true);
    draft.setEffortForModel('gpt-5-4', 'high');
    rejectFirstImport!(new Error('host offline'));
    expect(await firstAttempt).toBe(false);
    expect(syncNewMakerDraft).not.toHaveBeenCalled();

    draft.setDraftPermissionMode('bypassPermissions');
    syncNewMakerPrefs(undefined, true);
    expect(syncNewMakerDraft).not.toHaveBeenCalled();

    expect(await hydrateHostNewMakerDefaults(false)).toBe(true);
    expect(importFromWindow).toHaveBeenCalledTimes(2);
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('high');
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    const syncedPayload = syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(syncedPayload.permissionMode).toBe('bypassPermissions');
    expect(syncedPayload.worktreeEnabled).toBe(false);
    expect((syncedPayload.effortByModel as Record<string, string>)['gpt-5-4']).toBe('high');
  });

  it('clears recorded pre-import edits when switching accounts before first hydration succeeds', async () => {
    const ownerBSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'medium', permissionMode: 'auto', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: {},
      effortByModel: { 'gpt-5-4': 'medium' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: true,
      windowImported: true,
    };
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    const importFromWindow = vi.fn()
      .mockRejectedValueOnce(new Error('offline during owner-a'))
      .mockResolvedValueOnce(ownerBSnapshot);
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot: vi.fn(async () => ownerBSnapshot), onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);
    draft.setWorktreePreference(false);
    draft.setDraftPermissionMode('bypassPermissions');
    draft.setEffortForModel('gpt-5-4', 'max');
    expect(await hydrateHostNewMakerDefaults(true)).toBe(false);

    draft.setNewMakerDraftOwner('owner-b');
    memory.setProviderModelMemoryOwner('owner-b');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-b');
    setDataOwnerGeneration('owner-b', 2);

    expect(await hydrateHostNewMakerDefaults(true)).toBe(true);
    expect(draft.getDraft().worktreeEnabled).toBe(true);
    expect(draft.getDraft().permissionMode).toBe('auto');
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('medium');
    expect(syncNewMakerDraft).not.toHaveBeenCalled();
  });

  it('allows secondary and sidebar windows to hydrate via getSnapshot and sync local edits directly to Host without calling importFromWindow', async () => {
    for (const search of ['?secondaryWindow=1', '?sidebarWindow=1']) {
      __resetHostNewMakerDefaultsSyncForTests();
      dataOwnerGenerationTesting.reset();
      draft.__resetForTest();
      memory.__resetForTest();
      deviceMemory.__resetForTest();
      memStorage.clear();

      const hostSnapshot = {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'medium', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: {},
        effortByModel: { 'gpt-5-4': 'medium' },
        providerModelMemory: {},
        agentDeviceModelMemory: {},
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      };
      const importFromWindow = vi.fn(async () => hostSnapshot);
      const getSnapshot = vi.fn(async () => hostSnapshot);
      const syncNewMakerDraft = vi.fn();
      const syncDesktopCcPrefs = vi.fn();
      vi.stubGlobal('window', {
        localStorage: memStorage,
        location: { search },
        electronAPI: {
          hostClientMode: true,
          hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
          syncNewMakerDraft,
          syncDesktopCcPrefs,
        },
      });

      draft.setNewMakerDraftOwner('owner-a');
      memory.setProviderModelMemoryOwner('owner-a');
      deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
      setDataOwnerGeneration('owner-a', 1);
      syncHostDefaultsRecordingForOwner();

      expect(await hydrateHostNewMakerDefaults(true)).toBe(true);
      expect(importFromWindow).not.toHaveBeenCalled();
      expect(getSnapshot).toHaveBeenCalledTimes(1);
      expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(true);

      draft.setDraftPermissionMode('bypassPermissions');
      syncNewMakerPrefs(undefined, true);
      expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
      expect((syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>).permissionMode).toBe('bypassPermissions');
    }
  });

  it('secondary window waits for primary window migration before adopting Host snapshot, then replays its edits and syncs to Host', async () => {
    let migrated = false;
    const emptyUnimportedSnapshot = {
      selectedRoute: null,
      selectedAppDefaultRoute: null,
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: null,
      selectedPluginEngine: null,
      lastByVendor: {},
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: false,
    };
    const migratedSnapshot = {
      ...emptyUnimportedSnapshot,
      permissionMode: 'auto',
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    };
    const importFromWindow = vi.fn();
    const getSnapshot = vi.fn(async () => (migrated ? migratedSnapshot : emptyUnimportedSnapshot));
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '?secondaryWindow=1' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    draft.setWorktreePreference(false);
    setDataOwnerGeneration('owner-a', 1);

    draft.setEffortForModel('gpt-5-4', 'max');
    expect(await hydrateHostNewMakerDefaults(true)).toBe(false);
    expect(importFromWindow).not.toHaveBeenCalled();
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(false);
    expect(syncNewMakerDraft).not.toHaveBeenCalled();

    migrated = true;
    expect(await hydrateHostNewMakerDefaults(false)).toBe(true);
    expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(true);
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().permissionMode).toBe('auto');
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('max');
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    expect((syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>).effortByModel).toMatchObject({ 'gpt-5-4': 'max' });
  });

  it('refetches the latest Host snapshot when an onChanged refresh arrives during an in-flight importFromWindow', async () => {
    let resolveImport: ((snap: Record<string, unknown>) => void) | null = null;
    const staleImportSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: { codex: { model: 'gpt-5-4', effort: 'low', permissionMode: 'auto', providerId: 'openai' } },
      modelChosenByVendor: { codex: true },
      fastModeByModel: {},
      effortByModel: { 'gpt-5-4': 'low' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: true,
      windowImported: true,
    };
    const newerHostSnapshot = {
      ...staleImportSnapshot,
      permissionMode: 'bypassPermissions',
      lastByVendor: { codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' } },
      effortByModel: { 'gpt-5-4': 'high' },
    };
    const importFromWindow = vi.fn(() => new Promise<Record<string, unknown>>((resolve) => {
      resolveImport = resolve;
    }));
    const getSnapshot = vi.fn(async () => newerHostSnapshot);
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);

    const importPromise = hydrateHostNewMakerDefaults(true);
    expect(await hydrateHostNewMakerDefaults(false)).toBe(false);
    draft.setWorktreePreference(false);
    resolveImport!(staleImportSnapshot);

    expect(await importPromise).toBe(true);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('high');
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    const synced = syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(synced.permissionMode).toBe('bypassPermissions');
    expect(synced.worktreeEnabled).toBe(false);
  });

  it('preserves explicit selectedOverlay.pluginModel alongside remote device or ACP routes in Host snapshots', () => {
    draft.setNewMakerDraftOwner('owner-a');
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: null,
      selectedAppDefaultRoute: {
        harness: 'codex',
        providerId: 'openai',
        model: 'gpt-5-4',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'peer-mac-1',
      },
      selectedOverlay: {
        modelGroupId: null,
        pluginModel: { pluginId: 'acme.router', modelId: 'auto-smart' },
      },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {},
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    });
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'acme.router', modelId: 'auto-smart' });
    expect(draft.getDraft().remoteModelChoice?.deviceId).toBe('peer-mac-1');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: null,
      selectedAppDefaultRoute: {
        harness: 'acp',
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        model: 'gpt-5-4',
        effort: 'medium',
        fastMode: false,
      },
      selectedOverlay: {
        modelGroupId: null,
        pluginModel: { pluginId: 'acme.router', modelId: 'auto-acp' },
      },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: {
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        modelId: 'gpt-5-4',
        effort: 'medium',
      },
      lastByVendor: {},
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    });
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'acme.router', modelId: 'auto-acp' });
    expect(draft.getDraft().pluginEngine?.providerId).toBe('acp-plugin:cindy-codex-acp:codex');
  });

  it('preserves another window newer workspace and remote target fields in shared storage when hydrating Host defaults', () => {
    draft.setNewMakerDraftOwner('owner-a');
    draft.patchDraft({
      workingDir: '/Users/dash/old-window-dir',
      extraDirs: ['/Users/dash/old-extra'],
      writableDirs: ['/Users/dash/old-writable'],
    });
    const storageKey = 'xdt:newMakerDraft:v1:owner-a';
    const raw = memStorage.getItem(storageKey);
    expect(raw).not.toBeNull();
    const otherWindowRecord = {
      ...(JSON.parse(raw!) as Record<string, unknown>),
      workingDir: '/Users/dash/newer-window-dir',
      extraDirs: ['/Users/dash/newer-extra'],
      writableDirs: ['/Users/dash/newer-writable'],
      deviceLinkDeviceId: 'peer-mac-newer',
      deviceLinkDeviceName: 'Newer Mac',
    };
    memStorage.setItem(storageKey, JSON.stringify(otherWindowRecord));

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'bypassPermissions',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': true },
      effortByModel: { 'gpt-5-4': 'high' },
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    });

    expect(draft.getDraft().workingDir).toBe('/Users/dash/old-window-dir');
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().worktreeEnabled).toBe(false);

    const persisted = JSON.parse(memStorage.getItem(storageKey)!) as Record<string, unknown>;
    expect(persisted.workingDir).toBe('/Users/dash/newer-window-dir');
    expect(persisted.extraDirs).toEqual(['/Users/dash/newer-extra']);
    expect(persisted.writableDirs).toEqual(['/Users/dash/newer-writable']);
    expect(persisted.deviceLinkDeviceId).toBe('peer-mac-newer');
    expect(persisted.deviceLinkDeviceName).toBe('Newer Mac');
    expect(persisted.permissionMode).toBe('bypassPermissions');
    expect(persisted.worktreeEnabled).toBe(false);
  });

  it('preserves automatic selection for an untouched user after importing built-in fallback route so applySuggestedDefaultTuple still succeeds', async () => {
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    const importFromWindow = vi.fn(async (payload: Record<string, unknown>) => ({
      ...payload,
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      selectedPluginEngine: null,
      worktreeCustomized: false,
      windowImported: true,
    }));
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: {
          importFromWindow,
          getSnapshot: vi.fn(async () => ({})),
          onChanged: vi.fn(() => () => {}),
        },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('brand-new-owner');
    memory.setProviderModelMemoryOwner('brand-new-owner');
    deviceMemory.setAgentDeviceModelMemoryOwner('brand-new-owner');
    setDataOwnerGeneration('brand-new-owner', 1);

    expect(draft.getDraft().defaultTupleCustomized).toBe(false);
    expect(await hydrateHostNewMakerDefaults(true)).toBe(true);
    expect(importFromWindow).toHaveBeenCalledTimes(1);
    expect(draft.getDraft().defaultTupleCustomized).toBe(false);
    expect(draft.getDraft().defaultTupleSelectionCustomized).toBe(false);
    expect(draft.getDraft().sourcePinned).toBe(false);

    expect(
      draft.applySuggestedDefaultTuple({
        vendor: 'codex',
        model: 'gpt-5-4',
        providerId: 'openai',
        effort: 'high',
      }),
    ).toBe(true);
    expect(draft.getDraft().vendor).toBe('codex');
    expect(draft.getDraft().lastByVendor.codex.model).toBe('gpt-5-4');
    expect(draft.getDraft().lastByVendor.codex.providerId).toBe('openai');
  });

  it('keeps and applies successful importFromWindow snapshot when a concurrent follow-up getSnapshot refresh fails', async () => {
    let resolveImport: ((snap: Record<string, unknown>) => void) | null = null;
    const importedSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'bypassPermissions',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: {},
      effortByModel: { 'gpt-5-4': 'high' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    };
    const importFromWindow = vi.fn(() => new Promise<Record<string, unknown>>((resolve) => {
      resolveImport = resolve;
    }));
    const getSnapshot = vi.fn(async () => {
      throw new Error('transient refresh error');
    });
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);

    const importPromise = hydrateHostNewMakerDefaults(true);
    expect(await hydrateHostNewMakerDefaults(false)).toBe(false);
    resolveImport!(importedSnapshot);

    expect(await importPromise).toBe(true);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(true);
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().worktreeEnabled).toBe(false);
  });

  it('does not schedule a deferred pre-persist refresh that overwrites replayed edits after import syncs them to Host', async () => {
    let resolveImport: ((snap: Record<string, unknown>) => void) | null = null;
    const staleHostSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'low', permissionMode: 'auto', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: {},
      effortByModel: { 'gpt-5-4': 'low' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: true,
      windowImported: true,
    };
    const importFromWindow = vi.fn(() => new Promise<Record<string, unknown>>((resolve) => {
      resolveImport = resolve;
    }));
    const getSnapshot = vi.fn(async () => {
      void hydrateHostNewMakerDefaults(false);
      return staleHostSnapshot;
    });
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);

    const importPromise = hydrateHostNewMakerDefaults(true);
    expect(await hydrateHostNewMakerDefaults(false)).toBe(false);
    draft.setWorktreePreference(false);
    draft.setDraftPermissionMode('bypassPermissions');
    resolveImport!(staleHostSnapshot);

    expect(await importPromise).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(getSnapshot).toHaveBeenCalledTimes(4);
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
  });

  it('re-hydrating after mobile changes the selected harness model keeps model B and writes model B back to Host', async () => {
    const afterDesktopImportA = {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', permissionMode: 'auto', providerId: 'anthropic' },
      },
      modelChosenByVendor: { cc: true },
      fastModeByModel: { 'claude-sonnet-4-6': false },
      effortByModel: { 'claude-sonnet-4-6': 'medium' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: true,
      windowImported: true,
    };
    const afterMobileSelectsB = {
      ...afterDesktopImportA,
      selectedRoute: { harness: 'claude', providerId: 'openrouter', model: 'claude-opus-4-6', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'openrouter', model: 'claude-opus-4-6', effort: 'high', fastMode: true },
      lastByVendor: {
        cc: { model: 'claude-opus-4-6', effort: 'high', permissionMode: 'auto', providerId: 'openrouter' },
      },
      fastModeByModel: { 'claude-sonnet-4-6': false, 'claude-opus-4-6': true },
      effortByModel: { 'claude-sonnet-4-6': 'medium', 'claude-opus-4-6': 'high' },
    };
    let currentHostSnapshot = afterDesktopImportA;
    const importFromWindow = vi.fn(async () => currentHostSnapshot);
    const getSnapshot = vi.fn(async () => currentHostSnapshot);
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    draft.switchVendor('cc');
    draft.patchVendorPrefs('cc', { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' });
    setDataOwnerGeneration('owner-a', 1);

    expect(await hydrateHostNewMakerDefaults(true)).toBe(true);
    expect(draft.getDraft().lastByVendor.cc.model).toBe('claude-sonnet-4-6');

    currentHostSnapshot = afterMobileSelectsB;
    __resetHostNewMakerDefaultsSyncForTests();
    setDataOwnerGeneration('owner-a', 1);

    expect(await hydrateHostNewMakerDefaults(true)).toBe(true);
    expect(draft.getDraft().lastByVendor.cc.model).toBe('claude-opus-4-6');
    expect(draft.getDraft().lastByVendor.cc.providerId).toBe('openrouter');
    expect(draft.getDraft().lastByVendor.cc.effort).toBe('high');
    expect(draft.getDraft().fastModeByModel['claude-opus-4-6']).toBe(true);

    draft.setWorktreePreference(false);
    syncNewMakerPrefs(undefined, true);
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    const writtenBack = syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>;
    expect((writtenBack.lastByVendor as Record<string, Record<string, unknown>>).cc.model).toBe('claude-opus-4-6');
    expect((writtenBack.selectedRoute as Record<string, unknown>).model).toBe('claude-opus-4-6');
    expect((writtenBack.selectedAppDefaultRoute as Record<string, unknown>).model).toBe('claude-opus-4-6');
  });
});
