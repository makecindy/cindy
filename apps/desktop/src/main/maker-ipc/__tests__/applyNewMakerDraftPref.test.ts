import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { sanitizeLocalCustomModelGroupSelection } from '../../../shared/modelGroups';
import { isPluginEngineEffort, pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { resolveRemoteAgentDeviceDraftPref } from '../../maker-host/newMakerDefaultsCache';
import { throwIpcError } from '../../utils/ipcValidate';

const registerSource = ts.createSourceFile(
  'register.ts',
  readFileSync(resolve(__dirname, '../register.ts'), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

let applyDraftPrefHandlerExpr: ts.Expression | undefined;
function visitRegister(node: ts.Node) {
  if (
    ts.isCallExpression(node)
    && node.expression.getText(registerSource) === 'ipcMain.handle'
    && node.arguments[0]?.getText(registerSource) === 'MAKER_INVOKE.APPLY_NEW_MAKER_DRAFT_PREF'
    && node.arguments[1]
  ) {
    applyDraftPrefHandlerExpr = node.arguments[1];
  }
  ts.forEachChild(node, visitRegister);
}
visitRegister(registerSource);
if (!applyDraftPrefHandlerExpr) {
  throw new Error('MAKER_INVOKE.APPLY_NEW_MAKER_DRAFT_PREF handler missing');
}
const applyDraftPrefCode = ts.transpileModule(`(${applyDraftPrefHandlerExpr.getText(registerSource)})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

const appSource = ts.createSourceFile(
  'App.tsx',
  readFileSync(resolve(__dirname, '../../../renderer/App.tsx'), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

let onDraftPrefApplyExpr: ts.Expression | undefined;
function visitApp(node: ts.Node) {
  if (
    ts.isCallExpression(node)
    && node.expression.getText(appSource) === 'window.electronAPI.onMakerDraftPrefApply'
    && node.arguments[0]
  ) {
    onDraftPrefApplyExpr = node.arguments[0];
  }
  ts.forEachChild(node, visitApp);
}
visitApp(appSource);
if (!onDraftPrefApplyExpr) {
  throw new Error('App.onMakerDraftPrefApply callback missing');
}
const onDraftPrefApplyCode = ts.transpileModule(`(${onDraftPrefApplyExpr.getText(appSource)})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function invokeApplyDraftPref(pref: unknown) {
  const broadcastToAllWindows = vi.fn();
  const handler = runInNewContext(applyDraftPrefCode, {
    throwIpcError,
    resolveRemoteAgentDeviceDraftPref,
    sanitizeLocalCustomModelGroupSelection,
    isSharedPermissionMode,
    pluginEngineKeyFromProviderId,
    isPluginEngineEffort,
    MAKER_PUSH: { DRAFT_PREF_APPLY: 'maker:draft-pref:apply' },
    broadcastToAllWindows,
  }) as (_event: unknown, payload: unknown) => void;
  handler({}, pref);
  return broadcastToAllWindows;
}

describe('maker:apply-new-maker-draft-pref permissionMode write-back', () => {
  it('accepts standalone and combined permissionMode and rejects invalid payloads', () => {
    const standalone = invokeApplyDraftPref({ active: true, permissionMode: 'bypassPermissions' });
    expect(standalone).toHaveBeenCalledExactlyOnceWith('maker:draft-pref:apply', {
      active: true,
      permissionMode: 'bypassPermissions',
    });

    const withAcp = invokeApplyDraftPref({
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-4-neon',
      active: true,
      permissionMode: 'auto',
    });
    expect(withAcp).toHaveBeenCalledExactlyOnceWith('maker:draft-pref:apply', {
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-4-neon',
      active: true,
      selectDraftAgent: true,
      permissionMode: 'auto',
    });

    const withBuiltin = invokeApplyDraftPref({
      agent: 'claude-code',
      providerId: 'anthropic',
      modelId: 'claude-opus-5-5',
      active: true,
      permissionMode: 'acceptEdits',
    });
    expect(withBuiltin).toHaveBeenCalledExactlyOnceWith('maker:draft-pref:apply', {
      agent: 'claude-code',
      providerId: 'anthropic',
      modelId: 'claude-opus-5-5',
      active: true,
      permissionMode: 'acceptEdits',
    });

    for (const invalid of [
      { active: false, permissionMode: 'bypassPermissions' },
      { active: true, permissionMode: 'plan' },
      { active: true, permissionMode: 'bogus' },
      {
        agent: 'claude-code',
        providerId: 'anthropic',
        modelId: 'claude-opus-5-5',
        active: true,
        taskProviderId: 'p1',
        permissionMode: 'bypassPermissions',
      },
    ]) {
      expect(() => invokeApplyDraftPref(invalid)).toThrow(/INVALID_PARAMS/);
    }
  });

  it('applies broadcast permissionMode in App renderer listener for standalone, acp, and built-in updates', () => {
    const setDraftPermissionMode = vi.fn();
    const applyRemoteDraftModelGroupPreference = vi.fn();
    const applyRemoteDraftPluginEnginePreference = vi.fn();
    const applyPluginEngineDraftRoute = vi.fn();
    const applyAgentDeviceModelPreference = vi.fn();
    const patchVendorPrefs = vi.fn();
    const listener = runInNewContext(onDraftPrefApplyCode, {
      setDraftPermissionMode,
      applyRemoteDraftModelGroupPreference,
      applyRemoteDraftPluginEnginePreference,
      applyPluginEngineDraftRoute,
      applyAgentDeviceModelPreference,
      applyAppDefaultModelSelectionAndSyncMemory: vi.fn(),
      syncNewMakerPrefs: vi.fn(),
      agentKindToVendor: (agent: string) => (agent === 'claude-code' ? 'cc' : agent),
      patchVendorPrefs,
      patchVendorPrefsPreservingModelChoice: vi.fn(),
      patchVendorPrefsFromTaskModelSwitch: vi.fn(),
      resolveDraftEffectiveProviderId: vi.fn(),
      getCachedProvidersSnapshot: vi.fn(),
      getDraft: vi.fn(),
      isModelEnabled: vi.fn(),
      setProviderModelChoice: vi.fn(),
      setProviderModelEffort: vi.fn(),
      setProviderModelFast: vi.fn(),
      setProviderModelThinking: vi.fn(),
      setEffortForModel: vi.fn(),
      setFastModeForModel: vi.fn(),
    }) as (payload: Record<string, unknown>) => void;

    listener({ active: true, permissionMode: 'bypassPermissions' });
    expect(setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('bypassPermissions');

    setDraftPermissionMode.mockClear();
    listener({
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-4-neon',
      active: true,
      selectDraftAgent: true,
      permissionMode: 'auto',
    });
    expect(applyRemoteDraftPluginEnginePreference).toHaveBeenCalledOnce();
    expect(setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('auto');

    setDraftPermissionMode.mockClear();
    listener({
      agent: 'codex',
      providerId: 'openai',
      modelId: 'gpt-6.2-sol',
      active: true,
      permissionMode: 'ask',
    });
    expect(patchVendorPrefs).toHaveBeenCalledOnce();
    expect(setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('ask');

    setDraftPermissionMode.mockClear();
    listener({ active: false, permissionMode: 'bypassPermissions' });
    expect(setDraftPermissionMode).not.toHaveBeenCalled();
  });
});
