import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { sanitizeLocalCustomModelGroupSelection, sanitizeLocalDraftModelGroupSelection } from '../../../shared/modelGroups';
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
let applyDraftRouteDeclaration: ts.FunctionDeclaration | undefined;
function visitRegister(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'applyNewMakerDraftRoute') {
    applyDraftRouteDeclaration = node;
  }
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

if (!applyDraftRouteDeclaration) {
  throw new Error('applyNewMakerDraftRoute missing');
}
const applyDraftRouteCode = ts.transpileModule(
  `(${applyDraftRouteDeclaration.getText(registerSource).replace(/^export\s+/, '')})`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText;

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
    sanitizeLocalDraftModelGroupSelection,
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

    applyRemoteDraftModelGroupPreference.mockClear();
    applyRemoteDraftPluginEnginePreference.mockClear();
    listener({
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-4-neon',
      active: true,
      selectDraftAgent: true,
      modelGroup: { type: 'route', id: 'src:merged:neon' },
    });
    expect(applyRemoteDraftPluginEnginePreference).toHaveBeenCalledOnce();
    expect(applyRemoteDraftModelGroupPreference).toHaveBeenCalledExactlyOnceWith({
      type: 'route',
      id: 'src:merged:neon',
    });

    applyRemoteDraftModelGroupPreference.mockClear();
    applyAgentDeviceModelPreference.mockClear();
    listener({
      agent: 'claude-code',
      providerId: 'anthropic',
      modelId: 'claude-opus-5-6',
      agentDeviceId: 'share:peer-a',
      active: true,
      modelGroup: { type: 'route', id: 'src:merged:opus' },
    });
    expect(applyAgentDeviceModelPreference).toHaveBeenCalledOnce();
    expect(applyRemoteDraftModelGroupPreference).toHaveBeenCalledExactlyOnceWith({
      type: 'route',
      id: 'src:merged:opus',
    });
  });

  it('accepts expanded source routes standalone and combined with acp or built-in draft prefs', () => {
    const standalone = invokeApplyDraftPref({
      active: true,
      modelGroup: { type: 'route', id: 'src:merged:opus' },
    });
    expect(standalone).toHaveBeenCalledExactlyOnceWith('maker:draft-pref:apply', {
      active: true,
      modelGroup: { type: 'route', id: 'src:merged:opus' },
    });

    const withAcp = invokeApplyDraftPref({
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-4-neon',
      active: true,
      modelGroup: { type: 'route', id: 'src:merged:neon' },
    });
    expect(withAcp).toHaveBeenCalledExactlyOnceWith('maker:draft-pref:apply', {
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-4-neon',
      active: true,
      selectDraftAgent: true,
      modelGroup: { type: 'route', id: 'src:merged:neon' },
    });

    for (const invalid of [
      { active: true, modelGroup: { type: 'route', id: 'auto:anthropic' } },
      { active: true, modelGroup: { type: 'route', id: 'src:merged:opus', deviceId: 'pc-2' } },
    ]) {
      expect(() => invokeApplyDraftPref(invalid)).toThrow(/INVALID_PARAMS/);
    }
  });
});

describe('quota panel local source selection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { from: 'built-in engine', overlay: {} },
    {
      from: 'plugin engine',
      overlay: { pluginEngine: { providerId: 'acp-plugin:old:eng', modelId: 'default' }, pluginEngineSourcePinned: true },
    },
    { from: 'model group', overlay: { modelGroup: { type: 'route' as const, id: 'route-fast' } } },
  ])('switches the draft from a $from to the clicked source and keeps its text and attachments', async ({ overlay }) => {
    const storage = new Map<string, string>();
    const localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      key: (index: number) => [...storage.keys()][index] ?? null,
      get length() { return storage.size; },
    };
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('window', { localStorage, addEventListener() {}, removeEventListener() {} });
    const store = await import('../../../renderer/state/newMakerDraft');
    const composer = await import('../../../renderer/lib/composerDraftStore');
    const { NEW_MAKER_DRAFT_KEY } = await import('../../../renderer/features/cc-agent/newMakerDraftKeys');
    store.__resetForTest();
    store.consumePendingLocalPluginEngineNavigation();
    store.patchVendorPrefs('cc', { model: 'claude-opus-5-5', providerId: 'anthropic' }, { selectVendor: true });
    store.patchDraft({ workingDir: '/project', extraDirs: ['/extra'], ...overlay });
    const text = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'unfinished request' }] }] };
    const attachment = { id: 'a1', name: 'notes.txt', path: '/project/notes.txt', size: 5, ext: 'txt', category: 'file' as const, mimeType: 'text/plain' };
    composer.saveDraft(NEW_MAKER_DRAFT_KEY, { text, attachments: [attachment] });

    let sideWindow = true;
    const listener = runInNewContext(onDraftPrefApplyCode, {
      ...store,
      agentKindToVendor: (agent: string) => (agent === 'claude-code' ? 'cc' : agent),
      setProviderModelChoice: vi.fn(),
      setProviderModelFast: vi.fn(),
      isSecondaryWindow: () => sideWindow,
      isSidebarWindow: () => false,
    }) as (payload: unknown) => void;
    const applyRoute = runInNewContext(applyDraftRouteCode, {
      MAKER_PUSH: { DRAFT_PREF_APPLY: 'maker:draft-pref:apply' },
      broadcastToAllWindows: (_channel: string, payload: unknown) => listener(payload),
    }) as (route: unknown) => void;
    const route = { harness: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', effort: 'high', fastMode: false };
    applyRoute(route);
    expect(store.getDraft()).toMatchObject({ vendor: 'cc', ...overlay });
    expect(store.consumePendingLocalPluginEngineNavigation()).toBe(false);

    sideWindow = false;
    applyRoute(route);

    const draft = store.getDraft();
    expect(draft).toMatchObject({
      vendor: 'codex',
      pluginEngine: null,
      modelGroup: null,
      workingDir: '/project',
      extraDirs: ['/extra'],
    });
    expect(draft.lastByVendor.codex).toMatchObject({ model: 'gpt-6.2-sol', providerId: 'openai', effort: 'high' });
    expect(store.isDraftSourcePinned(draft)).toBe(true);
    expect(composer.getDraft(NEW_MAKER_DRAFT_KEY)).toMatchObject({ text, attachments: [attachment] });
  });
});
