import { restoreNewSessionDraft } from '@/session/newSessionForm';
import type { RemoteSerializedAttachment } from '@/session/types';
import { newSessionAttachment } from './fixtures/newSession';
import { expect, it, vi } from 'vitest';
import {
  applyPluginEnginePick,
  buildRemoteCreateSessionOptions,
  DEFAULT_NEW_SESSION_DRAFT,
  isNewSessionDraftMissingPayloadOnly,
  validateNewSessionDraft,
} from '../session/newSession';
import { needsHostCreation, type DurableOutboxRecord } from '../session/durableOutbox';

// Unit: restore the production form boundary; recovered text, Plan, remote Agent,
// and plugin engine must be available before the next composer event (mobile-development: creation recovery).
function fixture() {
  const state = { draft: { ...DEFAULT_NEW_SESSION_DRAFT }, selection: { start: 0, end: 0 }, plan: false, files: [] as RemoteSerializedAttachment[] };
  const bindings = {
    useCallback: (fn: unknown) => fn,
    userTouchedWorkspaceRef: { current: false }, userTouchedRuntimeRef: { current: false },
    appliedPermissionMemoryRef: { current: false }, runtimeActionSeqRef: { current: 10 },
    firstMessageRef: { current: '' }, firstMessageSelectionRef: { current: state.selection },
    attachmentsRef: { current: state.files }, prePlanPermissionModeRef: { current: null as string | null },
    setFirstMessageSelection: (value: typeof state.selection) => { state.selection = value; },
    setAttachments: (value: RemoteSerializedAttachment[]) => { state.files = value; },
    setPlanModeDraftOn: (value: boolean) => { state.plan = value; },
    setDraft: vi.fn((value: typeof state.draft) => { state.draft = value; }),
    setRemoteAgentChoice: vi.fn(),
    setPluginEngineChoice: vi.fn(),
    setModelGroupChoice: vi.fn(),
    setAttachedSourceRouteChoice: vi.fn(),
    setPinnedSourceDeviceId: vi.fn(),
  };
  const apply = (...args: Parameters<typeof restoreNewSessionDraft> extends [unknown, ...infer Rest] ? Rest : never) =>
    restoreNewSessionDraft(bindings, ...args);
  return { ...bindings, state, apply };
}

it.each([true, false])('restores Plan=%s and makes recovered text immediately available to composer actions', (enabled) => {
  const f = fixture();
  const draft = { ...DEFAULT_NEW_SESSION_DRAFT, firstMessage: 'Recovered message', model: 'saved-model', permissionMode: 'ask' };
  const files = [newSessionAttachment({ id: 'saved-file' })];
  f.apply(draft, files, { enabled, restorePermissionMode: 'ask' });
  // Slash/mention/voice actions read these refs before another text-change event.
  const caret = f.firstMessageSelectionRef.current.end;
  const edited = f.firstMessageRef.current.slice(0, caret) + ' appended' + f.firstMessageRef.current.slice(caret);
  expect(edited).toBe('Recovered message appended');
  expect(f.state.selection).toEqual({ start: draft.firstMessage.length, end: draft.firstMessage.length });
  expect(f.state.plan).toBe(enabled);
  expect(f.prePlanPermissionModeRef.current).toBe('ask');
  expect(f.state.draft).toEqual(draft);
  expect(f.attachmentsRef.current).toBe(files);
  expect(f.state.files).toBe(files);
  expect(f.userTouchedWorkspaceRef.current && f.userTouchedRuntimeRef.current && f.appliedPermissionMemoryRef.current).toBe(true);
  // A previously captured runtime preference continuation is now stale.
  expect(f.runtimeActionSeqRef.current).not.toBe(10);
});

