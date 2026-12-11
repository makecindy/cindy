import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { callbacksFromSessionModule } from './loadSidebarCallback';

const sessionCallback = callbacksFromSessionModule('CCAgentSessionView.tsx');

type SafetySwitchState = {
  sessionId: string;
  errorKey: string;
  model: string;
  source?: 'staged-model-group';
  selectionKey?: string;
} | null;

describe('CCAgentSessionView staged model-group safety refusal detach', () => {
  it('clears staged safety-refusal model state when detaching a deferred Smart Routing route, without clearing manual switches', async () => {
    let safetyState: SafetySwitchState = null;
    const setSafetyRefusalSwitchedModel = (
      next: SafetySwitchState | ((prev: SafetySwitchState) => SafetySwitchState),
    ) => {
      safetyState = typeof next === 'function' ? next(safetyState) : next;
    };
    const activeSafetyRefusalKeyRef = { current: 'live:err-1' };
    const noteSafetyRefusalModelSwitched = sessionCallback('noteSafetyRefusalModelSwitched', {
      sessionId: 's1',
      activeSafetyRefusalKeyRef,
      setSafetyRefusalSwitchedModel,
    });
    const clearStagedSafetyRefusalModelSwitch = sessionCallback('clearStagedSafetyRefusalModelSwitch', {
      sessionId: 's1',
      setSafetyRefusalSwitchedModel,
    });

    const setDetachedBindingKey = vi.fn();
    const finishSwitch = vi.fn();
    const toast = { success: vi.fn(), warning: vi.fn() };
    const switchTaskByModelGroup = sessionCallback('switchTaskByModelGroup', {
      sessionId: 's1',
      hasPendingAgentSendDispatch: () => false,
      hasPendingAgentSwitchOperation: () => false,
      beginAgentSwitchOperation: () => finishSwitch,
      sessionNavigationVersionRef: { current: 1 },
      session: { agentKind: 'codex', providerId: 'openai', agentDeviceId: null, remoteHostId: null },
      modelGroupsConfig: null,
      findModelGroupRoute: () => null,
      modelGroupsTaskDeviceId: null,
      resolveDeviceModelGroup: vi.fn(),
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        supportsDeferredSessionSelection: true,
        groupName: 'Expert',
        modelName: 'Claude Opus 4.6',
        sourceName: 'Anthropic',
        route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-6' },
      })),
      isSameAcpModelRoute: () => false,
      stageDeviceSessionModelGroup: vi.fn(),
      stageSessionModelGroup: vi.fn(async () => ({ staged: true })),
      setDetachedBindingKey,
      noteSafetyRefusalModelSwitched,
      toast,
      t: (key: string) => key,
      uiLocale: 'zh-CN',
      modelGroupSwitchLocationName: () => null,
      modelGroupSwitchFailedText: () => 'failed',
      modelGroupSwitchUnavailableText: () => 'unavailable',
      pluginEngineSwitchSelectRef: { current: null },
      sessionModelPickRef: { current: null },
      isPluginEngineEffort: () => false,
      dbToMakerAgentKind: (kind: string) => kind,
      bindDeviceModelGroupSession: vi.fn(),
      bindModelGroupSession: vi.fn(),
    });

    expect(await switchTaskByModelGroup({ type: 'route', id: 'expert' })).toBe(true);
    expect(safetyState).toEqual({
      sessionId: 's1',
      errorKey: 'live:err-1',
      model: 'claude-opus-4-6',
      source: 'staged-model-group',
      selectionKey: 'route:expert',
    });

    const unbindModelGroupSession = vi.fn(async () => true);
    const detachTaskModelGroup = sessionCallback('detachTaskModelGroup', {
      sessionId: 's1',
      hasPendingAgentSwitchOperation: () => false,
      beginAgentSwitchOperation: () => finishSwitch,
      sessionManagedKey: 's1\u0000route:expert',
      setDetachedBindingKey,
      clearStagedSafetyRefusalModelSwitch,
      modelGroupsTaskDeviceId: null,
      unbindDeviceModelGroupSession: vi.fn(),
      unbindModelGroupSession,
      toast,
      t: (key: string) => key,
    });

    expect(detachTaskModelGroup()).toBe(true);
    expect(safetyState).toBeNull();
    expect(setDetachedBindingKey).toHaveBeenCalledWith('s1\u0000route:expert');
    await Promise.resolve();
    expect(unbindModelGroupSession).toHaveBeenCalledWith('s1');

    noteSafetyRefusalModelSwitched('claude-sonnet-4-6');
    expect(safetyState).toEqual({
      sessionId: 's1',
      errorKey: 'live:err-1',
      model: 'claude-sonnet-4-6',
    });
    expect(detachTaskModelGroup()).toBe(true);
    expect(safetyState).toEqual({
      sessionId: 's1',
      errorKey: 'live:err-1',
      model: 'claude-sonnet-4-6',
    });
  });

  it('clears a staged safety-refusal route on external pendingSwitch loss only after latching and only when idle', () => {
    const file = readFileSync(resolve('src/renderer/features/cc-agent/CCAgentSessionView.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const anchor = file.indexOf('const sawStagedSafetyBindingRef =');
    const effectStart = file.indexOf('useEffect(() => {', anchor);
    const effectEnd = file.indexOf('clearStagedSafetyRefusalModelSwitch,\n  ]);', effectStart);
    expect(anchor).toBeGreaterThan(-1);
    expect(effectStart).toBeGreaterThan(anchor);
    expect(effectEnd).toBeGreaterThan(effectStart);
    const bodyStart = file.indexOf('() => {', effectStart);
    const bodyEnd = file.lastIndexOf('}, [', effectEnd);
    const fnJs = ts.transpileModule(
      `const runEffect = ${file.slice(bodyStart, bodyEnd + 1)}; return runEffect;`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;

    let safetyState: SafetySwitchState = {
      sessionId: 's1',
      errorKey: 'live:err-1',
      model: 'claude-opus-4-6',
      source: 'staged-model-group',
      selectionKey: 'route:expert',
    };
    const clearStagedSafetyRefusalModelSwitch = vi.fn(() => {
      safetyState = null;
    });
    const sawStagedSafetyBindingRef = { current: null as { sessionId: string; errorKey: string; selectionKey: string } | null };
    const run = (opts: {
      stagedSafetySelectionKey: string | null;
      taskModelGroupSwitchBusy?: boolean;
      isStreaming?: boolean;
      isRunning?: boolean;
      sendDispatch?: boolean;
      pendingRetry?: boolean;
    }) => {
      const bindings = {
        sessionId: 's1',
        activeSafetyRefusalKey: 'live:err-1',
        safetyRefusalSwitchedModel: safetyState,
        stagedSafetySelectionKey: opts.stagedSafetySelectionKey,
        sawStagedSafetyBindingRef,
        taskModelGroupSwitchBusy: opts.taskModelGroupSwitchBusy ?? false,
        isStreaming: opts.isStreaming ?? false,
        agentStatus: { isRunning: opts.isRunning ?? false },
        hasPendingAgentSendDispatch: () => opts.sendDispatch ?? false,
        pendingSafetySwitchRetryRef: { current: opts.pendingRetry ? { sessionId: 's1' } : null },
        clearStagedSafetyRefusalModelSwitch,
      };
      new Function(...Object.keys(bindings), fnJs)(...Object.values(bindings))();
    };

    run({ stagedSafetySelectionKey: null });
    expect(clearStagedSafetyRefusalModelSwitch).not.toHaveBeenCalled();

    run({ stagedSafetySelectionKey: 'route:expert' });
    expect(sawStagedSafetyBindingRef.current).toEqual({
      sessionId: 's1',
      errorKey: 'live:err-1',
      selectionKey: 'route:expert',
    });

    run({ stagedSafetySelectionKey: null, pendingRetry: true });
    expect(clearStagedSafetyRefusalModelSwitch).not.toHaveBeenCalled();

    run({ stagedSafetySelectionKey: null, sendDispatch: true });
    expect(clearStagedSafetyRefusalModelSwitch).not.toHaveBeenCalled();

    run({ stagedSafetySelectionKey: null, isStreaming: true });
    expect(clearStagedSafetyRefusalModelSwitch).not.toHaveBeenCalled();

    run({ stagedSafetySelectionKey: null });
    expect(clearStagedSafetyRefusalModelSwitch).toHaveBeenCalledTimes(1);
    expect(safetyState).toBeNull();
  });
});
