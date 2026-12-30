import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { isIpcError } from '../../../shared/ipc-errors.js';
import { parseScheduledModelBaseline } from '../../../shared/scheduledModelBaseline.js';
import { isPluginEngineKind, makerToDbEngineKind } from '../../../shared/agentKindConversion.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import {
  applyScheduledModelSelection,
  createScheduledModelScope,
  createScheduledModelSelectionResolver,
  type ScheduledModelSelection,
} from '../scheduledModelSelection.js';
import {
  admitLocalPluginEngineSwitchTarget,
  admitLocalPluginEngineSwitchTargetFromEngines,
} from '../pluginEngineLocalAdmission.js';

const h = vi.hoisted(() => ({
  engines: [] as PluginEngineView[],
  settings: new Map<string, { disabledModels?: readonly string[] }>(),
}));

vi.mock('../pluginEnginesIpc.js', () => ({
  listPluginEngineViewsForAdmission: vi.fn(async () => h.engines),
  pluginEngineSettingsOf: vi.fn((provider: { key: string }) => h.settings.get(provider.key) ?? {}),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({}),
}));

const KEY = '_ns__local__dsh-acp:dsh';
const PROVIDER = `acp-plugin:${KEY}`;
const emptyCatalog: PluginEngineView = {
  key: KEY,
  providerId: PROVIDER,
  ghostId: '_ns__local__dsh-acp',
  harnessId: 'dsh',
  name: 'DeepSeek Harness',
  availability: { state: 'available' },
  models: [],
  defaultModelAllowed: false,
  permissionModes: [{ id: 'default', displayName: 'Default' }],
  defaultPermissionMode: 'default',
};

describe('local plugin engine target admission with a missing catalog', () => {
  beforeEach(() => {
    h.settings.clear();
    h.engines = [emptyCatalog];
  });

  it('keeps a saved model when the catalog is missing and another model is disabled', async () => {
    h.settings.set(KEY, { disabledModels: ['no-levels'] });
    const failure = await admitLocalPluginEngineSwitchTarget({
      providerId: PROVIDER, model: 'deepseek-v4', effort: 'high',
    }).catch((error: unknown) => error);
    expect(isIpcError(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'MODEL_CATALOG_UNCONFIRMED' });
    expect((failure as Error).message).not.toContain('重新选择模型');
  });

  it('keeps the error code when the engines were already loaded', () => {
    h.settings.set(KEY, { disabledModels: ['no-levels'] });
    let failure: unknown;
    try {
      admitLocalPluginEngineSwitchTargetFromEngines({
        providerId: PROVIDER, model: 'deepseek-v4', effort: 'high',
      }, h.engines);
    } catch (error) {
      failure = error;
    }
    expect(isIpcError(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'MODEL_CATALOG_UNCONFIRMED' });
  });

  it('still reports a saved model that was turned off in Settings', async () => {
    h.settings.set(KEY, { disabledModels: ['deepseek-v4'] });
    await expect(admitLocalPluginEngineSwitchTarget({ providerId: PROVIDER, model: 'deepseek-v4' }))
      .rejects.toThrow('已在「设置 → 模型供应商」中关闭');
  });

  it('still refuses an unlisted model when the catalog is confirmed', async () => {
    h.engines = [{
      ...emptyCatalog,
      models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4' }],
      disabledModels: [{ id: 'no-levels', displayName: 'No levels' }],
    }];
    h.settings.set(KEY, { disabledModels: ['no-levels'] });
    await expect(admitLocalPluginEngineSwitchTarget({ providerId: PROVIDER, model: 'typo' }))
      .rejects.toThrow('当前没有开放这个模型');
  });
});

const register = ts.createSourceFile(
  'register.ts',
  readFileSync(new URL('../register.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
function registeredFunction(name: string, deps: Record<string, unknown>) {
  let declaration: ts.FunctionDeclaration | ts.ArrowFunction | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(register) === name && ts.isArrowFunction(node.initializer)) declaration = node.initializer;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    if (ts.isVariableDeclaration(node) && node.name.getText(register) === name && node.initializer && ts.isArrowFunction(node.initializer)) declaration = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(register);
  if (!declaration) throw new Error('Production function missing: ' + name);
  const js = ts.transpileModule('return (' + declaration.getText(register) + ');', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(deps), js)(...Object.values(deps));
}

describe('scheduled baseline restore with a missing local plugin catalog', () => {
  beforeEach(() => {
    h.settings.clear();
    h.engines = [emptyCatalog];
  });

  it('keeps the error code and the saved baseline without triggering unavailable-baseline recovery', async () => {
    h.settings.set(KEY, { disabledModels: ['no-levels'] });
    const baseline: ScheduledModelSelection = {
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'deepseek-v4',
      providerId: PROVIDER,
      effort: 'high',
      fastMode: false,
      permissionMode: 'default',
    };
    const original = JSON.stringify({ ...baseline, scopeId: 'scope-acp' });
    let stored: string | null = original;
    const recover = vi.fn(async () => {
      stored = null;
      return true;
    });
    const applyScheduledProfile = registeredFunction('applyScheduledProfile', {
      resolveScheduledExecutionSelection: async (_id: string, selection: ScheduledModelSelection) => selection,
      applyScheduledModelSelection,
      createScheduledModelSelectionResolver,
      readSshCodexModelList: vi.fn(),
      listSshCodexProviders: vi.fn(),
      agentSwitchDeps: {
        getSessionRow: async () => ({
          agentKind: 'acp',
          providerId: PROVIDER,
          permissionMode: 'default',
          status: 'active',
          source: 'desktop',
          remoteHostId: null,
          agentDeviceId: null,
        }),
      },
      dbToMakerEngineKind: (kind: string) => (kind === 'cc' ? 'claude-code' : kind),
      parseScheduledModelBaseline,
      makerToDbEngineKind,
      isPluginEngineKind,
      readDesktopModelGroupTaskAccount: () => undefined,
      switchScheduledTaskAccount: () => undefined,
      assertScheduledTaskAccountAvailable: () => {},
      recordScheduledTaskAccountBeforeMove: async () => {},
      persistSessionFields: async () => {},
      readUsableAgentDeviceProviders: vi.fn(),
      assertModelRouteUsable: vi.fn(),
      shouldApplyExclusiveProviderRerouteLive: vi.fn(() => false),
      resolveScheduledModelSelectionLive: vi.fn(),
      listPluginEngineViewsForAdmission: async () => h.engines,
      admitLocalPluginEngineSwitchTargetFromEngines,
      recordScheduledBoundByokModel: (selection: ScheduledModelSelection) => selection,
      isScheduledBaselinePermissionMode: () => true,
      isIpcError,
      throwIpcError,
      getDbClient: vi.fn(),
      sessions: {},
      performSessionAgentSwitch: vi.fn(),
      applyScheduledRuntimeModelSelection: vi.fn(),
      applySessionRuntimeSelection: vi.fn(),
      isSessionInTurn: () => false,
      maker: { getSession: () => undefined },
    });
    const scope = createScheduledModelScope({
      createId: () => 'new-scope',
      isBusy: () => false,
      read: async () => ({ profile: baseline, baseline: stored }),
      write: async (_id, value) => {
        stored = value ? JSON.stringify(value) : null;
        return true;
      },
      apply: async (sessionId, route) => {
        await applyScheduledProfile(sessionId, route);
      },
      recoverUnavailableBaseline: recover,
    });

    await expect(scope.restore('task')).rejects.toMatchObject({ code: 'MODEL_CATALOG_UNCONFIRMED' });
    expect(stored).toBe(original);
    expect(recover).not.toHaveBeenCalled();
  });
});
