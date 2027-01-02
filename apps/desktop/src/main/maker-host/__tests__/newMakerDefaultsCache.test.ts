import { beforeEach, describe, expect, it } from 'vitest';

import {
  getGroupAssistantPluginSelection,
  getNewMakerRemoteModelTuning,
  getNewTaskDraftSelection,
  getNewBotDefaultPermissionMode,
  getSelectedAppDefaultOverlay,
  getSelectedAppDefaultRoute,
  getSelectedNewMakerPermissionMode,
  setWorkerCreationPrefsCache,
  getWorkerCreationSelection,
  getSelectedNewMakerRoute,
  getRemoteNewMakerDefaults,
  getRemoteNewMakerDefaultsByVendor,
  resolveRemoteAgentDeviceDraftPref,
  getThinkingEnabledFromMemory,
  getWorkerDefaultsFromNewMaker,
  setNewMakerDraftCache,
  syncNewMakerDraftCache,
  getNewMakerModelTuning,
  setProviderModelMemoryCache,
  setThinkingEnabledInMemory,
  type NewMakerDraftSnapshot,
} from '../newMakerDefaultsCache.js';

function seed(snapshot: NewMakerDraftSnapshot): void {
  setNewMakerDraftCache(snapshot);
}

describe('getRemoteNewMakerDefaults (device-link 远程草稿镜像)', () => {
  beforeEach(() => {
    seed({
      lastByVendor: {
        cc: {
          model: 'claude-opus-4-8',
          effort: 'xhigh',
          permissionMode: 'bypassPermissions',
          providerId: 'anthropic',
        },
        codex: { model: 'gpt-5.4', effort: 'high' },
      },
      fastModeByModel: { 'claude-opus-4-8': true },
      effortByModel: { 'claude-opus-4-8': 'high' },
    });
  });

  it('返回该 vendor 当前草稿的完整选择(model/effort/fast/permission/source)+ 整张 per-model 记忆表', () => {
    expect(getRemoteNewMakerDefaults('claude-code')).toEqual({
      model: 'claude-opus-4-8',
      effort: 'xhigh',
      fastMode: true,
      permissionMode: 'bypassPermissions',
      providerId: 'anthropic',
      effortByModel: { 'claude-opus-4-8': 'high' },
      fastModeByModel: { 'claude-opus-4-8': true },
      worktreeEnabled: false,
      selectedModelGroup: null,
      selectedPluginEngine: null,
    });
  });

  it('codex vendor 缺 permission/source → 带 undefined / null,不串 cc 的值;两张 map 跨 vendor 整表透传', () => {
    expect(getRemoteNewMakerDefaults('codex')).toEqual({
      model: 'gpt-5.4',
      effort: 'high',
      fastMode: false,
      permissionMode: undefined,
      providerId: null,
      effortByModel: { 'claude-opus-4-8': 'high' },
      fastModeByModel: { 'claude-opus-4-8': true },
      worktreeEnabled: false,
      selectedModelGroup: null,
      selectedPluginEngine: null,
    });
  });

  it('effort 缺 lastByVendor 值时退回 effortByModel', () => {
    seed({
      lastByVendor: { cc: { model: 'claude-opus-4-8' } },
      fastModeByModel: {},
      effortByModel: { 'claude-opus-4-8': 'high' },
    });
    expect(getRemoteNewMakerDefaults('claude-code').effort).toBe('high');
  });

  it('该 vendor 无草稿 model → 只回 vendor 无关字段(控制端按 capabilities 默认兜底)', () => {
    seed({ lastByVendor: {}, fastModeByModel: {}, effortByModel: {} });
    expect(getRemoteNewMakerDefaults('claude-code')).toEqual({
      worktreeEnabled: false,
      selectedModelGroup: null,
      selectedPluginEngine: null,
    });
  });

  it('worktreeEnabled 勾选记忆:vendor 无关,该 vendor 无草稿 model 的早返回也必须携带', () => {
    seed({ lastByVendor: {}, fastModeByModel: {}, effortByModel: {}, worktreeEnabled: true });
    expect(getRemoteNewMakerDefaults('claude-code')).toEqual({
      worktreeEnabled: true,
      selectedModelGroup: null,
      selectedPluginEngine: null,
    });
    expect(getRemoteNewMakerDefaults('codex')).toEqual({
      worktreeEnabled: true,
      selectedModelGroup: null,
      selectedPluginEngine: null,
    });
  });

  it('mirrors local custom and expanded model groups across all vendors in getRemoteNewMakerDefaults', () => {
    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      selectedModelGroup: { type: 'route', id: 'route-fast' },
    });
    expect(getRemoteNewMakerDefaults('claude-code').selectedModelGroup).toEqual({ type: 'route', id: 'route-fast' });
    expect(getRemoteNewMakerDefaultsByVendor().pi.selectedModelGroup).toEqual({ type: 'route', id: 'route-fast' });

    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      selectedModelGroup: { type: 'route', id: 'src:anthropic:opus' },
    });
    expect(getRemoteNewMakerDefaults('claude-code').selectedModelGroup).toEqual({ type: 'route', id: 'src:anthropic:opus' });
    expect(getRemoteNewMakerDefaultsByVendor().codex.selectedModelGroup).toEqual({ type: 'route', id: 'src:anthropic:opus' });

    for (const excluded of [
      { type: 'route' as const, id: 'auto:anthropic' },
      { type: 'route' as const, id: 'route-fast', deviceId: 'studio-mac' },
      { type: 'route' as const, id: 'src:anthropic:opus', deviceId: 'studio-mac' },
    ]) {
      seed({
        lastByVendor: {},
        fastModeByModel: {},
        effortByModel: {},
        selectedModelGroup: excluded,
      });
      expect(getRemoteNewMakerDefaults('codex').selectedModelGroup).toBeNull();
    }
  });

  it('mirrors validated selectedPluginEngine across all vendors and drops malformed entries', () => {
    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        effort: 'high',
        deviceId: 'studio-mac',
      },
    });
    const expected = {
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
      deviceId: 'studio-mac',
    };
    expect(getRemoteNewMakerDefaults('claude-code').selectedPluginEngine).toEqual(expected);
    expect(getRemoteNewMakerDefaultsByVendor().codex.selectedPluginEngine).toEqual(expected);

    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        effort: 'invalid-effort' as 'high',
      },
    });
    expect(getRemoteNewMakerDefaults('pi').selectedPluginEngine).toEqual({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
    });

    for (const invalid of [
      { providerId: 'anthropic', modelId: 'claude-opus-4-6' },
      { providerId: 'acp-plugin:agy-plugin:agy', modelId: '   ' },
    ]) {
      seed({
        lastByVendor: {},
        fastModeByModel: {},
        effortByModel: {},
        selectedPluginEngine: invalid,
      });
      expect(getRemoteNewMakerDefaults('claude-code').selectedPluginEngine).toBeNull();
    }

    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        permissionMode: 'bypassPermissions',
        effort: 'high',
      },
    });
    expect(getRemoteNewMakerDefaults('claude-code').selectedPluginEngine).toEqual({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      permissionMode: 'bypassPermissions',
      effort: 'high',
    });

    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      permissionMode: 'bypassPermissions',
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
      },
    });
    expect(getRemoteNewMakerDefaults('codex')).toMatchObject({
      permissionMode: 'bypassPermissions',
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        permissionMode: 'bypassPermissions',
      },
    });

    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      permissionMode: 'acceptEdits',
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        permissionMode: 'bogus' as 'ask',
      },
    });
    expect(getRemoteNewMakerDefaults('claude-code').permissionMode).toBe('acceptEdits');
    expect(getRemoteNewMakerDefaults('codex').permissionMode).toBe('ask');
    expect(getRemoteNewMakerDefaults('claude-code').selectedPluginEngine).toEqual({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      permissionMode: 'acceptEdits',
    });

    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        permissionMode: 'bogus' as 'ask',
      },
    });
    expect(getRemoteNewMakerDefaults('claude-code').selectedPluginEngine).toEqual({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
    });

    const owner = { dataOwnerId: 'P', ownerGeneration: 1 };
    expect(syncNewMakerDraftCache({
      ownerStamp: owner,
      permissionMode: 'plan',
      selectedPluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        permissionMode: 'plan',
      },
      lastByVendor: {
        cc: { model: 'claude-opus-4-8', permissionMode: 'plan' },
        codex: { model: 'gpt-5.4', permissionMode: 'acceptEdits' },
        pi: { model: 'qwen3', permissionMode: 'bogus' },
      },
      fastModeByModel: {},
      effortByModel: {},
    }, owner, 'P:1', false)).toBe(true);
    expect(getSelectedNewMakerPermissionMode('P:1')).toBe('plan');
    expect(getRemoteNewMakerDefaults('claude-code').selectedPluginEngine).toEqual({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
    });
    expect(getRemoteNewMakerDefaults('claude-code').permissionMode).toBeUndefined();
    expect(getRemoteNewMakerDefaults('codex').permissionMode).toBe('ask');
    expect(getRemoteNewMakerDefaults('pi').permissionMode).toBeUndefined();
  });

  it('每个 vendor 槽都带被控端新建任务当前的引擎，控制端据此跟随', () => {
    seed({
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-opus-4-8', effort: 'high', fastMode: false },
      lastByVendor: { cc: { model: 'claude-opus-4-8' }, pi: { model: 'qwen3' } },
      fastModeByModel: {},
      effortByModel: {},
    });
    expect(getRemoteNewMakerDefaults('pi').selectedAgentKind).toBe('claude-code');
    expect(getRemoteNewMakerDefaultsByVendor().codex.selectedAgentKind).toBe('claude-code');
  });

  it('被控端默认模型运行在其他 Agent 设备上时，镜像该选择与引擎，供控制端跟随到同一模型', () => {
    const owner = { dataOwnerId: 'E', ownerGeneration: 1 };
    const shareDeviceId = 'share:40e7a801-4437-4b5e-b33e-52aff6a8fc81';
    expect(syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedAppDefaultRoute: {
        harness: 'claude',
        providerId: 'anthropic-sub-44037dfa',
        model: 'claude-opus-5-5',
        effort: 'medium',
        fastMode: false,
        agentDeviceId: shareDeviceId,
      },
      agentDeviceModelMemory: {
        [shareDeviceId]: {
          'claude-code:anthropic-sub-44037dfa': { effortByModel: { 'claude-opus-5-5': 'xhigh' }, fastByModel: {} },
        },
      },
      lastByVendor: { cc: { model: 'xai/grok-4.6', effort: 'medium', providerId: null } },
      effortByModel: {},
      fastModeByModel: {},
    }, owner, 'E:1', false)).toBe(true);

    const expected = {
      deviceId: shareDeviceId,
      providerId: 'anthropic-sub-44037dfa',
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      fastMode: false,
    };
    expect(getRemoteNewMakerDefaults('claude-code')).toMatchObject({
      model: 'xai/grok-4.6',
      providerId: null,
      selectedAgentKind: 'claude-code',
      selectedAgentDevice: expected,
    });
    expect(getRemoteNewMakerDefaultsByVendor().claudeCode.selectedAgentDevice).toEqual(expected);
    expect(getRemoteNewMakerDefaults('codex').selectedAgentDevice).toBeUndefined();
    expect(getRemoteNewMakerDefaults('pi').selectedAgentDevice).toBeUndefined();
    expect(getRemoteNewMakerDefaults('codex').selectedAgentKind).toBe('claude-code');
  });

  it('本机备用路由与跨设备应用默认路由引擎不同时，selectedAgentKind 优先回报应用默认路由的引擎', () => {
    const owner = { dataOwnerId: 'E2', ownerGeneration: 1 };
    const shareDeviceId = 'share:40e7a801-4437-4b5e-b33e-52aff6a8fc81';
    expect(syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedRoute: {
        harness: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        effort: 'medium',
        fastMode: false,
      },
      selectedAppDefaultRoute: {
        harness: 'claude',
        providerId: 'anthropic-sub-44037dfa',
        model: 'claude-opus-5-5',
        effort: 'xhigh',
        fastMode: false,
        agentDeviceId: shareDeviceId,
      },
      lastByVendor: {
        cc: { model: 'xai/grok-4.6', effort: 'medium', providerId: null },
        codex: { model: 'gpt-5.4', effort: 'medium', providerId: 'openai' },
      },
      effortByModel: {},
      fastModeByModel: {},
    }, owner, 'E2:1', false)).toBe(true);

    expect(getRemoteNewMakerDefaults('codex').selectedAgentKind).toBe('claude-code');
    expect(getRemoteNewMakerDefaults('claude-code')).toMatchObject({
      selectedAgentKind: 'claude-code',
      selectedAgentDevice: {
        deviceId: shareDeviceId,
        providerId: 'anthropic-sub-44037dfa',
        model: 'claude-opus-5-5',
        effort: 'xhigh',
        fastMode: false,
      },
    });
  });

  it('selectedAgentDevice 没有该设备的记忆时沿用路由自带的 effort / fastMode', () => {
    const owner = { dataOwnerId: 'F', ownerGeneration: 2 };
    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedAppDefaultRoute: {
        harness: 'pi',
        providerId: 'openai',
        model: 'gpt-5.4',
        effort: 'high',
        fastMode: 'ultrafast',
        agentDeviceId: 'studio-mac',
      },
      lastByVendor: {},
      effortByModel: {},
      fastModeByModel: {},
    }, owner, 'F:2', false);

    expect(getRemoteNewMakerDefaults('pi').selectedAgentDevice).toEqual({
      deviceId: 'studio-mac',
      providerId: 'openai',
      model: 'gpt-5.4',
      effort: 'high',
      fastMode: 'ultrafast',
    });
  });

  it('插件引擎默认与被控端本机默认都不提供 selectedAgentDevice', () => {
    const owner = { dataOwnerId: 'G', ownerGeneration: 3 };
    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedAppDefaultRoute: {
        harness: 'acp',
        providerId: 'acp-plugin:agy:agy',
        model: 'gemini-3-pro',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'imac-1',
      },
      lastByVendor: {},
      effortByModel: {},
      fastModeByModel: {},
    }, owner, 'G:3', false);
    expect(getRemoteNewMakerDefaults('claude-code').selectedAgentDevice).toBeUndefined();
    expect(getRemoteNewMakerDefaults('claude-code').selectedAgentKind).toBeUndefined();

    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedAppDefaultRoute: {
        harness: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        effort: 'high',
        fastMode: false,
      },
      lastByVendor: {},
      effortByModel: {},
      fastModeByModel: {},
    }, owner, 'G:3', false);
    expect(getRemoteNewMakerDefaults('codex').selectedAgentDevice).toBeUndefined();
    expect(getRemoteNewMakerDefaults('codex').selectedAgentKind).toBe('codex');
  });

  it('Agent 设备 ID 不符合分享设备命名规则时不提供 selectedAgentDevice', () => {
    const owner = { dataOwnerId: 'H', ownerGeneration: 4 };
    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedAppDefaultRoute: {
        harness: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'share:_invalid',
      },
      lastByVendor: {},
      effortByModel: {},
      fastModeByModel: {},
    }, owner, 'H:4', false);
    expect(getRemoteNewMakerDefaults('codex').selectedAgentDevice).toBeUndefined();
  });

  it('镜像每个 vendor 的显式模型选择状态，供控制端决定是否应用区域默认', () => {
    seed({
      lastByVendor: {
        cc: { model: 'claude-opus-4-8' },
        pi: { model: 'claude-sonnet-4-6' },
      },
      modelChosenByVendor: { cc: false, pi: true },
      fastModeByModel: {},
      effortByModel: {},
    });

    expect(getRemoteNewMakerDefaults('claude-code')).toMatchObject({
      model: 'claude-opus-4-8',
      modelChosenByUser: false,
    });
    expect(getRemoteNewMakerDefaults('pi')).toMatchObject({
      model: 'claude-sonnet-4-6',
      modelChosenByUser: true,
    });
  });

  it('草稿变更广播快照始终包含 claude-code、codex、pi 三个槽', () => {
    seed({
      lastByVendor: { pi: { model: 'claude-sonnet-4-6' } },
      modelChosenByVendor: { pi: false },
      fastModeByModel: {},
      effortByModel: {},
    });

    const snapshot = getRemoteNewMakerDefaultsByVendor();
    expect(Object.keys(snapshot)).toEqual(['claudeCode', 'codex', 'pi']);
    expect(snapshot.pi).toMatchObject({
      model: 'claude-sonnet-4-6',
      modelChosenByUser: false,
    });
  });

  it('reads thinkingEnabled from the provider model memory mirror', () => {
    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: {},
        fastByModel: {},
        thinkingByModel: { 'qwen3.8:27b-mxfp8': false },
      },
    });
    expect(
      getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8'),
    ).toBe(false);
    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'gpt-oss:20b')).toBeUndefined();
    expect(getThinkingEnabledFromMemory('pi', null, 'qwen3.8:27b-mxfp8')).toBeUndefined();
  });

  it('writes a single thinking switch into the mirror without dropping other entries', () => {
    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: { 'qwen3.8:27b-mxfp8': 'high' },
        fastByModel: { 'qwen3.8:27b-mxfp8': true },
        thinkingByModel: { 'qwen3.8:27b-mxfp8': false },
      },
      'codex:openai': { effortByModel: {}, fastByModel: {} },
    });

    setThinkingEnabledInMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8', true);

    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(true);
    expect(getThinkingEnabledFromMemory('codex', 'openai', 'gpt-5')).toBeUndefined();

    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: { 'qwen3.8:27b-mxfp8': 'high' },
        fastByModel: { 'qwen3.8:27b-mxfp8': true },
        thinkingByModel: { 'qwen3.8:27b-mxfp8': true },
      },
    });
    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(true);
  });

  it('keeps a committed thinking switch across a stale full-snapshot push until the renderer catches up', () => {
    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: {},
        fastByModel: {},
        thinkingByModel: { 'qwen3.8:27b-mxfp8': true },
      },
    });
    setThinkingEnabledInMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8', false);

    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: {},
        fastByModel: {},
        thinkingByModel: { 'qwen3.8:27b-mxfp8': true },
      },
    });
    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(false);

    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': { effortByModel: {}, fastByModel: {} },
    });
    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(false);

    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: {},
        fastByModel: {},
        thinkingByModel: { 'qwen3.8:27b-mxfp8': false },
      },
    });
    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: {},
        fastByModel: {},
        thinkingByModel: { 'qwen3.8:27b-mxfp8': true },
      },
    });
    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(true);
  });

  it('providerModelMemory 中该模型记住的 effort 优先于旧草稿 effort', () => {
    seed({
      lastByVendor: { cc: { model: 'claude-opus-4-8', effort: 'medium', providerId: 'anthropic' } },
      fastModeByModel: {},
      effortByModel: { 'claude-opus-4-8': 'medium' },
    });
    setProviderModelMemoryCache({
      'claude-code:anthropic': { effortByModel: { 'claude-opus-4-8': 'high' }, fastByModel: {} },
    });
    expect(getRemoteNewMakerDefaults('claude-code').effort).toBe('high');
  });

  it('providerModelMemory 镜像就绪时随返回(device-link 草稿列表行的真实读源)', () => {
    setProviderModelMemoryCache({
      'claude-code:anthropic': { effortByModel: { 'claude-opus-4-8': 'low' }, fastByModel: { 'claude-opus-4-8': true } },
    });
    expect(getRemoteNewMakerDefaults('claude-code').providerModelMemory).toEqual({
      'claude-code:anthropic': { effortByModel: { 'claude-opus-4-8': 'low' }, fastByModel: { 'claude-opus-4-8': true } },
    });
    expect(getRemoteNewMakerDefaults('codex').providerModelMemory).toBeDefined();
  });

  it('collab worker 默认读取会保留 model/effort/fast/provider 路由组合', () => {
    seed({
      lastByVendor: { cc: { model: 'claude-opus-4-8', effort: 'high', permissionMode: 'acceptEdits', providerId: 'xd' } },
      fastModeByModel: { 'claude-opus-4-8': true },
      effortByModel: {},
    });
    expect(getWorkerDefaultsFromNewMaker('claude-code')).toEqual({
      model: 'claude-opus-4-8',
      effort: 'high',
      fastMode: true,
      providerId: 'xd',
    });
  });
});

