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
import { isSameNewMakerDevice } from '../lib/newMakerRouteState';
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

function run(rows: unknown[], req: Record<string, unknown>) {
  const draft = getDraft();
  const prefs = draft.lastByVendor[draft.vendor];
  const noop = () => {};
  const ref = (current: unknown = null) => ({ current });
  const fn = applyDraftTarget({
    draft,
    currentPrefs: prefs,
    effectiveDeviceLinkDeviceId: draft.deviceLinkDeviceId,
    effectiveRemoteHostId: draft.remoteHostId,
    effectiveAgentDeviceId: draft.agentDeviceId,
    capabilityAgentKind: draft.vendor,
    dataOwnerId: 'owner-test',
    isSameNewMakerDevice,
    projectEngineRestorePatch,
    sessionsStore: { getByFilter: (filter: string) => (filter === 'active' ? rows : []) },
    // 真实 store 写入
    patchDraft, patchVendorPrefs, setEffortForModel, setFastModeForModel, getFastModeForModel,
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
    setRemoteDraftPluginEngine: noop, forgetRemoteAlternateDraftModel: noop,
    evictDeviceCapabilities: noop, evictDeviceProviders: noop, evictDeviceGitSafetySettings: noop,
    prefetchDeviceCapabilities: noop, prefetchDeviceProviders: noop, prefetchDeviceGitSafetySettings: noop,
  });
  fn(req);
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