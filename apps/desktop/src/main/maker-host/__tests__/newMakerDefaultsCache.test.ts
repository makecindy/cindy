import { beforeEach, describe, expect, it } from 'vitest';

import {
  getGroupAssistantPluginSelection,
  getNewMakerRemoteModelTuning,
  getNewTaskDraftSelection,
  getSelectedAppDefaultOverlay,
  getSelectedAppDefaultRoute,
  GroupCindyRemoteEngineError,
  setWorkerCreationPrefsCache,
  getWorkerCreationSelection,
  getSelectedNewMakerRoute,
  getRemoteNewMakerDefaults,
  getRemoteNewMakerDefaultsByVendor,
  getThinkingEnabledFromMemory,
  getWorkerDefaultsFromNewMaker,
  setNewMakerDraftCache,
  syncNewMakerDraftCache,
  getNewMakerModelTuning,
  setProviderModelMemoryCache,
  setThinkingEnabledInMemory,
  type NewMakerDraftSnapshot,
} from '../newMakerDefaultsCache.js';

// 模块级单例缓存,无 reset 导出 —— 每个用例先 set 一份已知快照再断言。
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
      effort: 'xhigh', // 优先 lastByVendor.effort(当前激活档),而非 effortByModel 切换记忆
      fastMode: true,
      permissionMode: 'bypassPermissions',
      providerId: 'anthropic',
      effortByModel: { 'claude-opus-4-8': 'high' }, // 整表透传,供控制端切模型还原
      fastModeByModel: { 'claude-opus-4-8': true },
      worktreeEnabled: false, // 旧 renderer 快照缺字段 → false 兜底
      selectedModelGroup: null,
      selectedPluginEngine: null,
    });
  });

  it('codex vendor 缺 permission/source → 带 undefined / null,不串 cc 的值;两张 map 跨 vendor 整表透传', () => {
    expect(getRemoteNewMakerDefaults('codex')).toEqual({
      model: 'gpt-5.4',
      effort: 'high',
      fastMode: false, // fastModeByModel 无 gpt-5.4 → false
      permissionMode: undefined,
      providerId: null,
      effortByModel: { 'claude-opus-4-8': 'high' }, // map 不按 vendor 过滤,按 model id 区分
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
    // 空草稿的工作端上手机/控制端也要能读到勾选态,否则永远播种不出 ON。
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

  // 依据：跨端新建任务自定义路由默认同步（protocol-compatibility.md）。
  // 覆盖缺口：getRemoteNewMakerDefaults 此前未投影 selectedModelGroup，且需过滤 src:/auto:/跨机路由。
  // 最小失败输入（unit）：依次写入本机自定义路由、src: 合并路由、auto: 路由与带 deviceId 的跨机路由。
  it('mirrors only local custom model groups across all vendors in getRemoteNewMakerDefaults', () => {
    seed({
      lastByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      selectedModelGroup: { type: 'route', id: 'route-fast' },
    });
    expect(getRemoteNewMakerDefaults('claude-code').selectedModelGroup).toEqual({ type: 'route', id: 'route-fast' });
    expect(getRemoteNewMakerDefaultsByVendor().pi.selectedModelGroup).toEqual({ type: 'route', id: 'route-fast' });

    for (const excluded of [
      { type: 'route' as const, id: 'src:anthropic:opus' },
      { type: 'route' as const, id: 'auto:anthropic' },
      { type: 'route' as const, id: 'route-fast', deviceId: 'studio-mac' },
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

  // 依据：跨端新建任务插件引擎默认同步（protocol-compatibility.md）。
  // 覆盖缺口：getRemoteNewMakerDefaults 此前未投影 selectedPluginEngine，导致控制端切到
  // 正选着插件引擎的被控电脑时显示旧内置模型；同时须校验合法 providerId / modelId / effort。
  // 最小失败输入（unit）：写入合法插件引擎与非法 providerId / 空 modelId / 非法 effort。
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
  });

  it('每个 vendor 槽都带被控端新建任务当前的引擎，控制端据此跟随', () => {
    // 控制端按自己的引擎(Pi)来问时，也要告诉它被控端自己用的是 Claude。
    seed({
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-opus-4-8', effort: 'high', fastMode: false },
      lastByVendor: { cc: { model: 'claude-opus-4-8' }, pi: { model: 'qwen3' } },
      fastModeByModel: {},
      effortByModel: {},
    });
    expect(getRemoteNewMakerDefaults('pi').selectedAgentKind).toBe('claude-code');
    expect(getRemoteNewMakerDefaultsByVendor().codex.selectedAgentKind).toBe('claude-code');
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

    // 跨引擎切换提交后主进程局部写入：普通 send 的 lazy-create 只读该镜像。
    setThinkingEnabledInMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8', true);

    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(true);
    expect(getThinkingEnabledFromMemory('codex', 'openai', 'gpt-5')).toBeUndefined();

    // renderer 随后追上该选择（快照带上同一个值）：钉子撤销，不再是压住后续改动。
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
    // 跨引擎提交写入 off，而 renderer 的全量快照可能仍基于尚未学习到该选择的状态。
    setThinkingEnabledInMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8', false);

    // 迟到的旧快照不得抹掉刚提交的选择。
    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': {
        effortByModel: {},
        fastByModel: {},
        thinkingByModel: { 'qwen3.8:27b-mxfp8': true },
      },
    });
    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(false);

    // 快照连该模型的键都还没带上，也不能抹掉。
    setProviderModelMemoryCache({
      'pi:cindy-local-ollama': { effortByModel: {}, fastByModel: {} },
    });
    expect(getThinkingEnabledFromMemory('pi', 'cindy-local-ollama', 'qwen3.8:27b-mxfp8')).toBe(false);

    // renderer 追上该选择后撤钉：之后 renderer 的新改动重新生效。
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

  it('providerModelMemory 镜像就绪时随返回(device-link 草稿列表行的真实读源)', () => {
    setProviderModelMemoryCache({
      'claude-code:anthropic': { effortByModel: { 'claude-opus-4-8': 'low' }, fastByModel: { 'claude-opus-4-8': true } },
    });
    expect(getRemoteNewMakerDefaults('claude-code').providerModelMemory).toEqual({
      'claude-code:anthropic': { effortByModel: { 'claude-opus-4-8': 'low' }, fastByModel: { 'claude-opus-4-8': true } },
    });
    // 跨 vendor 整表透传(key 带 agent 前缀,控制端按需过滤)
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
  // 切账号后新 renderer 还没推快照的窗口:不拿上一个账号的偏好。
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
  // 权威 `${agent}:*` 优先:同一个模型换个来源(provider → other)仍然是同一档,
  // 不会被 provider 槽的旧副本拽回旧档位(那就是「推理强度自己变低」在 main 侧的形态)。
  expect(getNewMakerModelTuning('A:4', 'codex', 'provider', 'target')).toEqual({ effort: 'high', fastMode: true });
  expect(getNewMakerModelTuning('A:4', 'codex', 'other', 'target')).toEqual({ effort: 'high', fastMode: true });
  // 该 agent 没有 `*` 槽 → 回落 provider 槽;fast 该槽没记过 → 再回落 newMakerDraft 根表。
  expect(getNewMakerModelTuning('A:4', 'pi', 'provider', 'target').effort).toBe('minimal');
  expect(getNewMakerModelTuning('A:4', 'codex', 'provider', 'old')).toEqual({ effort: 'low', fastMode: true });
  expect(getNewMakerModelTuning('B:4', 'codex', 'provider', 'target')).toEqual({});
  expect(syncNewMakerDraftCache(payload, { dataOwnerId: 'B', ownerGeneration: 4 }, 'B:4', false)).toBe(false);
  expect(getNewMakerModelTuning('B:4', 'codex', 'provider', 'target')).toEqual({});
});

// Unit: route mirrors must not cross owner boundaries or disappear on permission-only writes.
it('retains a submitted worker route across permission updates and fences old owners', () => {
  const ownerStamp = { dataOwnerId: 'worker-owner', ownerGeneration: 4 };
  const selection = { agent: 'pi' as const, model: 'test', providerId: 'provider', agentDeviceId: null, effort: 'high', fast: false };
  setWorkerCreationPrefsCache({ workerPermissionMode: 'auto', ownerStamp, selection });
  setWorkerCreationPrefsCache({ workerPermissionMode: 'bypassPermissions' });
  expect(getWorkerCreationSelection(ownerStamp)).toEqual(selection);
  expect(getWorkerCreationSelection({ ...ownerStamp, ownerGeneration: 5 })).toBeNull();
  expect(getWorkerCreationSelection({ ...ownerStamp, dataOwnerId: 'other' })).toBeNull();
});

// 依据：应用默认模型支持本机/远程 ACP 插件引擎与远程内置供应商，但不得破坏内置调用方和群 Cindy 远程引擎契约。
// 覆盖缺口：此前仅测试 getSelectedNewMakerRoute（过滤掉 acp），未覆盖 getSelectedAppDefaultRoute 的投影与 effort 保留。
// 最小失败输入（unit）：同时携带 selectedRoute 与远程 selectedPluginEngine(effort='high')，以及 selectedRoute.harness='acp' 的同步。
it('projects active ACP plugin engines via getSelectedAppDefaultRoute without breaking built-in or Group Cindy contracts', () => {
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
  expect(() => getGroupAssistantPluginSelection('C:2')).toThrow(GroupCindyRemoteEngineError);

  // When a snapshot sends an ACP selectedRoute directly (without selectedPluginEngine), effort and deviceId are preserved.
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
    permissionMode: undefined,
  });
});

// 依据：PR #14634 P1 评审回归（远程默认不能覆盖本机创建与导入读取的本机内置回退，即使两台电脑共享同一 providerId 和模型名）。
// 覆盖缺口：此前 selectedRoute 直接写入远程供应商与模型，本机调用方丢掉 agentDeviceId 后可能落到本机同名供应商的另一账号。
// 最小失败输入（unit）：本机内置回退与远端默认使用同名 providerId('openai')/model('gpt-5.4') 但不同档位/位置，同时镜像 overlay 与按设备记忆。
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

  // Even if a snapshot mistakenly sets agentDeviceId on selectedRoute alongside selectedAppDefaultRoute,
  // selectedRoute is never exposed as a local built-in fallback.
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