it('does not reuse the selected default route across owners or older snapshots', () => {
  const selectedRoute = { harness: 'codex' as const, providerId: 'openai', model: 'luna', effort: 'medium', fastMode: false };
  const snapshot = { selectedRoute, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} };
  setNewMakerDraftCache(snapshot, 'owner-a');
  expect(getSelectedNewMakerRoute('owner-a')).toEqual(selectedRoute);
  expect(getSelectedNewMakerRoute('owner-b')).toBeUndefined();
  setNewMakerDraftCache({ lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, 'owner-a');
  expect(getSelectedNewMakerRoute('owner-a')).toBeUndefined();
});

it('scopes the headless new-task draft selection to the owner that pushed it', () => {
  setNewMakerDraftCache({
    lastByVendor: { cc: { model: 'claude-opus-5-5', providerId: 'anthropic' } },
    modelChosenByVendor: { cc: true },
    effortByModel: {},
    fastModeByModel: {},
  }, 'owner-a');
  expect(getNewTaskDraftSelection('owner-a', 'claude-code')).toEqual({
    model: 'claude-opus-5-5', providerId: 'anthropic', chosenByUser: true,
  });
  expect(getNewTaskDraftSelection('owner-b', 'claude-code')).toBeNull();
});

describe('owner-fenced new task and Bot default mirror', () => {
  const owner = { dataOwnerId: 'B', ownerGeneration: 3 };
  const route = { harness: 'codex', model: 'luna', providerId: 'openai', effort: 'medium', fastMode: false } as const;
  const payload = { ownerStamp: owner, selectedRoute: route, lastByVendor: { codex: { model: 'luna' } }, fastModeByModel: {}, effortByModel: {} };
  it('uses one accepted snapshot for ordinary task and Bot defaults', () => {
    expect(syncNewMakerDraftCache(payload, owner, 'B:3', false)).toBe(true);
    expect(getSelectedNewMakerRoute('B:3')).toEqual(route);
    expect(getRemoteNewMakerDefaults('codex').model).toBe('luna');
  });
  it.each([undefined, { dataOwnerId: 'A', ownerGeneration: 3 }, { dataOwnerId: 'B', ownerGeneration: 2 }])('rejects unstamped or late account snapshots: %j', (stamp) => {
    syncNewMakerDraftCache(payload, owner, 'B:3', false);
    expect(syncNewMakerDraftCache({ ...payload, ownerStamp: stamp, selectedRoute: { ...route, model: 'sol' } }, owner, 'B:3', false)).toBe(false);
    expect(getSelectedNewMakerRoute('B:3')).toEqual(route);
  });
  it('rejects a snapshot while the account boundary is pending', () => {
    expect(syncNewMakerDraftCache(payload, owner, 'B:3', true)).toBe(false);
  });
  it('clears the selected route when the current owner clears the default', () => {
    syncNewMakerDraftCache(payload, owner, 'B:3', false);
    syncNewMakerDraftCache({ ...payload, selectedRoute: undefined }, owner, 'B:3', false);
    expect(getSelectedNewMakerRoute('B:3')).toBeUndefined();
  });
});