it('splits a saved remote Agent back into the remote choice and leaves the draft local', () => {
  const f = fixture();
  const saved = { ...DEFAULT_NEW_SESSION_DRAFT, firstMessage: 'hi', agentKind: 'codex' as const, model: 'gpt-5.5',
    providerId: 'openai', effort: 'high', fastMode: true, agentDeviceId: 'share:s1', pluginEngine: null };
  f.apply(saved, [], undefined, 'controlled-a');
  expect(f.state.draft).not.toHaveProperty('agentDeviceId');
  expect(f.state.draft).not.toHaveProperty('pluginEngine');
  expect(f.setPluginEngineChoice).toHaveBeenCalledWith(null);
  expect(f.setRemoteAgentChoice).toHaveBeenCalledWith({
    controlledDeviceId: 'controlled-a',
    pick: { deviceId: 'share:s1', agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', effort: 'high', fastMode: true },
  });
  f.apply({ ...DEFAULT_NEW_SESSION_DRAFT, firstMessage: 'local' }, []);
  expect(f.setRemoteAgentChoice).toHaveBeenLastCalledWith(null);
  expect(f.setPluginEngineChoice).toHaveBeenLastCalledWith(null);
  expect(f.setModelGroupChoice).toHaveBeenLastCalledWith(null);
  expect(f.setAttachedSourceRouteChoice).toHaveBeenLastCalledWith(null);
  expect(f.setPinnedSourceDeviceId).toHaveBeenLastCalledWith(null);
});

// 2026-12-01 回归：远程插件引擎(acp-plugin:...)新建失败返回编辑时，此前 restoreNewSessionDraft 只拆出
// agentDeviceId、把 pluginEngine 留在 draft 里，导致误识别成「远程内置模型」且后续切内置模型后仍发旧 acp。
// 最小失败输入：applyPluginEnginePick(builtinDraft, remotePluginEngine) 经 restoreNewSessionDraft 恢复。
it('splits a saved remote or local plugin engine into pluginEngineChoice without poisoning draft or remoteAgentChoice', () => {
  const f = fixture();
  const builtin = {
    ...DEFAULT_NEW_SESSION_DRAFT,
    firstMessage: 'run with agy',
    agentKind: 'codex' as const,
    model: 'gpt-6.2',
    providerId: 'openai',
    effort: 'high',
    permissionMode: 'bypassPermissions',
  };
  const remoteSaved = applyPluginEnginePick(builtin, {
    providerId: 'acp-plugin:_ns__local__antigravity:antigravity',
    model: 'gemini-3-pro',
    effort: 'high',
    permissionMode: 'bypassPermissions',
    agentDeviceId: 'mac-studio',
  });
  f.apply(remoteSaved, [], undefined, 'mbp-16');
  expect(f.state.draft).not.toHaveProperty('pluginEngine');
  expect(f.state.draft).not.toHaveProperty('agentDeviceId');
  expect(f.setRemoteAgentChoice).toHaveBeenCalledWith(null);
  expect(f.setPluginEngineChoice).toHaveBeenCalledWith({
    controlledDeviceId: 'mbp-16',
    selection: {
      providerId: 'acp-plugin:_ns__local__antigravity:antigravity',
      modelId: 'gemini-3-pro',
      effort: 'high',
      deviceId: 'mac-studio',
    },
    permissionMode: 'bypassPermissions',
    recoveryPending: true,
  });
  // 恢复后若用户切回内置模型(pluginEnginePick = null)，发出参数必须走内置模型，不能残留旧 acp。
  expect(buildRemoteCreateSessionOptions(applyPluginEnginePick(f.state.draft, null))).toMatchObject({
    agentKind: 'codex',
    model: 'gpt-6.2',
    providerId: 'openai',
  });

  // 本机插件引擎恢复不带 deviceId（即便 agentDeviceId 误写为被控电脑自身）；旧版路由把远程位置只写在顶层 agentDeviceId 时也应还原到 pluginEngineChoice。
  const localSaved = applyPluginEnginePick(builtin, {
    providerId: 'acp-plugin:acme:engine',
    model: '',
    effort: '',
    permissionMode: 'default',
    agentDeviceId: 'mbp-16',
  });
  f.apply(localSaved, [], undefined, 'mbp-16');
  expect(f.setRemoteAgentChoice).toHaveBeenLastCalledWith(null);
  expect(f.setPluginEngineChoice).toHaveBeenLastCalledWith({
    controlledDeviceId: 'mbp-16',
    selection: { providerId: 'acp-plugin:acme:engine', modelId: 'default' },
    permissionMode: 'default',
    recoveryPending: true,
  });

  const legacySmartRoutedRemoteAcp = {
    ...builtin,
    agentDeviceId: 'mac-studio',
    pluginEngine: {
      providerId: 'acp-plugin:acme:engine',
      model: 'gemini-3-pro',
      effort: 'medium',
      permissionMode: 'default',
    },
  };
  f.apply(legacySmartRoutedRemoteAcp, [], undefined, 'mbp-16');
  expect(f.setRemoteAgentChoice).toHaveBeenLastCalledWith(null);
  expect(f.setPluginEngineChoice).toHaveBeenLastCalledWith({
    controlledDeviceId: 'mbp-16',
    selection: {
      providerId: 'acp-plugin:acme:engine',
      modelId: 'gemini-3-pro',
      effort: 'medium',
      deviceId: 'mac-studio',
    },
    permissionMode: 'default',
    recoveryPending: true,
  });

  // 损坏的 pluginEngine 不得退化成远程内置模型，两个状态都清空。
  f.apply({
    ...builtin,
    agentDeviceId: 'mac-studio',
    pluginEngine: { providerId: 'not-a-plugin', model: 'x', effort: '', permissionMode: 'default' },
  }, [], undefined, 'mbp-16');
  expect(f.state.draft).not.toHaveProperty('pluginEngine');
  expect(f.state.draft).not.toHaveProperty('agentDeviceId');
  expect(f.setPluginEngineChoice).toHaveBeenLastCalledWith(null);
  expect(f.setRemoteAgentChoice).toHaveBeenLastCalledWith(null);
});

it('uses the same text recovery without inventing a Plan snapshot for legacy stashes', () => {
  const f = fixture();
  f.state.plan = true;
  f.apply({ ...DEFAULT_NEW_SESSION_DRAFT, firstMessage: 'legacy draft' }, []);
  expect(f.firstMessageRef.current).toBe('legacy draft');
  expect(f.state.plan).toBe(true);
});

// 依据：自定义路由新建失败返回编辑 / 冷启动快速发送时，草稿须保留自定义路由且不把 modelGroup 漏发给 create-session。
// 覆盖缺口：restoreNewSessionDraft 此前无条件 setModelGroupChoice(null)，validateNewSessionDraft 也不认 modelGroup。
// 最小失败输入（unit）：带 modelGroup（且 resolveModelRoute 曾写入 pluginEngine / agentDeviceId）的草稿经恢复与校验。
it('restores a saved custom model group on draft recovery and validates cold-start drafts without leaking wire fields', () => {
  const f = fixture();
  const coldStartDraft = {
    ...DEFAULT_NEW_SESSION_DRAFT,
    workspaceKind: 'dialogue' as const,
    model: '',
    firstMessage: 'hello via custom route',
    modelGroup: { id: 'route-fast', name: 'Fast Route', effort: 'high' },
  };
  expect(validateNewSessionDraft(coldStartDraft)).toBeNull();
  expect(isNewSessionDraftMissingPayloadOnly({ ...coldStartDraft, firstMessage: '' })).toBe(true);
  expect(buildRemoteCreateSessionOptions(coldStartDraft)).not.toHaveProperty('modelGroup');

  // 离线待补建守卫：带自定义路由的 dialogue 不可绕过 resolveModelRoute 直接补建。
  const pendingRecord = {
    version: 1,
    accountId: 'acc',
    deviceId: 'mbp-16',
    item: {
      clientId: 'c1',
      sessionId: 's1',
      text: 'hello',
      createdAt: '2026-12-07T00:00:00.000Z',
      attachmentSlots: [],
    },
    createdAt: 1,
    state: 'queued',
    uploads: [],
    creation: {
      draft: coldStartDraft,
      needsHostCreation: true,
      deviceName: 'MBP',
      planModeArm: false,
      restorePermissionMode: null,
    },
  } as unknown as DurableOutboxRecord;
  expect(needsHostCreation(pendingRecord)).toBe(false);
  expect(needsHostCreation({
    ...pendingRecord,
    creation: {
      ...pendingRecord.creation!,
      modelRoute: { routeId: 'route-fast', isSourceRoute: false, keptModelName: '' },
    },
  })).toBe(true);

  // 即使创建管线已解析出 pluginEngine / agentDeviceId 后才失败，返回编辑仍恢复用户选中的自定义路由而非中间落点。
  const routedThenFailed = {
    ...coldStartDraft,
    agentDeviceId: 'studio-mac',
    pluginEngine: {
      providerId: 'acp-plugin:acme:engine',
      model: 'gemini-3-pro',
      effort: 'high',
      permissionMode: 'auto',
      agentDeviceId: 'studio-mac',
    },
  };
  f.apply(routedThenFailed, [], undefined, 'mbp-16');
  expect(f.state.draft).not.toHaveProperty('modelGroup');
  expect(f.state.draft).not.toHaveProperty('pluginEngine');
  expect(f.state.draft).not.toHaveProperty('agentDeviceId');
  expect(f.setPluginEngineChoice).toHaveBeenLastCalledWith(null);
  expect(f.setRemoteAgentChoice).toHaveBeenLastCalledWith(null);
  expect(f.setModelGroupChoice).toHaveBeenLastCalledWith({
    controlledDeviceId: 'mbp-16',
    id: 'route-fast',
    name: 'Fast Route',
    effort: 'high',
  });

  // 非法 src:/auto: id 不应被恢复为自定义路由。
  f.apply({ ...coldStartDraft, modelGroup: { id: 'src:merged:opus', name: 'Expanded' } }, [], undefined, 'mbp-16');
  expect(f.state.draft).not.toHaveProperty('modelGroup');
  expect(f.setModelGroupChoice).toHaveBeenLastCalledWith(null);
});
