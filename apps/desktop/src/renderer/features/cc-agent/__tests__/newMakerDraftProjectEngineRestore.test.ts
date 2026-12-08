/**
 * #14669 回归（维护者评审 #15025 指出的缺口）：引擎恢复必须落到**真实草稿**的
 * lastByVendor / effortByModel / fastModeByModel，而不是草稿顶层——页面从前者取值，
 * 往顶层塞 model/effort/fastMode 不会生效。
 *
 * 这里源码级求值 NewMakerDraftRoute.applyDraftTarget，但把 patchDraft / patchVendorPrefs /
 * setEffortForModel / setFastModeForModel / getFastModeForModel 全部绑到**真实 store**，
 * 只有历史会话来源与 React setter 是替身。断言直接读 getDraft()。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearDraft, getDraft, patchDraft, patchVendorPrefs,
  getFastModeForModel, setEffortForModel, setFastModeForModel,
} from '@/state/newMakerDraft';
import {
  getProviderModelEffort, getProviderModelFast,
  clearProviderModelEffort, clearProviderModelFast,
  setProviderModelEffort, setProviderModelFast,
} from '@/state/providerModelMemory';
import { isSameNewMakerDevice } from '../lib/newMakerRouteState';
import { dbToMakerAgentKind } from '../../../../shared/agentKindConversion';
import { resolveDraftProviderForModel } from '../../../../shared/draftModelCalibration';
import { projectEngineRestorePatch } from '../newMakerDraftProjectEngine';

const source = ts.createSourceFile(
  'NewMakerDraftRoute.tsx',
  readFileSync(resolve(__dirname, '..', 'NewMakerDraftRoute.tsx'), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

function applyDraftTarget(bindings: Record<string, unknown>): (req: unknown) => void {
  let expression: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (!expression && ts.isVariableDeclaration(node) && node.name.getText(source) === 'applyDraftTarget'
      && node.initializer && ts.isCallExpression(node.initializer)) {
      expression = node.initializer.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!expression) throw new Error('applyDraftTarget not found');
  const code = ts.transpileModule(`const callback = ${expression.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const keys = Object.keys(bindings);
  return new Function(...keys, code + ';return callback;')(...Object.values(bindings)) as (req: unknown) => void;
}

const SSH_PROJECT = '/root/projects/demo';
const SSH_HOST = 'wsl-ubuntu';

function historyRow(over: Record<string, unknown> = {}) {
  return {
    workingDir: SSH_PROJECT,
    remoteHostId: SSH_HOST,
    workspaceKind: 'project',
    agentKind: 'pi',
    model: 'gpt-6.1-sol',
    effort: 'high',
    fastMode: 'ultrafast',
    updatedAt: '2026-12-02T09:35:00.000Z',
    ...over,
  };
}

function run(rows: unknown[], req: Record<string, unknown>, catalog: unknown[] = [], leavingCatalog: unknown[] = [], sshCatalog: unknown[] = [], extra: Record<string, unknown> = {}) {
  const draft = getDraft();
  const prefs = draft.lastByVendor[draft.vendor];
  const noop = () => {};
  const ref = (current: unknown = null) => ({ current });
  const fn = applyDraftTarget({
    draft,
    currentPrefs: prefs,
    agentCatalogProviders: leavingCatalog,
    localProviders: catalog,
    sshCodexDraft: { providers: sshCatalog, status: 'idle' },
    effectiveDeviceLinkDeviceId: draft.deviceLinkDeviceId,
    effectiveRemoteHostId: draft.remoteHostId,
    effectiveAgentDeviceId: draft.agentDeviceId,
    capabilityAgentKind: draft.vendor,
    dataOwnerId: 'owner-test',
    isSameNewMakerDevice,
    projectEngineRestorePatch,
    sessionsStore: { getByFilter: (filter: string) => (filter === 'active' ? rows : []) },
    // 真实 store 写入
    patchDraft, patchVendorPrefs, setEffortForModel, setFastModeForModel, getFastModeForModel, getDraft,
    resolveDraftProviderForModel, setProviderModelEffort, setProviderModelFast, dbToMakerAgentKind,
    suppressRemoteFollowRef: { current: false },
    pendingSshRestoreRef: { current: null },
    stripProjectRelativeMentions: noop,
    recordRecentDeviceUsage: noop, rememberDeviceTaskWorkspace: noop, rememberRemoteDraftDefaults: noop,
    setRemoteDraftState: noop, setDlSel: noop,
    dlSeedKeyRef: ref(''), dlSeedCapabilitiesRef: ref(), dlSeedDefaultsRef: ref(),
    dlRuntimeTouchedRef: ref(true), dlExplicitChoiceRef: ref(false), skipDefaultsRefetchRef: ref(false),
    wtBranchReadSeqRef: ref(0), wtBranchWriteSeqRef: ref(0), wtBranchPreferenceSavingRef: ref(false),
    wtBranchTargetRef: ref(), wtBranchSyncRef: ref(), wtBranchPreferenceErrorRef: ref(false),
    wtPreferenceWriteSeqRef: ref(0), wtPreferenceSavingRef: ref(false), wtPreferenceTransactionRef: ref(),
    setWtBranchPreferenceSaving: noop, setWtBranchSync: noop, setWtBranchPreferenceError: noop,
    setWtBaseRepo: noop, setWtSourceBranch: noop, setWtSupportsRecoveryKeyDiscard: noop,
    setWtConfirmedIneligible: noop, setWtPreferenceSaving: noop,
    setWtOneOff: noop, setWtExistingWorktree: noop, setWtUseMainOnce: noop,
    setRemoteDraftPluginEngine: noop, forgetRemoteAlternateDraftModel: noop,
    evictDeviceCapabilities: noop, evictDeviceProviders: noop, evictDeviceGitSafetySettings: noop,
    prefetchDeviceCapabilities: noop, prefetchDeviceProviders: noop, prefetchDeviceGitSafetySettings: noop,
    localAlternate: null, setAlternateModel: noop,
    ...extra,
  });
  fn(req);
}

function extractCallback(name: string, bindings: Record<string, unknown>): (...args: never[]) => unknown {
  let expression: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (!expression && ts.isVariableDeclaration(node) && node.name.getText(source) === name
      && node.initializer && ts.isCallExpression(node.initializer)) {
      expression = node.initializer.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!expression) throw new Error(`${name} not found`);
  const code = ts.transpileModule(`const callback = ${expression.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const keys = Object.keys(bindings);
  return new Function(...keys, code + ';return callback;')(...Object.values(bindings)) as (...args: never[]) => unknown;
}

function extractSshRestoreSeedEffect(bindings: Record<string, unknown>): () => void {
  const text = source.getText();
  const anchor = text.indexOf('const pending = pendingSshRestoreRef.current;');
  const arrowStart = text.lastIndexOf('useEffect(() => {', anchor);
  const end = text.indexOf('}, [sshCodexDraftHostId, sshCodexDraft.status, patchSshDraftSelection]);', anchor);
  if (anchor < 0 || arrowStart < 0 || end < 0) throw new Error('ssh restore seed effect not found');
  const body = text.slice(arrowStart + 'useEffect('.length, end + 1);
  const code = ts.transpileModule(`const effect = ${body};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const keys = Object.keys(bindings);
  return new Function(...keys, code + ';return effect;')(...Object.values(bindings)) as () => void;
}

const TO_SSH = { deviceId: null, deviceName: null, workingDir: SSH_PROJECT, remoteHostId: SSH_HOST };

describe('#14669 引擎恢复落到真实草稿', () => {
  beforeEach(() => {
    clearDraft();
    patchDraft({ vendor: 'cc', workingDir: '/Users/me/local', remoteHostId: null, deviceLinkDeviceId: null });
    patchVendorPrefs('cc', { model: 'claude-opus-5-5', effort: 'medium' });
    setEffortForModel('claude-opus-5-5', 'medium');
    setFastModeForModel('claude-opus-5-5', false);
  });

  it('切到 SSH 项目后，lastByVendor / effortByModel / fastModeByModel 都恢复成该项目上次的选择', () => {
    run([historyRow()], TO_SSH);
    const draft = getDraft();
    expect(draft.vendor).toBe('pi');
    expect(draft.lastByVendor.pi.model).toBe('gpt-6.1-sol');
    expect(draft.lastByVendor.pi.effort).toBe('high');
    expect(draft.effortByModel['gpt-6.1-sol']).toBe('high');
    expect(draft.fastModeByModel['gpt-6.1-sol']).toBe('ultrafast');
    expect(draft.workingDir).toBe(SSH_PROJECT);
    expect(draft.remoteHostId).toBe(SSH_HOST);
  });

  it('同引擎同模型但档位/速度不同也恢复（不因四元组前两项相同而跳过）', () => {
    patchDraft({ vendor: 'pi' });
    patchVendorPrefs('pi', { model: 'gpt-6.1-sol', effort: 'low' });
    setEffortForModel('gpt-6.1-sol', 'low');
    setFastModeForModel('gpt-6.1-sol', false);
    run([historyRow()], TO_SSH);
    const draft = getDraft();
    expect(draft.effortByModel['gpt-6.1-sol']).toBe('high');
    expect(draft.fastModeByModel['gpt-6.1-sol']).toBe('ultrafast');
    expect(draft.lastByVendor.pi.effort).toBe('high');
  });

  it('无历史时保持当前选择，不写任何引擎字段', () => {
    run([], TO_SSH);
    const draft = getDraft();
    expect(draft.vendor).toBe('cc');
    expect(draft.lastByVendor.cc.model).toBe('claude-opus-5-5');
    expect(draft.effortByModel['gpt-6.1-sol']).toBeUndefined();
  });

  it('最近一条是插件引擎时保持当前选择，不越过它恢复更早的内置引擎', () => {
    run([historyRow(), historyRow({ agentKind: 'acp', model: 'plugin-x', updatedAt: '2026-12-03T09:00:00.000Z' })], TO_SSH);
    const draft = getDraft();
    expect(draft.vendor).toBe('cc');
    expect(draft.lastByVendor.cc.model).toBe('claude-opus-5-5');
  });

  it('恢复不会把模型写进草稿顶层（顶层没有这些字段，写了也不生效）', () => {
    run([historyRow()], TO_SSH);
    const draft = getDraft() as unknown as Record<string, unknown>;
    expect(draft.model).toBeUndefined();
    expect(draft.effort).toBeUndefined();
    expect(draft.fastMode).toBeUndefined();
  });
});

// ── 评审 P2（codex @ 36969d93）：读路径必须真的拿到恢复值 ──────────────────────

function provider(id: string, piModels: string[]) {
  return {
    id, name: id, source: 'user', connected: true,
    agents: ['pi', 'cc', 'codex'], auth: { method: 'none' },
    routing: { pi: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
    models: {
      pi: piModels.map((m) => ({
        id: m, name: m, contextWindow: 200_000,
        efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', effortsUnknown: false,
      })),
    },
  };
}

const MODEL = 'gpt-6.1-sol';

describe('#14669 恢复值进入真实读路径', () => {
  beforeEach(() => {
    clearDraft();
    patchDraft({ vendor: 'cc', workingDir: '/Users/me/local', remoteHostId: null, deviceLinkDeviceId: null });
    patchVendorPrefs('cc', { model: 'claude-opus-5-5', effort: 'medium', providerId: 'source-a' });
    for (const src of ['source-a', 'source-b']) {
      clearProviderModelEffort('pi', src, MODEL);
      clearProviderModelFast('pi', src, MODEL);
    }
  });

  it('providerId 与模型成对恢复：目录提供该模型时保留历史来源', () => {
    run([historyRow({ providerId: 'source-b' })], TO_SSH, [], [], [provider('source-b', [MODEL])]);
    expect(getDraft().lastByVendor.pi.providerId).toBe('source-b');
    expect(getDraft().lastByVendor.pi.model).toBe(MODEL);
  });

  it('目录能证明历史来源不提供该模型时 providerId 归 null，不静默换成别的来源', () => {
run([historyRow({ providerId: 'source-b' })], TO_SSH, [], [], [provider('source-b', [])]);
    expect(getDraft().lastByVendor.pi.providerId).toBeNull();
  });

  it('档位/Fast 写进 providerModelMemory 预设（getProviderModelEffort/Fast 的读源）', () => {
    run([historyRow({ providerId: 'source-b' })], TO_SSH, [], [], [provider('source-b', [MODEL])]);
    expect(getProviderModelEffort('pi', 'source-b', MODEL)).toBe('high');
    expect(getProviderModelFast('pi', 'source-b', MODEL)).toBe('ultrafast');
  });
});

// SSH Codex 的选择状态是组件内 useState（useSshCodexDraftSelection），只能在主机切换
// 传播后经 patch 播种；这里源码级求值那条 seeding effect。
function sshSeedEffect(bindings: Record<string, unknown>): () => void {
  let expression: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (!expression && ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
      && node.getText(source).includes('#14669 SSH-CODEX-RESTORE-SEED')) {
      expression = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!expression) throw new Error('ssh restore seed effect not found');
  const code = ts.transpileModule(`const callback = ${expression.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const keys = Object.keys(bindings);
  return new Function(...keys, code + ';return callback;')(...Object.values(bindings)) as () => void;
}

describe('#14669 SSH Codex 恢复播种', () => {
  it('主机匹配且目录 ready 时把恢复组合 patch 进 SSH 选择状态并消费 pending', () => {
    const pending = { current: { hostId: 'wsl-ubuntu', model: MODEL, effort: 'high', fastMode: 'ultrafast' } };
    const patch = vi.fn();
    sshSeedEffect({
      pendingSshRestoreRef: pending,
      sshCodexDraftHostId: 'wsl-ubuntu',
      sshCodexDraft: { providers: [provider('openai', [MODEL])], status: 'ready' },
      patchSshDraftSelection: patch,
    })();
    expect(patch).toHaveBeenCalledWith({ model: MODEL, effort: 'high', fastMode: 'ultrafast' });
    expect(pending.current).toBeNull();
  });

  it('主机不匹配时不播种（不串到别台主机的选择）', () => {
    const pending = { current: { hostId: 'wsl-ubuntu', model: MODEL, effort: 'high', fastMode: false } };
    const patch = vi.fn();
    sshSeedEffect({
      pendingSshRestoreRef: pending,
      sshCodexDraftHostId: 'other-host',
      sshCodexDraft: { providers: [], status: 'ready' },
      patchSshDraftSelection: patch,
    })();
    expect(patch).not.toHaveBeenCalled();
    expect(pending.current).not.toBeNull();
  });

  it('目录还在 loading 时不播种（等校准依据就绪）', () => {
    const pending = { current: { hostId: 'wsl-ubuntu', model: MODEL, effort: 'high', fastMode: false } };
    const patch = vi.fn();
    sshSeedEffect({
      pendingSshRestoreRef: pending,
      sshCodexDraftHostId: 'wsl-ubuntu',
      sshCodexDraft: { providers: [], status: 'loading' },
      patchSshDraftSelection: patch,
    })();
    expect(patch).not.toHaveBeenCalled();
  });
});
describe('#14669 恢复的作用域与目标侧目录裁决', () => {
  beforeEach(() => {
    clearDraft();
    patchDraft({ vendor: 'cc', workingDir: '/Users/me/local', remoteHostId: null, deviceLinkDeviceId: null });
    patchVendorPrefs('cc', { model: 'claude-opus-5-5', effort: 'medium', providerId: 'source-a' });
  });

  it('回本机时用本机目录裁决来源,不用离开设备的目录(否则有效历史来源被清 null)', () => {
    run(
      [historyRow({ workingDir: '/Users/me/other', remoteHostId: null, providerId: 'source-b' })],
      { deviceId: null, deviceName: null, workingDir: '/Users/me/other', remoteHostId: null },
      [provider('source-b', [MODEL])],
      [provider('source-b', [])],
    );
    expect(getDraft().lastByVendor.pi.providerId).toBe('source-b');
  });

  it('device-link 目标不读本机历史、不写本机偏好(选择权在远程 holder)', () => {
    run(
      [historyRow({ workingDir: SSH_PROJECT, remoteHostId: null, deviceLinkDeviceId: 'device-a' })],
      { deviceId: 'device-a', deviceName: 'A', workingDir: SSH_PROJECT, remoteHostId: null },
    );
    const draft = getDraft();
    expect(draft.vendor).toBe('cc');
    expect(draft.lastByVendor.cc.model).toBe('claude-opus-5-5');
  });

  it('Agent 在另一台电脑的目标同样跳过本机偏好写入', () => {
    patchDraft({ agentDeviceId: 'agent-b' });
    run(
      [historyRow({ workingDir: SSH_PROJECT, remoteHostId: null, agentDeviceId: 'agent-b' })],
      { deviceId: null, deviceName: null, workingDir: SSH_PROJECT, remoteHostId: null },
    );
    const draft = getDraft();
    expect(draft.vendor).toBe('cc');
    expect(draft.lastByVendor.cc.model).toBe('claude-opus-5-5');
  });
});

describe('#14669 互斥清理 / SSH 不污染控制端 / 切换后 Agent 归属', () => {
  beforeEach(() => {
    clearDraft();
    patchDraft({ vendor: 'cc', workingDir: '/Users/me/local', remoteHostId: null, deviceLinkDeviceId: null });
    patchVendorPrefs('cc', { model: 'claude-opus-5-5', effort: 'medium', providerId: 'source-a' });
  });

  it('内置恢复清掉插件引擎/插件模型/模型组互斥残留(否则发送仍走旧插件引擎)', () => {
    patchDraft({ pluginEngine: { providerId: 'acp-x', modelId: 'm' }, pluginModel: { pluginId: 'p', modelId: 'm' } });
    run([historyRow()], TO_SSH);
    const draft = getDraft();
    expect(draft.pluginEngine).toBeNull();
    expect(draft.pluginModel).toBeNull();
    expect(draft.vendor).toBe('pi');
  });

  it('Codex P2: 五元组全同时仍清掉插件引擎残留（projectEngineRestorePatch 返回 null 的分支）', () => {
    // 当前草稿使用插件引擎，但内置五元组恰好等于目标历史 → projectEngineRestorePatch 返回 null
    patchDraft({ vendor: 'pi', pluginEngine: { providerId: 'acp-x', modelId: 'm' } });
    patchVendorPrefs('pi', { model: 'gpt-6.1-sol', effort: 'high', providerId: null });
    setEffortForModel('gpt-6.1-sol', 'high');
    setFastModeForModel('gpt-6.1-sol', 'ultrafast');
    run([historyRow()], TO_SSH);
    const draft = getDraft();
    // 即使没有恢复值（五元组全同），插件引擎残留也必须清掉
    expect(draft.pluginEngine).toBeNull();
  });

  it('SSH Codex 恢复只切引擎+播种主机状态,不写控制端模型预设与 lastByVendor 模型', () => {
    patchDraft({ vendor: 'codex' });
    patchVendorPrefs('codex', { model: 'local-codex-model', effort: 'low' });
    const pending = { current: null as unknown };
    run([historyRow({ agentKind: 'codex', model: 'ssh-codex-model', effort: 'high', fastMode: true })], TO_SSH);
    expect(getProviderModelEffort('codex', 'openai', 'ssh-codex-model')).toBeUndefined();
    expect(getDraft().lastByVendor.codex.model).toBe('local-codex-model');
    expect(getDraft().vendor).toBe('codex');
  });

  it('device-link(Agent 在 B) 回本机项目时按切换后归属判定,恢复不被误跳过', () => {
    patchDraft({ deviceLinkDeviceId: 'device-a', agentDeviceId: 'agent-b' });
    run(
      [historyRow({ workingDir: '/Users/me/other', remoteHostId: null, deviceLinkDeviceId: null, agentDeviceId: null })],
      { deviceId: null, deviceName: null, workingDir: '/Users/me/other', remoteHostId: null },
    );
    expect(getDraft().vendor).toBe('pi');
    expect(getDraft().lastByVendor.pi.model).toBe(MODEL);
  });
});

describe('#14669 临时替代模型与手动改选不得被历史恢复覆盖', () => {
  beforeEach(() => {
    clearDraft();
    patchDraft({ vendor: 'cc', workingDir: '/Users/me/local', remoteHostId: null, deviceLinkDeviceId: null });
    patchVendorPrefs('cc', { model: 'claude-opus-5-5', effort: 'medium' });
  });

  it('localAlternate 生效时恢复只写本次 overlay，不改保存的默认', () => {
    const savedBefore = JSON.stringify(getDraft().lastByVendor);
    const alternate = {
      ownerGeneration: 1, pageKey: 'page', vendor: 'cc' as const,
      prefs: { model: 'alt-model', providerId: null, effort: 'low' as const },
      fast: false, favoriteUid: null,
    };
    const setAlternateModel = vi.fn();
    run(
      [historyRow({ workingDir: '/Users/me/proj', remoteHostId: null, deviceLinkDeviceId: null, agentDeviceId: null })],
      { deviceId: null, deviceName: null, workingDir: '/Users/me/proj' },
      [], [], [],
      { localAlternate: alternate, setAlternateModel },
    );
    expect(setAlternateModel).toHaveBeenCalledTimes(1);
    const next = setAlternateModel.mock.calls[0][0] as { vendor: string; prefs: { model: string } };
    expect(next.vendor).toBe('pi');
    expect(next.prefs.model).toBe('gpt-6.1-sol');
    expect(JSON.stringify(getDraft().lastByVendor)).toBe(savedBefore);
  });

  it('Codex P2: 切到 SSH 目标时 localAlternate 被清掉，恢复走 savedDraft 路径（overlay 对 SSH 无效）', () => {
    const alternate = {
      ownerGeneration: 1, pageKey: 'page', vendor: 'cc' as const,
      prefs: { model: 'alt-model', providerId: null, effort: 'low' as const },
      fast: false, favoriteUid: null,
    };
    const setAlternateModel = vi.fn();
    run(
      [historyRow()],
      TO_SSH,
      [], [], [],
      { localAlternate: alternate, setAlternateModel },
    );
    // overlay 应被清掉（SSH 目标下 overlay 会在下次渲染被丢弃）
    expect(setAlternateModel).toHaveBeenCalledWith(null);
    // 恢复值必须进入 savedDraft，否则引擎/模型丢失
    const draft = getDraft();
    expect(draft.vendor).toBe('pi');
    expect(draft.lastByVendor.pi.model).toBe('gpt-6.1-sol');
  });

  it('Codex P2: localAlternate overlay 恢复时清掉旧 modelGroup，不遮住本次恢复的引擎', () => {
    const alternate = {
      ownerGeneration: 1, pageKey: 'page', vendor: 'cc' as const,
      prefs: { model: 'alt-model', providerId: null, effort: 'low' as const },
      fast: false, favoriteUid: null,
      modelGroup: { kind: 'merged' as const, groupId: 'old-group' } as unknown,
    };
    const setAlternateModel = vi.fn();
    run(
      [historyRow({ workingDir: '/Users/me/proj', remoteHostId: null, deviceLinkDeviceId: null, agentDeviceId: null })],
      { deviceId: null, deviceName: null, workingDir: '/Users/me/proj' },
      [], [], [],
      { localAlternate: alternate, setAlternateModel },
    );
    expect(setAlternateModel).toHaveBeenCalledTimes(1);
    const next = setAlternateModel.mock.calls[0][0] as { modelGroup: unknown };
    expect(next.modelGroup).toBeNull();
  });

  it('手动改选 SSH 模型后，待播种的历史恢复失效（目录就绪不再回放旧组合）', () => {
    const pendingSshRestoreRef = { current: { hostId: SSH_HOST, model: 'old-model', effort: 'high', fastMode: true } as unknown };
    const patchSshDraftSelection = vi.fn();
    const manual = extractCallback('selectSshDraftManually', { pendingSshRestoreRef, patchSshDraftSelection }) as (p: unknown) => void;
    manual({ model: 'user-model', effort: undefined, fastMode: false });
    expect(pendingSshRestoreRef.current).toBeNull();
    expect(patchSshDraftSelection).toHaveBeenCalledWith({ model: 'user-model', effort: undefined, fastMode: false });
    const seed = extractSshRestoreSeedEffect({
      pendingSshRestoreRef, sshCodexDraftHostId: SSH_HOST,
      sshCodexDraft: { status: 'ready' }, patchSshDraftSelection,
    });
    seed();
    expect(patchSshDraftSelection).toHaveBeenCalledTimes(1);
  });
});