it('reads remembered tuning only from the matching owner snapshot, with preset-first and source fallbacks', () => {
  const payload = { ownerStamp: { dataOwnerId: 'A', ownerGeneration: 4 }, lastByVendor: {},
    effortByModel: { target: 'medium', old: 'low' }, fastModeByModel: { target: true, old: true },
    providerModelMemory: {
      'codex:provider': { effortByModel: { target: 'low' }, fastByModel: { target: false } },
      'codex:*': { effortByModel: { target: 'high' }, fastByModel: { target: true } },
      'pi:provider': { effortByModel: { target: 'minimal' }, fastByModel: {} },
    } };
  expect(syncNewMakerDraftCache(payload, payload.ownerStamp, 'A:4', false)).toBe(true);
  expect(getNewMakerModelTuning('A:4', 'codex', 'provider', 'target')).toEqual({ effort: 'high', fastMode: true });
  expect(getNewMakerModelTuning('A:4', 'codex', 'other', 'target')).toEqual({ effort: 'high', fastMode: true });
  expect(getNewMakerModelTuning('A:4', 'pi', 'provider', 'target').effort).toBe('minimal');
  expect(getNewMakerModelTuning('A:4', 'codex', 'provider', 'old')).toEqual({ effort: 'low', fastMode: true });
  expect(getNewMakerModelTuning('B:4', 'codex', 'provider', 'target')).toEqual({});
  expect(syncNewMakerDraftCache(payload, { dataOwnerId: 'B', ownerGeneration: 4 }, 'B:4', false)).toBe(false);
  expect(getNewMakerModelTuning('B:4', 'codex', 'provider', 'target')).toEqual({});
});

it('retains a submitted worker route across permission updates and fences old owners', () => {
  const ownerStamp = { dataOwnerId: 'worker-owner', ownerGeneration: 4 };
  const selection = { agent: 'pi' as const, model: 'test', providerId: 'provider', agentDeviceId: null, effort: 'high', fast: false };
  setWorkerCreationPrefsCache({ workerPermissionMode: 'auto', ownerStamp, selection });
  setWorkerCreationPrefsCache({ workerPermissionMode: 'bypassPermissions' });
  expect(getWorkerCreationSelection(ownerStamp)).toEqual(selection);
  expect(getWorkerCreationSelection({ ...ownerStamp, ownerGeneration: 5 })).toBeNull();
  expect(getWorkerCreationSelection({ ...ownerStamp, dataOwnerId: 'other' })).toBeNull();
});

it('projects a remote ACP selection for Group Cindy and retains the local built-in draft', () => {
  const owner = { dataOwnerId: 'C', ownerGeneration: 2 };
  const builtin = { harness: 'codex' as const, providerId: 'openai', model: 'luna', effort: 'medium', fastMode: false };
  expect(syncNewMakerDraftCache({
    ownerStamp: owner,
    selectedRoute: builtin,
    selectedPluginEngine: {
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      deviceId: 'imac-1',
      modelId: 'gemini-3-pro',
      effort: 'high',
      permissionMode: 'auto',
    },
    lastByVendor: {},
    effortByModel: {},
    fastModeByModel: {},
  }, owner, 'C:2', false)).toBe(true);

  expect(getSelectedAppDefaultRoute('C:2')).toEqual({
    harness: 'acp',
    providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    model: 'gemini-3-pro',
    effort: 'high',
    fastMode: false,
    agentDeviceId: 'imac-1',
  });
  expect(getSelectedAppDefaultRoute('other:2')).toBeUndefined();
  expect(getSelectedNewMakerRoute('C:2')).toEqual(builtin);
  expect(getGroupAssistantPluginSelection('C:2')).toEqual({
    providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    model: 'gemini-3-pro',
    effort: 'high',
    fastMode: false,
    permissionMode: 'auto',
    agentDeviceId: 'imac-1',
  });
  expect(getGroupAssistantPluginSelection('other:2')).toBeUndefined();

  expect(syncNewMakerDraftCache({
    ownerStamp: owner,
    selectedRoute: {
      harness: 'acp',
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false,
    },
    lastByVendor: {},
    effortByModel: {},
    fastModeByModel: {},
  }, owner, 'C:2', false)).toBe(true);
  expect(getSelectedNewMakerRoute('C:2')).toBeUndefined();
  expect(getSelectedAppDefaultRoute('C:2')).toEqual({
    harness: 'acp',
    providerId: 'acp-plugin:agy:agy',
    model: 'gemini-3-pro',
    effort: 'high',
    fastMode: false,
  });
  expect(getGroupAssistantPluginSelection('C:2')).toEqual({
    providerId: 'acp-plugin:agy:agy',
    model: 'gemini-3-pro',
    effort: 'high',
    fastMode: false,
    permissionMode: undefined,
  });
});

it('reads a shared ACP app default without a separate plugin draft', () => {
  const owner = { dataOwnerId: 'C', ownerGeneration: 2 };
  const route = { harness: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro',
    effort: 'high', fastMode: false, agentDeviceId: 'share:gemini' };
  expect(syncNewMakerDraftCache({ ownerStamp: owner, selectedAppDefaultRoute: route, permissionMode: 'plan',
    lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'C:2', false)).toBe(true);
  expect(getGroupAssistantPluginSelection('C:2')).toEqual({
    providerId: route.providerId, model: route.model, effort: route.effort, fastMode: false, permissionMode: 'plan', agentDeviceId: route.agentDeviceId,
  });
});

it('preserves local modelGroup when reconstructing an ACP app default route from selectedPluginEngine', () => {
  const owner = { dataOwnerId: 'C', ownerGeneration: 2 };
  expect(syncNewMakerDraftCache({
    ownerStamp: owner,
    selectedPluginEngine: {
      providerId: 'acp-plugin:agy:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    },
    selectedModelGroup: { type: 'route', id: 'acp-first' },
    lastByVendor: {},
    effortByModel: {},
    fastModeByModel: {},
  }, owner, 'C:2', false)).toBe(true);
  expect(getSelectedAppDefaultRoute('C:2')).toEqual({
    harness: 'acp',
    providerId: 'acp-plugin:agy:agy',
    model: 'gemini-3-pro',
    effort: 'high',
    fastMode: false,
    modelGroup: 'acp-first',
  });

  expect(syncNewMakerDraftCache({
    ownerStamp: owner,
    selectedPluginEngine: {
      providerId: 'acp-plugin:agy:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    },
    selectedModelGroup: { type: 'route', id: 'remote-route', deviceId: 'other-mac' },
    lastByVendor: {},
    effortByModel: {},
    fastModeByModel: {},
  }, owner, 'C:2', false)).toBe(true);
  expect(getSelectedAppDefaultRoute('C:2')).toEqual({
    harness: 'acp',
    providerId: 'acp-plugin:agy:agy',
    model: 'gemini-3-pro',
    effort: 'high',
    fastMode: false,
  });
});

it('keeps local built-in fallback isolated from remote app default even when providerId and model match across computers', () => {
  const owner = { dataOwnerId: 'D', ownerGeneration: 5 };
  const localFallback = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'low', fastMode: false };
  const remoteDefault = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: 'ultrafast' as const, agentDeviceId: 'studio-mac' };
  expect(syncNewMakerDraftCache({
    ownerStamp: owner,
    selectedRoute: localFallback,
    selectedAppDefaultRoute: remoteDefault,
    selectedOverlay: { modelGroupId: 'coding', pluginModel: null },
    agentDeviceModelMemory: {
      'studio-mac': {
        'codex:openai': { effortByModel: { 'gpt-5.4': 'high' }, fastByModel: { 'gpt-5.4': 'ultrafast' } },
      },
    },
    lastByVendor: {},
    effortByModel: {},
    fastModeByModel: {},
  }, owner, 'D:5', false)).toBe(true);

  expect(getSelectedAppDefaultRoute('D:5')).toEqual(remoteDefault);
  expect(getSelectedNewMakerRoute('D:5')).toEqual(localFallback);
  expect(getSelectedNewMakerRoute('D:5')?.agentDeviceId).toBeUndefined();
  expect(getSelectedAppDefaultOverlay('D:5')).toEqual({ modelGroupId: 'coding', pluginModel: null });
  expect(getNewMakerRemoteModelTuning('D:5', 'studio-mac', 'codex', 'openai', 'gpt-5.4')).toEqual({
    effort: 'high',
    fastMode: 'ultrafast',
  });
  expect(getNewMakerRemoteModelTuning('other:5', 'studio-mac', 'codex', 'openai', 'gpt-5.4')).toEqual({});

  expect(syncNewMakerDraftCache({
    ownerStamp: owner,
    selectedRoute: remoteDefault,
    selectedAppDefaultRoute: remoteDefault,
    lastByVendor: {},
    effortByModel: {},
    fastModeByModel: {},
  }, owner, 'D:5', false)).toBe(true);
  expect(getSelectedAppDefaultRoute('D:5')).toEqual(remoteDefault);
  expect(getSelectedNewMakerRoute('D:5')).toBeUndefined();
});

describe('resolveRemoteAgentDeviceDraftPref', () => {
  const shareDeviceId = 'share:40e7a801-4437-4b5e-b33e-52aff6a8fc81';

  it('接受合法的 Agent 设备 ID 并整理设备名', () => {
    expect(resolveRemoteAgentDeviceDraftPref({})).toBeUndefined();
    expect(resolveRemoteAgentDeviceDraftPref({
      agentDeviceId: ` ${shareDeviceId} `,
      agentDeviceName: ' 来自 李毅 的分享 ',
    })).toEqual({ agentDeviceId: shareDeviceId, agentDeviceName: '来自 李毅 的分享' });
    expect(resolveRemoteAgentDeviceDraftPref({ agentDeviceId: 'studio-mac' })).toEqual({ agentDeviceId: 'studio-mac' });
  });

  it('设备 ID 不合法、只带设备名或设备名为空时判为无效', () => {
    for (const invalid of [
      { agentDeviceId: 'bad device' },
      { agentDeviceId: 'share:_invalid' },
      { agentDeviceId: null },
      { agentDeviceId: '' },
      { agentDeviceName: 'name only' },
      { agentDeviceId: shareDeviceId, agentDeviceName: '  ' },
      { agentDeviceId: shareDeviceId, agentDeviceName: 3 },
      { agentDeviceId: shareDeviceId, agentDeviceName: 'x'.repeat(257) },
    ]) {
      expect(resolveRemoteAgentDeviceDraftPref(invalid)).toBeNull();
    }
  });
});


describe('getNewBotDefaultPermissionMode (new buddy default permission mirror)', () => {
  it('defaults to auto and reflects the cached renderer preference', () => {
    seed({ lastByVendor: {}, fastModeByModel: {}, effortByModel: {} });
    expect(getNewBotDefaultPermissionMode()).toBe('auto');
    seed({ lastByVendor: {}, fastModeByModel: {}, effortByModel: {}, newBotDefaultPermissionMode: 'bypassPermissions' });
    expect(getNewBotDefaultPermissionMode()).toBe('bypassPermissions');
  });

  it('accepts the mirrored preference only when the owner stamp and value are valid', () => {
    const owner = { dataOwnerId: 'B', ownerGeneration: 1 };
    expect(syncNewMakerDraftCache({
      ownerStamp: owner,
      newBotDefaultPermissionMode: 'bypassPermissions',
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
    } as never, owner, 'B:1', false)).toBe(true);
    expect(getNewBotDefaultPermissionMode()).toBe('bypassPermissions');
    expect(syncNewMakerDraftCache({
      ownerStamp: owner,
      newBotDefaultPermissionMode: 'bogus' as never,
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
    } as never, owner, 'B:1', false)).toBe(true);
    expect(getNewBotDefaultPermissionMode()).toBe('auto');
    expect(syncNewMakerDraftCache({
      ownerStamp: { dataOwnerId: 'other', ownerGeneration: 999 },
      newBotDefaultPermissionMode: 'bypassPermissions',
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
    } as never, owner, 'B:1', false)).toBe(false);
    expect(getNewBotDefaultPermissionMode()).toBe('auto');
  });
});
