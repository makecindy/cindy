import { sharedTaskHostPeer } from '@cindy/device-link';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { pluginEngineSessionCreateFields, remotePluginEngineChoices, resolveActivePluginEngine } from '@/lib/pluginEngineSelection';
import { readLegacyTeamMember } from '@/features/cc-agent/workerTeamDraft';
import { createWorkerDraft } from '@/features/cc-agent/workerFormDraft';
import type { PluginEngineView } from '../../shared/pluginEngines';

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

type DraftModule = typeof import('@/state/newMakerDraft');

let memStorage = new MemLocalStorage();
const storageListeners: Array<(event: StorageEvent) => void> = [];
const testWindow = {
  localStorage: memStorage,
  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (type === 'storage' && typeof listener === 'function') {
      storageListeners.push(listener as (event: StorageEvent) => void);
    }
  },
  removeEventListener() {},
};
let engineFollow: typeof import('../features/cc-agent/remoteDraftEngineFollow');
let draftStore: DraftModule;
let secondWindow: DraftModule;
let onStorage: ((event: StorageEvent) => void) | undefined;

beforeAll(async () => {
  vi.stubGlobal('window', testWindow);
  vi.stubGlobal('localStorage', memStorage);
  secondWindow = await import('@/state/newMakerDraft');
  // reset-modules: 第二个 renderer 窗口需要独立的模块内存,只在文件开始时加载一次
  vi.resetModules();
  storageListeners.length = 0;
  draftStore = await import('@/state/newMakerDraft');
  engineFollow = await import('../features/cc-agent/remoteDraftEngineFollow');
  onStorage = storageListeners.at(-1);
});

beforeEach(() => {
  memStorage = new MemLocalStorage();
  testWindow.localStorage = memStorage;
  vi.stubGlobal('localStorage', memStorage);
  draftStore.__reloadForTest();
  engineFollow.resetRemoteDraftEngineFollow();
});

async function loadModule() {
  return draftStore;
}

async function reloadModule() {
  draftStore.__reloadForTest();
  return draftStore;
}

async function openSecondWindow() {
  secondWindow.__reloadForTest();
  return secondWindow;
}

describe('newMakerDraft store', () => {
  it.each([false, true])('keeps a team with canvas=%s on its own account after a legacy draft rewrite', async (includeCanvas) => {
    const store = await loadModule();
    const owner = 'team/draft owner';
    store.setNewMakerDraftOwner(owner);
    const legacyKey = `${store.__STORAGE_KEY}:${encodeURIComponent(owner)}`;
    const values = { ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask: 'Check the changes' };
    const team = {
      version: 1 as const,
      draft: { members: [{ id: 'member', values }], pinnedDevices: [], customRoles: [] },
      ...(includeCanvas ? { canvas: {
        lead: { name: 'Verify delivery', agent: 'codex' as const },
        devices: [],
        members: { member: { name: 'Review 2', model: 'GPT-5.5', followsCompanionModel: false } },
      } } : {}),
      members: [{ id: 'member', form: {
        role: 'reviewer', agent: 'codex' as const, model: values.model, providerId: null,
        initialTask: values.initialTask, followsWorkerPermissionDefault: true as const,
        projectPath: '/project', workingDir: '/project', worktree: { sourceBranch: 'main' },
      } }],
    };
    store.patchCollab({ enabled: true, team });

    const legacy = JSON.parse(memStorage.getItem(legacyKey)!);
    expect(legacy.collab).toMatchObject({ enabled: false });
    expect(legacy.collab).not.toHaveProperty('team');
    memStorage.setItem(legacyKey, JSON.stringify({
      ...legacy, collab: { enabled: false, worker: 'cc' }, permissionMode: 'bypassPermissions',
    }));

    await reloadModule();
    store.setNewMakerDraftOwner('different-owner');
    expect(store.getDraft().collab.team).toBeUndefined();
    store.setNewMakerDraftOwner(owner);
    expect(store.getDraft().collab).toMatchObject({ enabled: true, team });
    expect(store.getDraft().permissionMode).toBe('bypassPermissions');
    store.resetDraftWorkspaceTargets();
    await reloadModule();
    store.setNewMakerDraftOwner(owner);
    expect(store.getDraft().collab).toMatchObject({ enabled: false });
    expect(store.getDraft().collab.team).toBeUndefined();
  });

  it.each([['cc', 'claude-code'], ['codex', 'codex']] as const)(
    'recovers one %s member from a legacy draft with no Worker configuration',
    async (worker, agent) => {
      const store = await loadModule();
      memStorage.setItem(store.__STORAGE_KEY, JSON.stringify({ collab: { enabled: true, worker } }));
      await reloadModule();

      const rows = readLegacyTeamMember(store.getDraft().collab)?.members;
      expect(rows).toHaveLength(1);
      expect(rows?.[0].values).toMatchObject({
        agent, model: expect.any(String), permissionChosen: false, modelSelectionChosen: false,
      });
      expect(rows?.[0].values.model).not.toBe('');
    },
  );

  it('uses a stored legacy Worker as a single member when entering team planning', async () => {
    const store = await loadModule();
    store.patchCollab({ enabled: true, worker: 'pi', workerConfig: {
      role: 'tester', model: 'claude-sonnet-5', effort: 'high', followsWorkerPermissionDefault: true,
    } });
    await reloadModule();
    const collab = store.getDraft().collab;

    expect(readLegacyTeamMember(collab)?.members.map(member => member.values)).toMatchObject([{
      selectedRole: 'tester', agent: 'pi', model: 'claude-sonnet-5', effort: 'high', permissionChosen: false,
    }]);
    expect(collab.team).toBeUndefined();
  });

  it('默认状态:vendor=cc,workingDir=null,lastByVendor 各 vendor 的硬默认填齐', async () => {
    const { getDraft } = await loadModule();
    const d = getDraft();
    expect(d.vendor).toBe('cc');
    expect(d.workingDir).toBeNull();
    expect(d.lastByVendor.cc.permissionMode).toBe('auto');
    expect(d.lastByVendor.cc.effort).toBe('medium');
    expect(d.lastByVendor.cc.model.length).toBeGreaterThan(0);
    expect(d.lastByVendor.codex.permissionMode).toBe('auto');
    expect(d.lastByVendor.codex.effort).toBe('high');
    expect(d.lastByVendor.pi.permissionMode).toBe('auto');
    const { coldStartModelIdForVendor } = await import('@/lib/modelDefinitions');
    expect(d.lastByVendor.codex.model).toBe(coldStartModelIdForVendor('codex'));
    expect(d.lastByVendor.cc.model).toBe(coldStartModelIdForVendor('cc'));
    expect(d.fastModeByModel).toEqual({});
    expect(d.effortByModel).toEqual({});
    expect(d.worktreeEnabled).toBe(false);
    expect(d.worktreePreferenceCustomized).toBe(false);
    expect(d.defaultTupleCustomized).toBe(false);
    expect(d.defaultTupleSelectionCustomized).toBe(false);
  });

  it('产品默认原子写入完整组合，但不伪装成用户显式选模', async () => {
    const { applySuggestedDefaultTuple, getDraft } = await loadModule();
    expect(
      applySuggestedDefaultTuple({
        vendor: 'codex',
        providerId: 'openai',
        model: 'chatgpt/gpt-5.6-sol',
        effort: 'high',
      }),
    ).toBe(true);
    expect(getDraft()).toMatchObject({
      vendor: 'codex',
      defaultTupleCustomized: false,
      lastByVendor: {
        codex: {
          providerId: 'openai',
          model: 'chatgpt/gpt-5.6-sol',
          effort: 'high',
        },
      },
    });
    expect(getDraft().modelChosenByVendor.codex).toBeUndefined();

    const reloaded = await reloadModule();
    expect(reloaded.getDraft().defaultTupleCustomized).toBe(false);
  });

  it.each([false, true])('Gateway 后到不抢订阅，Codex 后到只更新未自定义草稿（手动选择=%s）', async (customized) => {
    const { resolveNewMakerDefaultTuple } = await import('@/lib/newMakerDefaultTuple');
    const { applySuggestedDefaultTuple, getDraft, markDefaultTupleCustomized } = await loadModule();
    const sources: import('@cindy/model-providers').ProviderView[] = [
      {
        id: 'anthropic',
        name: 'Claude',
        source: 'builtin',
        connected: true,
        agents: ['claude-code'],
        auth: { method: 'oauth' },
        access: { kind: 'subscription', product: 'Claude' },
        routing: {},
        models: {
          'claude-code': [
            {
              id: 'claude-opus-5-5',
              name: 'Opus',
              contextWindow: 272000,
              efforts: ['high'],
              defaultEffort: 'high',
            },
          ],
        },
      },
    ];
    const resolve = () =>
      resolveNewMakerDefaultTuple({
        providers: sources,
        providersLoading: false,
        availableAgents: new Set(['cc', 'codex', 'pi']),
        availableAgentsLoaded: true,
      })!;
    expect(applySuggestedDefaultTuple(resolve())).toBe(true);
    expect(getDraft().vendor).toBe('cc');
    if (customized) markDefaultTupleCustomized();
    sources.push({
      id: 'xd',
      name: 'Cindy AI',
      source: 'builtin',
      connected: true,
      agents: ['pi'],
      auth: { method: 'managed' },
      access: { kind: 'managed' },
      routing: {},
      models: {
        pi: [
          {
            id: 'auto',
            name: 'Auto',
            contextWindow: 200000,
            efforts: ['high'],
            defaultEffort: 'high',
            newSessionDefault: ['pi'],
            modalities: { input: ['text', 'image'], output: ['text'] },
          },
        ],
      },
    });
    expect(applySuggestedDefaultTuple(resolve())).toBe(false);
    expect(getDraft().vendor).toBe('cc');
    sources.push({ ...sources[0]!, id: 'openai', agents: ['codex'],
      access: { kind: 'subscription', product: 'ChatGPT' },
      models: { codex: [{ id: 'gpt-6.2-sol', name: 'Sol', contextWindow: 272000, efforts: ['high'], defaultEffort: 'high' }] },
    });
    expect(applySuggestedDefaultTuple(resolve())).toBe(!customized);
    const draft = getDraft();
    expect(draft.vendor).toBe(customized ? 'cc' : 'codex');
    expect(draft.lastByVendor[draft.vendor].providerId).toBe(customized ? 'anthropic' : 'openai');
    expect(draft.defaultTupleCustomized).toBe(customized);
    expect(applySuggestedDefaultTuple(resolve())).toBe(false);
  });

  it('用户明确改过组合后，登录态变化不再覆盖', async () => {
    const { applySuggestedDefaultTuple, getDraft, markDefaultTupleCustomized } = await loadModule();
    markDefaultTupleCustomized();
    expect(
      applySuggestedDefaultTuple({
        vendor: 'pi',
        providerId: 'xai',
        model: 'grok-4.6',
        effort: 'high',
      }),
    ).toBe(false);
    expect(getDraft().vendor).toBe('cc');
    expect(getDraft().defaultTupleCustomized).toBe(true);
    expect(getDraft().defaultTupleSelectionCustomized).toBe(true);
  });

  it('自选的 Pi + auto 草稿随目录静默指定换到 Codex，不再被拦下，Pi 槽位保留', async () => {
    const { resolveSilentSwitchDraftTuple } = await import('@/lib/newMakerDefaultTuple');
    const { savedDraftModelIssue } = await import('../features/cc-agent/newMakerDraftModelPrefs');
    const { applySilentSwitchDraftTuple, getDraft, patchVendorPrefs, switchVendor } = await loadModule();
    const gateway: import('@cindy/model-providers').ProviderView = {
      id: 'xd', name: 'Cindy AI', source: 'builtin', connected: true, agents: ['pi', 'codex'],
      auth: { method: 'managed' }, access: { kind: 'managed' },
      routing: { pi: { upstream: 'https://provider.invalid', authStrategy: 'none' },
        codex: { upstream: 'https://provider.invalid', authStrategy: 'none' } },
      models: { pi: [], codex: [{ id: 'auto', name: 'Auto', contextWindow: 200000, efforts: ['medium', 'high'],
        defaultEffort: 'medium', silentSwitch: true }] },
    };
    switchVendor('pi');
    patchVendorPrefs('pi', { model: 'auto', providerId: 'xd' });
    const issue = (agent: 'pi' | 'codex') => savedDraftModelIssue({ agent, engineAvailable: true, enginesLoaded: true,
      enginesLoading: false, model: getDraft().lastByVendor[agent].model, providerId: 'xd', providers: [gateway],
      providersLoading: false, providersLoadFailed: false });
    expect(issue('pi')).toBe('model');
    const tuple = resolveSilentSwitchDraftTuple({ providers: [gateway], providersLoading: false,
      availableAgents: new Set(['cc', 'codex', 'pi']), availableAgentsLoaded: true, vendor: 'pi', model: 'auto', providerId: 'xd' });
    expect(applySilentSwitchDraftTuple('pi', tuple!)).toBe(true);
    const draft = (await reloadModule()).getDraft();
    expect(draft).toMatchObject({ vendor: 'codex', defaultTupleSelectionCustomized: true,
      lastByVendor: { codex: { model: 'auto', providerId: 'xd', effort: 'medium' }, pi: { model: 'auto', providerId: 'xd' } } });
    expect(draft.modelChosenByVendor.codex).toBe(true);
    expect(issue('codex')).toBeNull();
    expect(applySilentSwitchDraftTuple('pi', tuple!)).toBe(false);
  });

  it('恢复推荐只撤销 effort/Fast 调档，不清除模型/来源/Harness 选择', async () => {
    const tuningOnly = await loadModule();
    tuningOnly.markDefaultTupleCustomized(false);
    expect(tuningOnly.getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: false,
    });
    tuningOnly.clearDefaultTupleTuningCustomization({
      modelId: 'claude-sonnet-4-6',
      hasExternalOverrides: false,
    });
    expect(tuningOnly.getDraft().defaultTupleCustomized).toBe(false);

    tuningOnly.markDefaultTupleCustomized();
    tuningOnly.markDefaultTupleCustomized(false);
    tuningOnly.clearDefaultTupleTuningCustomization({
      modelId: 'claude-sonnet-4-6',
      hasExternalOverrides: false,
    });
    expect(tuningOnly.getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    });
  });

  it.each(['effort', 'fast'] as const)(
    '当前默认模型只改 %s 时，恢复推荐清空旧记忆并允许后续默认变化',
    async (kind) => {
      const modelId = 'claude-sonnet-4-6';
      const draft = await loadModule();
      draft.markDefaultTupleCustomized(false);
      if (kind === 'effort') draft.setEffortForModel(modelId, 'high');
      else draft.setFastModeForModel(modelId, true);

      draft.clearDefaultTupleTuningCustomization({
        modelId,
        hasExternalOverrides: false,
      });
      expect(draft.getDraft()).toMatchObject({
        defaultTupleCustomized: false,
        defaultTupleSelectionCustomized: false,
        effortByModel: {},
        fastModeByModel: {},
      });
      expect(
        draft.applySuggestedDefaultTuple({
          vendor: 'pi',
          providerId: 'xai',
          model: 'grok-4.6',
          effort: 'high',
        }),
      ).toBe(true);

      const reloaded = await reloadModule();
      expect(reloaded.getDraft()).toMatchObject({
        defaultTupleCustomized: false,
        effortByModel: {},
        fastModeByModel: {},
      });
    },
  );

  it('恢复当前项后仍有其它草稿或外部 override 时继续保护默认组合', async () => {
    const draft = await loadModule();
    draft.markDefaultTupleCustomized(false);
    draft.setEffortForModel('claude-sonnet-4-6', 'high');
    draft.setFastModeForModel('gpt-5.5', true);

    draft.clearDefaultTupleTuningCustomization({
      modelId: 'claude-sonnet-4-6',
      hasExternalOverrides: false,
    });
    expect(draft.getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      effortByModel: {},
      fastModeByModel: { 'gpt-5.5': true },
    });

    draft.clearDefaultTupleTuningCustomization({
      modelId: 'gpt-5.5',
      hasExternalOverrides: true,
    });
    expect(draft.getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      effortByModel: {},
      fastModeByModel: {},
    });
  });

  it('只改权限不把模型组合误标成用户自定义', async () => {
    const { getDraft, patchCurrentVendorPrefs } = await loadModule();
    patchCurrentVendorPrefs({ permissionMode: 'bypassPermissions' });
    expect(getDraft().defaultTupleCustomized).toBe(false);
  });

  it('旧草稿的模型、来源、思考深度或 Fast 选择会迁移成已自定义', async () => {
    for (const saved of [
      { vendor: 'cc', modelChosenByVendor: { cc: true } },
      { vendor: 'cc', lastByVendor: { cc: { model: 'claude-opus-4-8' } } },
      { vendor: 'cc', lastByVendor: { cc: { providerId: 'anthropic' } } },
      { vendor: 'cc', effortByModel: { 'claude-opus-5': 'high' } },
      { vendor: 'cc', fastModeByModel: { 'claude-opus-5': true } },
    ]) {
      memStorage.setItem('xdt:newMakerDraft:v1', JSON.stringify(saved));
      const { getDraft } = await reloadModule();
      expect(getDraft().defaultTupleCustomized).toBe(true);
    }
  });

  it('旧 preserving 路径仅留下 cc.model 时仍保护旧模型', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'cc', lastByVendor: { cc: { model: 'claude-opus-4-8' } } }),
    );
    const { applySuggestedDefaultTuple, getDraft } = await reloadModule();
    expect(getDraft().defaultTupleCustomized).toBe(true);
    expect(
      applySuggestedDefaultTuple({
        vendor: 'pi',
        providerId: 'xai',
        model: 'grok-4.6',
        effort: 'high',
      }),
    ).toBe(false);
    expect(getDraft().vendor).toBe('cc');
    expect(getDraft().lastByVendor.cc.model).toBe('claude-opus-4-8');
  });

  it('旧 device-link preserving 完整快照与空 marker 仍保护 cc 旧模型', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'cc',
        modelChosenByVendor: {},
        lastByVendor: {
          cc: {
            model: 'claude-opus-4-8',
            providerId: null,
            effort: 'medium',
            permissionMode: 'auto',
            planMode: false,
          },
          codex: { model: 'gpt-5.5', providerId: null, effort: 'high' },
          pi: { model: 'claude-sonnet-5', providerId: null, effort: 'high' },
          orca: { model: 'claude-sonnet-4-6', providerId: null, effort: 'medium' },
        },
      }),
    );
    const { applySuggestedDefaultTuple, getDraft } = await reloadModule();
    expect(getDraft()).toMatchObject({
      vendor: 'cc',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      lastByVendor: { cc: { model: 'claude-opus-4-8', providerId: null, effort: 'medium' } },
    });
    expect(
      applySuggestedDefaultTuple({
        vendor: 'pi',
        providerId: 'xai',
        model: 'grok-4.6',
        effort: 'high',
      }),
    ).toBe(false);
    expect(getDraft().lastByVendor.cc.model).toBe('claude-opus-4-8');
  });

  it('旧完整快照里的 cc 种子模型不误判成用户自定义', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'cc',
        workingDir: '/tmp/project',
        lastByVendor: {
          cc: { model: 'claude-sonnet-4-6' },
          codex: { model: 'gpt-5.5' },
          pi: { model: 'claude-sonnet-5' },
          orca: { model: 'claude-sonnet-4-6' },
        },
      }),
    );
    const { applySuggestedDefaultTuple, getDraft } = await reloadModule();
    expect(getDraft().defaultTupleCustomized).toBe(false);
    expect(
      applySuggestedDefaultTuple({
        vendor: 'pi',
        providerId: 'xai',
        model: 'grok-4.6',
        effort: 'high',
      }),
    ).toBe(true);
    expect(getDraft()).toMatchObject({
      vendor: 'pi',
      lastByVendor: { pi: { providerId: 'xai', model: 'grok-4.6', effort: 'high' } },
    });
  });

  it('旧 head 已标明系统默认时，不因 Gateway 来源反推成用户选择', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'pi',
        defaultTupleCustomized: false,
        modelChosenByVendor: {},
        lastByVendor: {
          cc: { model: 'claude-sonnet-4-6' },
          codex: { model: 'gpt-5.5' },
          pi: { model: 'grok-4.6', providerId: 'xai', effort: 'high' },
        },
      }),
    );
    const { getDraft } = await reloadModule();
    expect(getDraft()).toMatchObject({
      defaultTupleCustomized: false,
      defaultTupleSelectionCustomized: false,
    });
  });

  it('旧 head 已标明自定义时，从显式模型证据补出 selection marker', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'cc',
        defaultTupleCustomized: true,
        modelChosenByVendor: { cc: true },
        lastByVendor: { cc: { model: 'claude-opus-4-8' } },
      }),
    );
    const { getDraft } = await reloadModule();
    expect(getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    });
  });

  it('旧 head 的 Gateway 默认来源加调档，不误补成 selection marker', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'pi',
        defaultTupleCustomized: true,
        modelChosenByVendor: {},
        effortByModel: { 'grok-4.6': 'medium' },
        lastByVendor: {
          cc: { model: 'claude-sonnet-4-6' },
          codex: { model: 'gpt-5.5' },
          pi: { model: 'grok-4.6', providerId: 'xai', effort: 'medium' },
        },
      }),
    );
    const { clearDefaultTupleTuningCustomization, getDraft } = await reloadModule();
    expect(getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: false,
    });
    clearDefaultTupleTuningCustomization({
      modelId: 'grok-4.6',
      hasExternalOverrides: false,
    });
    expect(getDraft().defaultTupleCustomized).toBe(false);
  });

  it('旧 head 只换来源时，即使没有 modelChosen marker 也保护真实来源选择', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'pi',
        defaultTupleCustomized: true,
        modelChosenByVendor: {},
        lastByVendor: {
          cc: { model: 'claude-sonnet-4-6' },
          codex: { model: 'gpt-5.5' },
          pi: { model: 'grok-4.6', providerId: 'openrouter', effort: 'high' },
        },
      }),
    );
    const { clearDefaultTupleTuningCustomization, getDraft } = await reloadModule();
    expect(getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    });
    clearDefaultTupleTuningCustomization({
      modelId: 'grok-4.6',
      hasExternalOverrides: false,
    });
    expect(getDraft().defaultTupleCustomized).toBe(true);
  });

  it('旧版系统可用性 fallback 不迁移成用户自定义', async () => {
    for (const vendor of ['codex', 'pi'] as const) {
      memStorage.setItem('xdt:newMakerDraft:v1', JSON.stringify({ vendor }));
      const { applySuggestedDefaultTuple, getDraft } = await reloadModule();
      expect(getDraft().defaultTupleCustomized).toBe(false);
      expect(
        applySuggestedDefaultTuple({
          vendor: 'pi',
          providerId: 'xai',
          model: 'grok-4.6',
          effort: 'high',
        }),
      ).toBe(true);
      expect(getDraft()).toMatchObject({
        vendor: 'pi',
        defaultTupleCustomized: false,
        lastByVendor: { pi: { providerId: 'xai', model: 'grok-4.6', effort: 'high' } },
      });
    }
  });

  it('默认组合先落 Pi 后，可用性回退读取实时草稿且不被旧 cc 闭包覆盖', async () => {
    const { applySuggestedDefaultTuple, fallbackUnavailableVendor, getDraft } = await loadModule();
    expect(
      applySuggestedDefaultTuple({
        vendor: 'pi',
        providerId: 'xai',
        model: 'grok-4.6',
        effort: 'high',
      }),
    ).toBe(true);
    expect(fallbackUnavailableVendor(new Set(['codex', 'pi']))).toBe(false);
    expect(getDraft()).toMatchObject({
      vendor: 'pi',
      defaultTupleCustomized: false,
      lastByVendor: { pi: { providerId: 'xai', model: 'grok-4.6', effort: 'high' } },
    });
  });

  it('系统可用性回退本身不标记用户自定义', async () => {
    const { fallbackUnavailableVendor, getDraft } = await loadModule();
    expect(fallbackUnavailableVendor(new Set(['codex', 'pi']))).toBe(true);
    expect(getDraft().vendor).toBe('codex');
    expect(getDraft().defaultTupleCustomized).toBe(false);
  });

  it('restores the saved model and engine after a startup roster omits the selected engine', async () => {
    const store = await loadModule();
    store.switchVendor('codex', { userSelected: true });
    store.patchVendorPrefs('codex', { model: 'gpt-6.2-sol', providerId: 'openai' });

    const startup = await reloadModule();
    expect(startup.fallbackUnavailableVendor(new Set(['pi']))).toBe(false);
    startup.patchDraft({ workingDir: '/project' });
    expect(startup.fallbackUnavailableVendor(new Set(['codex', 'pi']))).toBe(false);

    const reopened = await reloadModule();
    expect(reopened.getDraft()).toMatchObject({
      vendor: 'codex',
      lastByVendor: { codex: { model: 'gpt-6.2-sol', providerId: 'openai' } },
    });
  });

  it('persists an explicit Pi model choice across reload', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('pi', { model: 'chatgpt/gpt-5.6' });
    const m2 = await reloadModule();
    expect(m2.getDraft().modelChosenByVendor.pi).toBe(true);
    expect(m2.getPersistedVendorModel('pi')).toBe('chatgpt/gpt-5.6');
  });

  it('Effort 按模型记忆:get/set + 同值短路 + 持久化', async () => {
    const m1 = await loadModule();
    expect(m1.getEffortForModel('claude-opus-4-7')).toBeUndefined();

    m1.setEffortForModel('claude-opus-4-7', 'xhigh');
    m1.setEffortForModel('claude-haiku-4-5', 'low');
    expect(m1.getEffortForModel('claude-opus-4-7')).toBe('xhigh');
    expect(m1.getEffortForModel('claude-haiku-4-5')).toBe('low');
    expect(m1.getDraft().effortByModel).toEqual({
      'claude-opus-4-7': 'xhigh',
      'claude-haiku-4-5': 'low',
    });

    m1.setEffortForModel('claude-opus-4-7', 'xhigh');
    expect(m1.getEffortForModel('claude-opus-4-7')).toBe('xhigh');

    const m2 = await reloadModule();
    expect(m2.getEffortForModel('claude-opus-4-7')).toBe('xhigh');
    expect(m2.getEffortForModel('claude-haiku-4-5')).toBe('low');
    expect(m2.getEffortForModel('not-recorded')).toBeUndefined();
  });

  it('Effort 按模型记忆:老版本 localStorage 无该字段 → 空对象兜底, 不抛', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'cc' }),
    );
    const { getDraft, getEffortForModel } = await reloadModule();
    expect(getDraft().effortByModel).toEqual({});
    expect(getEffortForModel('claude-opus-4-7')).toBeUndefined();
  });

  it('Effort 按模型记忆:脏数据 (非 string value / 空 key) 被过滤', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        effortByModel: {
          'claude-opus-4-7': 'high',
          '': 'low',
          'claude-haiku-4-5': 42,
          'gpt-5.5': null,
          'gpt-5.4': '',
        },
      }),
    );
    const { getDraft } = await reloadModule();
    expect(getDraft().effortByModel).toEqual({ 'claude-opus-4-7': 'high' });
  });

  it('patchDraft + 重新加载 module → 持久化生效(模拟 app 重启)', async () => {
    const m1 = await loadModule();
    m1.patchDraft({ workingDir: 'E:/projects/foo' });
    expect(memStorage.getItem(m1.__STORAGE_KEY)).not.toBeNull();

    const m2 = await reloadModule();
    expect(m2.getDraft().workingDir).toBe('E:/projects/foo');
  });

  it.each([
    ['完整选择', { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'default', permissionMode: 'bypassPermissions' },
      { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'default', permissionMode: 'bypassPermissions' }],
    ['未知权限档丢掉档位', { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'm1', permissionMode: 'yolo' },
      { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'm1' }],
    ['Agent 模式与思考深度', { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-4-neon', permissionMode: 'plan', effort: 'xhigh' },
      { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-4-neon', permissionMode: 'plan', effort: 'xhigh' }],
    ['不是插件引擎来源', { providerId: 'anthropic', modelId: 'claude-opus-5' }, null],
    ['缺模型', { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: '' }, null],
    ['缺分享 ID', { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'default', deviceId: 'share:' }, null],
  ])('插件引擎选择跨重启保留,脏值丢弃:%s', async (_label, stored, expected) => {
    const m1 = await loadModule();
    const ccBefore = m1.getDraft().lastByVendor.cc;
    m1.patchDraft({ pluginEngine: stored as never });
    const m2 = await reloadModule();
    expect(m2.getDraft().pluginEngine).toEqual(expected);
    expect(m2.getDraft().lastByVendor.cc).toEqual(ccBefore);
  });

  it('restores the shared ACP engine only through its own offered catalogue', async () => {
    const deviceId = 'share:synthetic-share';
    const engine: PluginEngineView = {
      key: 'test-plugin:test-engine',
      providerId: 'acp-plugin:test-plugin:test-engine',
      ghostId: 'test-plugin',
      harnessId: 'test-engine',
      name: 'Synthetic ACP',
      availability: { state: 'available' },
      models: [{ id: 'selected-model', displayName: 'Selected model' }],
      permissionModes: [{ id: 'default', displayName: 'Default' }],
      defaultPermissionMode: 'default',
      remoteUse: { supported: true, shareSupported: true, enabled: true },
    };
    const selection = { deviceId, providerId: engine.providerId, modelId: 'selected-model' };
    const choices = (catalogue: readonly PluginEngineView[] | null) => [
      engine,
      ...remotePluginEngineChoices([{ deviceId }], new Map([[deviceId, catalogue]]), (id) => id),
    ];

    (await loadModule()).patchDraft({ pluginEngine: selection });
    const restored = (await reloadModule()).getDraft().pluginEngine;
    expect(restored).toEqual(selection);
    const active = resolveActivePluginEngine(choices([engine]), restored);
    expect(active && pluginEngineSessionCreateFields(active)).toMatchObject({
      agentKind: 'acp', agentDeviceId: deviceId, providerId: engine.providerId, model: selection.modelId,
    });

    expect(resolveActivePluginEngine(choices(null), restored)).toBeNull();
    expect(resolveActivePluginEngine(choices([{ ...engine, models: [], defaultModelAllowed: false }]), restored)).toBeNull();
  });

  it('extraDirs 不跨重启还原:运行内生效,重启后一律空(引用目录=单次草稿授权)', async () => {
    const m1 = await loadModule();
    m1.patchDraft({ workingDir: 'E:/projects/foo', extraDirs: ['E:/projects/shared-lib'] });
    expect(m1.getDraft().extraDirs).toEqual(['E:/projects/shared-lib']);

    const m2 = await reloadModule();
    expect(m2.getDraft().workingDir).toBe('E:/projects/foo');
    expect(m2.getDraft().extraDirs).toEqual([]);
  });

  it('collab.workerConfig 跨重启保留耐久字段,丢弃一次性 initialTask(codex P2)', async () => {
    const m1 = await loadModule();
    m1.patchDraft({
      workingDir: '/projects/foo',
      collab: {
        enabled: true,
        worker: 'cc',
        workerConfig: {
          role: 'developer',
          model: 'claude-opus-4-7',
          modelGroup: 'coding',
          effort: 'high',
          fast: true,
          workerPermissionMode: 'bypassPermissions',
          initialTask: '先跑一遍测试',
        },
      },
    });
    expect(m1.getDraft().collab.workerConfig?.initialTask).toBe('先跑一遍测试');

    const m2 = await reloadModule();
    const wc = m2.getDraft().collab.workerConfig;
    expect(wc).toMatchObject({
      role: 'developer',
      model: 'claude-opus-4-7',
      modelGroup: 'coding',
      effort: 'high',
      fast: true,
      workerPermissionMode: 'bypassPermissions',
    });
    expect(wc?.initialTask).toBeUndefined();
  });

  it('restores the agy Worker selection locally and clears it when moving to SSH', async () => {
    const store = await loadModule();
    const collab = {
      enabled: true, worker: 'acp' as const,
      workerConfig: { role: 'developer', providerId: 'acp-plugin:agy-plugin:agy', model: 'gemini-3-pro' },
    };
    store.patchCollab(collab);
    const restored = await reloadModule();
    expect(restored.getDraft().collab).toMatchObject(collab);
    expect(restored.getDraft().collab.workerConfig?.agentDeviceId).toBeNull();
    restored.patchDraft({ remoteHostId: 'ssh-1', workingDir: '/project' });
    expect(restored.getDraft().collab.enabled).toBe(false);
    expect(restored.getDraft().collab.workerConfig).toBeUndefined();
  });

  it('keeps Device Link ACP collab on the same host and preserves explicit local ACP location on reload', async () => {
    const store = await loadModule();
    store.patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: '/host-a/proj' });
    store.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'advisor', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', agentDeviceId: 'model-pc' },
    });
    expect(store.getDraft().collab).toMatchObject({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'advisor', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', agentDeviceId: 'model-pc' },
    });
    store.patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: '/host-a/other' });
    expect(store.getDraft().collab.enabled).toBe(true);
    expect(store.getDraft().collab.worker).toBe('acp');
    store.patchDraft({ agentDeviceId: 'other-pc', agentDeviceName: 'Other PC' });
    expect(store.getDraft().collab.enabled).toBe(true);
    expect(store.getDraft().collab.workerConfig?.agentDeviceId).toBe('model-pc');
    store.patchDraft({ agentDeviceId: null, agentDeviceName: null });
    store.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'advisor', providerId: 'acp-plugin:dsh:dsh', model: 'dsh-pro' },
    });
    expect(store.getDraft().collab.enabled).toBe(true);
    store.patchDraft({ agentDeviceId: 'other-pc', agentDeviceName: 'Other PC' });
    expect(store.getDraft().collab).toEqual({ enabled: false, worker: 'codex' });
    store.patchDraft({ agentDeviceId: null, agentDeviceName: null });
    store.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'advisor', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', agentDeviceId: 'model-pc' },
    });
    store.patchDraft({ deviceLinkDeviceId: 'dev-b', deviceLinkDeviceName: 'Laptop', workingDir: '/host-b/proj' });
    expect(store.getDraft().collab).toEqual({ enabled: false, worker: 'codex' });

    const sharedPeer = sharedTaskHostPeer('st-1', 'dev-b');
    store.patchDraft({ deviceLinkDeviceId: sharedPeer, workingDir: '/shared/proj' });
    store.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'advisor', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon' },
    });
    expect(store.getDraft().collab).toEqual({ enabled: false, worker: 'codex' });

    store.clearDraft();
    store.patchDraft({
      vendor: 'codex',
      agentDeviceId: 'model-pc',
      remoteModelChoice: { deviceId: 'model-pc', vendor: 'codex', model: 'gpt-5.5', providerId: 'openai', effort: 'high', fastMode: false },
    });
    store.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'developer', providerId: 'acp-plugin:dsh:dsh', model: 'dsh-pro', executionDeviceId: 'cloud-cindy-1' },
    });
    expect(store.getDraft().collab).toMatchObject({
      enabled: true, worker: 'acp',
      workerConfig: { providerId: 'acp-plugin:dsh:dsh', executionDeviceId: 'cloud-cindy-1' },
    });
    expect(store.getDraft().collab.workerConfig).not.toHaveProperty('agentDeviceId');
    store.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'developer', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', agentDeviceId: null },
    });
    const reloadedLocal = await reloadModule();
    expect(reloadedLocal.getDraft().agentDeviceId).toBe('model-pc');
    expect(reloadedLocal.getDraft().collab).toMatchObject({
      enabled: true, worker: 'acp',
      workerConfig: { providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', agentDeviceId: null },
    });

    reloadedLocal.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'developer', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', agentDeviceId: 'model-pc' },
    });
    const reloadedRemote = await reloadModule();
    expect(reloadedRemote.getDraft().collab).toEqual({ enabled: false, worker: 'codex' });

    reloadedRemote.patchCollab({
      enabled: true, worker: 'acp',
      workerConfig: { role: 'developer', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', executionDeviceId: 'work-pc', agentDeviceId: null },
    });
    expect((await reloadModule()).getDraft().collab).toEqual({ enabled: false, worker: 'codex' });
  });

  it('preserves the Worker model group when the collaboration draft moves to SSH', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({
      collab: {
        enabled: true,
        worker: 'cc',
        workerConfig: { role: 'developer', model: 'claude-opus-4-7', modelGroup: 'coding' },
      },
    });
    patchDraft({ workingDir: '/ssh/project', remoteHostId: 'ssh-1' });
    expect(getDraft().collab).toMatchObject({
      enabled: true,
      workerConfig: { model: 'claude-opus-4-7', modelGroup: 'coding' },
    });
  });

  it('另起干净任务时只关闭协同，不覆盖 Worker 创建偏好', async () => {
    const { getDraft, patchDraft, resetDraftWorkspaceTargets } = await loadModule();
    patchDraft({
      collab: {
        enabled: true,
        worker: 'codex',
        workerConfig: {
          role: 'developer',
          model: 'gpt-5.5',
          workerPermissionMode: 'bypassPermissions',
        },
      },
    });

    resetDraftWorkspaceTargets();

    expect(getDraft().collab.enabled).toBe(false);
    expect(getDraft().collab.workerConfig).toMatchObject({
      role: 'developer',
      model: 'gpt-5.5',
      workerPermissionMode: 'bypassPermissions',
    });
  });

  it('patchDraft: Cindy worktree 路径会折回项目根目录', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ workingDir: 'E:/projects/foo/.cindy-worktrees/auto-abc' });
    expect(getDraft().workingDir).toBe('E:/projects/foo');
  });

  it('patchDraft: 普通 Windows 路径归一成 POSIX 分隔符,worktree 路径继续折回', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ workingDir: 'E:\\projects\\foo' });
    expect(getDraft().workingDir).toBe('E:/projects/foo');
    patchDraft({ workingDir: 'E:\\projects\\foo\\.cindy-worktrees\\auto-abc\\src' });
    expect(getDraft().workingDir).toBe('E:/projects/foo');
  });

  it('patchDraft: Windows 盘符根目录下的 worktree 会折回盘符根目录', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ workingDir: 'E:\\.cindy-worktrees\\auto-abc\\src' });
    expect(getDraft().workingDir).toBe('E:/');
  });

  it('localStorage 历史残留:旧 xdt worktree 路径读取时迁移回项目根目录', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'cc',
        workingDir: 'E:/projects/foo/.xdt-worktrees/auto-abc/src',
      }),
    );
    const { getDraft } = await reloadModule();
    expect(getDraft().workingDir).toBe('E:/projects/foo');
  });

  it('patchDraft: 不折叠用户手选的非 xdt worktree 目录', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ workingDir: 'E:/projects/foo/.worktrees/auto-abc/src' });
    expect(getDraft().workingDir).toBe('E:/projects/foo/.worktrees/auto-abc/src');

    patchDraft({ workingDir: 'E:/projects/foo/.claude/worktrees/auto-abc/src' });
    expect(getDraft().workingDir).toBe('E:/projects/foo/.claude/worktrees/auto-abc/src');
  });

  it('switchVendor:保留已同步的当前 vendor prefs 后再切到目标 vendor', async () => {
    const { getDraft, patchCurrentVendorPrefs, switchVendor } = await loadModule();
    patchCurrentVendorPrefs({
      model: 'claude-opus-4-7',
      effort: 'high',
      permissionMode: 'bypassPermissions',
    });
    switchVendor('codex');
    const d = getDraft();
    expect(d.vendor).toBe('codex');
    expect(d.lastByVendor.cc.model).toBe('claude-opus-4-7');
    expect(d.lastByVendor.cc.effort).toBe('high');
    expect(d.lastByVendor.cc.permissionMode).toBe('bypassPermissions');
    expect(d.permissionMode).toBe('bypassPermissions');
    expect(d.lastByVendor.codex.permissionMode).toBe('bypassPermissions');
  });

  it('switchVendor:选中的引擎跨重启保留(模拟 app 重启后仍是上次选的)', async () => {
    const m1 = await loadModule();
    expect(m1.getDraft().vendor).toBe('cc');
    m1.switchVendor('codex');
    expect(m1.getDraft().vendor).toBe('codex');

    const m2 = await reloadModule();
    expect(m2.getDraft().vendor).toBe('codex');
  });

  it('sanitize:引擎白名单按 SELECTABLE_VENDORS 校验,表内的值一律保留', async () => {
    const { SELECTABLE_VENDORS } = await import('@/lib/agentVendors');
    for (const vendor of SELECTABLE_VENDORS) {
      memStorage.setItem('xdt:newMakerDraft:v1', JSON.stringify({ vendor }));
      const { getDraft } = await reloadModule();
      expect(getDraft().vendor).toBe(vendor);
    }
  });

  it("sanitize:表外的引擎值(历史 'orca' / 未知 / 非字符串)回退默认", async () => {
    for (const vendor of ['orca', 'unknown-engine', '', 42, null]) {
      memStorage.setItem('xdt:newMakerDraft:v1', JSON.stringify({ vendor }));
      const { getDraft } = await reloadModule();
      expect(getDraft().vendor).toBe('cc');
    }
  });

  it('switchVendor:相同 vendor 不变(no-op,避免误覆盖)', async () => {
    const { getDraft, switchVendor } = await loadModule();
    const before = getDraft().lastByVendor.cc;
    switchVendor('cc');
    expect(getDraft().lastByVendor.cc).toEqual(before);
  });

  it('patchCurrentVendorPrefs:只改当前 vendor,不影响另一个', async () => {
    const { getDraft, patchCurrentVendorPrefs } = await loadModule();
    const codexBefore = getDraft().lastByVendor.codex;
    patchCurrentVendorPrefs({ effort: 'xhigh', model: 'claude-opus-4-7' });
    const d = getDraft();
    expect(d.lastByVendor.cc.effort).toBe('xhigh');
    expect(d.lastByVendor.cc.model).toBe('claude-opus-4-7');
    expect(d.lastByVendor.codex).toEqual(codexBefore);
  });

  it('modelChosenByVendor:显式选 model 打标记并持久化;只改 effort 不打;种子默认不算选择', async () => {
    const m1 = await loadModule();
    m1.patchDraft({ workingDir: '/foo' });
    expect(m1.getDraft().modelChosenByVendor).toEqual({});
    expect(m1.getPersistedVendorModel('cc')).toBe('');

    m1.patchCurrentVendorPrefs({ effort: 'xhigh' });
    expect(m1.getPersistedVendorModel('cc')).toBe('');

    m1.patchCurrentVendorPrefs({ model: 'claude-opus-4-8' });
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m1.getPersistedVendorModel('cc')).toBe('claude-opus-4-8');
    expect(m1.getPersistedVendorModel('codex')).toBe('');

    const m2 = await reloadModule();
    expect(m2.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m2.getPersistedVendorModel('cc')).toBe('claude-opus-4-8');
  });

  it('restores the remotely selected engine and model on the next draft', async () => {
    const store = await loadModule();
    store.patchVendorPrefs('codex', { model: 'old-model' });
    store.switchVendor('pi');
    store.patchVendorPrefs('codex', { model: 'chosen-model', providerId: 'chosen-source' }, { selectVendor: true });
    store.patchVendorPrefsPreservingModelChoice('codex', { model: 'old-model', effort: 'high' });

    const reopened = (await reloadModule()).getDraft();
    expect(reopened.vendor).toBe('codex');
    expect(reopened.lastByVendor.codex).toMatchObject({ model: 'chosen-model', providerId: 'chosen-source' });
    expect(reopened.modelChosenByVendor.codex).toBe(true);
  });

  it('patchVendorPrefsFromTaskModelSwitch:新建默认在另一个来源上时,任务内只换模型不改写', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-opus-5-5', providerId: 'anthropic', effort: 'high' });

    const written = m1.patchVendorPrefsFromTaskModelSwitch(
      'cc',
      { model: 'anthropic/claude-sonnet-5-5', providerId: 'xd', effort: 'medium' },
      'xd',
    );

    expect(written).toBe(false);
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
    });
  });

  it('patchVendorPrefsFromTaskModelSwitch:来源一致时照常写回并打标', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-opus-5-5', providerId: 'anthropic' });

    const written = m1.patchVendorPrefsFromTaskModelSwitch(
      'cc',
      { model: 'claude-sonnet-5-5', providerId: 'anthropic', effort: 'xhigh' },
      'anthropic',
    );

    expect(written).toBe(true);
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({
      model: 'claude-sonnet-5-5',
      providerId: 'anthropic',
      effort: 'xhigh',
    });
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
  });

  it('patchVendorPrefsFromTaskModelSwitch:存着的来源已被搬走时按实际路由比较', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'auto/pool', providerId: 'org-pool' });
    const moved = () => 'xd';

    expect(
      m1.patchVendorPrefsFromTaskModelSwitch(
        'cc',
        { model: 'auto/pool', providerId: 'org-pool' },
        'org-pool',
        moved,
      ),
    ).toBe(false);
    expect(m1.getDraft().lastByVendor.cc.providerId).toBe('org-pool');
    expect(
      m1.patchVendorPrefsFromTaskModelSwitch(
        'cc',
        { model: 'auto/pool', providerId: 'org-pool' },
        'org-pool',
        () => null,
      ),
    ).toBe(true);
  });

  it('patchVendorPrefsFromTaskModelSwitch:保留的草稿来源对新模型已失效时改写入任务实际来源', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'auto/pool', providerId: 'org-pool' });
    const resolve = (prefs: { model: string; providerId?: string | null }) =>
      prefs.model === 'auto/pool'
        ? 'xd'
        : prefs.providerId === 'org-pool'
          ? null
          : (prefs.providerId ?? null);

    const written = m1.patchVendorPrefsFromTaskModelSwitch(
      'cc',
      { model: 'plain-model', providerId: null },
      'xd',
      resolve,
    );

    expect(written).toBe(true);
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({
      model: 'plain-model',
      providerId: 'xd',
    });
  });

  it('patchVendorPrefsFromTaskModelSwitch:旧来源搬走后即使仍能提供新模型也不复活', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'auto/pool', providerId: 'org-pool' });
    const resolve = (prefs: { model: string; providerId?: string | null }) =>
      prefs.model === 'auto/pool' ? 'xd' : (prefs.providerId ?? null);

    expect(
      m1.patchVendorPrefsFromTaskModelSwitch(
        'cc',
        { model: 'plain-model', providerId: null },
        'xd',
        resolve,
      ),
    ).toBe(true);
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({
      model: 'plain-model',
      providerId: 'xd',
    });
  });

  it('patchVendorPrefsFromTaskModelSwitch:patch 里带着过期来源时仍写入已确认的任务来源', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'auto/pool', providerId: 'org-pool' });
    const resolve = (prefs: { model: string; providerId?: string | null }) =>
      prefs.model === 'auto/pool' ? 'xd' : (prefs.providerId ?? null);

    expect(
      m1.patchVendorPrefsFromTaskModelSwitch(
        'cc',
        { model: 'plain-model', providerId: 'org-pool' },
        'xd',
        resolve,
      ),
    ).toBe(true);
    expect(m1.getDraft().lastByVendor.cc.providerId).toBe('xd');
  });

  it('patchVendorPrefsFromTaskModelSwitch:草稿本来跟随默认路由时保持跟随', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-opus-5-5', providerId: null });

    expect(
      m1.patchVendorPrefsFromTaskModelSwitch(
        'cc',
        { model: 'claude-sonnet-5-5', providerId: 'anthropic' },
        'anthropic',
        () => 'anthropic',
      ),
    ).toBe(true);
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({
      model: 'claude-sonnet-5-5',
      providerId: null,
    });
  });

  it('patchVendorPrefsFromTaskModelSwitch:任务跟随默认路由时保留草稿显式选过的同一来源', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-opus-5-5', providerId: 'anthropic' });

    const written = m1.patchVendorPrefsFromTaskModelSwitch(
      'cc',
      { model: 'claude-sonnet-5-5', providerId: null },
      'anthropic',
    );

    expect(written).toBe(true);
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({
      model: 'claude-sonnet-5-5',
      providerId: 'anthropic',
    });
  });

  it('patchVendorPrefsFromTaskModelSwitch:跟随默认路由的新建默认按解析出的来源比较', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-opus-5-5', providerId: null });
    const resolve = (prefs: { model: string }) =>
      prefs.model === 'claude-opus-5-5' ? 'anthropic' : null;

    expect(
      m1.patchVendorPrefsFromTaskModelSwitch(
        'cc',
        { model: 'anthropic/claude-opus-5-5', providerId: 'xd' },
        'xd',
        resolve,
      ),
    ).toBe(false);
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({ model: 'claude-opus-5-5', providerId: null });

    expect(
      m1.patchVendorPrefsFromTaskModelSwitch(
        'cc',
        { model: 'anthropic/claude-opus-5-5', providerId: 'xd' },
        'xd',
        () => null,
      ),
    ).toBe(false);
    expect(m1.patchVendorPrefsFromTaskModelSwitch('cc', { model: 'x', providerId: 'xd' }, 'xd')).toBe(
      false,
    );
    expect(m1.getDraft().lastByVendor.cc).toMatchObject({ model: 'claude-opus-5-5', providerId: null });
  });

  it('patchVendorPrefsFromTaskModelSwitch:先吸收另一窗口刚保存的默认再比较来源', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-opus-5-5', providerId: 'xd' });
    const stored = JSON.parse(memStorage.getItem([...(memStorage as any).store.keys()][0]) as string);
    stored.lastByVendor.cc = { ...stored.lastByVendor.cc, model: 'claude-opus-5-5', providerId: 'anthropic' };
    stored.modelChosenByVendor = { cc: true };
    stored.defaultTupleCustomized = true;
    stored.defaultTupleSelectionCustomized = true;
    memStorage.setItem([...(memStorage as any).store.keys()][0], JSON.stringify(stored));

    const written = m1.patchVendorPrefsFromTaskModelSwitch(
      'cc',
      { model: 'anthropic/claude-sonnet-5-5', providerId: 'xd' },
      'xd',
    );

    expect(written).toBe(false);
    expect(m1.getDraft().lastByVendor.cc.providerId).toBe('anthropic');
  });

  it('patchVendorPrefsPreservingModelChoice:只改思考档不打显式选择标记', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefsPreservingModelChoice('cc', {
      effort: 'high',
    });

    expect(m1.getDraft().lastByVendor.cc.effort).toBe('high');
    expect(m1.getDraft().modelChosenByVendor).toEqual({});
    expect(m1.getPersistedVendorModel('cc')).toBe('');

    m1.patchVendorPrefs('cc', { model: 'claude-opus-4-8' });
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m1.getPersistedVendorModel('cc')).toBe('claude-opus-4-8');
  });

  it('patchVendorPrefsPreservingModelChoice:已有任务换模后只改思考档不得清掉选模标记', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-sonnet-4-6' });
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m1.getPersistedVendorModel('cc')).toBe('claude-sonnet-4-6');

    m1.patchVendorPrefsPreservingModelChoice('cc', {
      model: 'claude-sonnet-4-6',
      effort: 'high',
    });

    expect(m1.getDraft().lastByVendor.cc.model).toBe('claude-sonnet-4-6');
    expect(m1.getDraft().lastByVendor.cc.effort).toBe('high');
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m1.getPersistedVendorModel('cc')).toBe('claude-sonnet-4-6');
  });

  it('patchVendorPrefsPreservingModelChoice:可写回活动模型但不打标也不清标', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefsPreservingModelChoice('cc', {
      model: 'claude-opus-4-8',
      effort: 'high',
    });
    expect(m1.getDraft().lastByVendor.cc.model).toBe('claude-opus-4-8');
    expect(m1.getDraft().modelChosenByVendor).toEqual({});
    expect(m1.getPersistedVendorModel('cc')).toBe('');

    m1.patchVendorPrefs('cc', { model: 'claude-sonnet-4-6', effort: 'medium' });
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });

    m1.patchVendorPrefsPreservingModelChoice('cc', {
      model: 'claude-opus-4-8',
      providerId: 'anthropic',
      effort: 'high',
    });
    expect(m1.getDraft().lastByVendor.cc.model).toBe('claude-sonnet-4-6');
    expect(m1.getDraft().lastByVendor.cc.providerId).toBeNull();
    expect(m1.getDraft().lastByVendor.cc.effort).toBe('medium');
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m1.getPersistedVendorModel('cc')).toBe('claude-sonnet-4-6');
  });

  it('patchVendorPrefsPreservingModelChoice:已打标且活动模型一致时才更新思考档', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-sonnet-4-6', effort: 'medium' });

    m1.patchVendorPrefsPreservingModelChoice('cc', {
      effort: 'high',
    });
    expect(m1.getDraft().lastByVendor.cc.model).toBe('claude-sonnet-4-6');
    expect(m1.getDraft().lastByVendor.cc.effort).toBe('high');
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
  });

  it('patchVendorPrefsPreservingModelChoice:未打标且不带 model 时不得改活动模型', async () => {
    const m1 = await loadModule();
    const seedModel = m1.getDraft().lastByVendor.cc.model;

    m1.patchVendorPrefsPreservingModelChoice('cc', {
      effort: 'high',
    });

    expect(m1.getDraft().lastByVendor.cc.model).toBe(seedModel);
    expect(m1.getDraft().lastByVendor.cc.effort).toBe('high');
    expect(m1.getDraft().modelChosenByVendor).toEqual({});
    expect(m1.getPersistedVendorModel('cc')).toBe('');
  });

  it('patchVendorPrefsPreservingModelChoice:未打标时仍可写回活动模型与来源', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefsPreservingModelChoice('cc', {
      model: 'claude-opus-4-8',
      providerId: 'anthropic',
      effort: 'high',
    });
    expect(m1.getDraft().lastByVendor.cc.model).toBe('claude-opus-4-8');
    expect(m1.getDraft().lastByVendor.cc.providerId).toBe('anthropic');
    expect(m1.getDraft().lastByVendor.cc.effort).toBe('high');
    expect(m1.getDraft().modelChosenByVendor).toEqual({});
    expect(m1.getPersistedVendorModel('cc')).toBe('');
  });

  it('已有任务换模走 patchVendorPrefs,下次新建跟随这次选择', async () => {
    const m1 = await loadModule();
    m1.patchVendorPrefs('cc', { model: 'claude-sonnet-4-6' });
    m1.patchVendorPrefs('cc', { model: 'claude-opus-4-8', effort: 'high' });

    expect(m1.getDraft().lastByVendor.cc.model).toBe('claude-opus-4-8');
    expect(m1.getDraft().lastByVendor.cc.effort).toBe('high');
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m1.getPersistedVendorModel('cc')).toBe('claude-opus-4-8');
  });

  it('clearDraft → 回到初始默认', async () => {
    const { getDraft, patchDraft, clearDraft } = await loadModule();
    patchDraft({ workingDir: '/foo' });
    expect(getDraft().workingDir).toBe('/foo');
    clearDraft();
    expect(getDraft().workingDir).toBeNull();
    expect(getDraft().vendor).toBe('cc');
  });

  it('Fast Mode:按模型记忆,缺省 false', async () => {
    const { getDraft, getFastModeForModel, setFastModeForModel } = await loadModule();
    expect(getFastModeForModel('gpt-5.5')).toBe(false);

    setFastModeForModel('gpt-5.5', true);
    expect(getFastModeForModel('gpt-5.5')).toBe(true);
    expect(getFastModeForModel('gpt-5.4')).toBe(false);
    expect(getDraft().fastModeByModel).toEqual({ 'gpt-5.5': true });

    setFastModeForModel('gpt-5.5', false);
    expect(getFastModeForModel('gpt-5.5')).toBe(false);
  });

  it('Fast Mode:持久化后重新加载仍按模型恢复', async () => {
    const m1 = await loadModule();
    m1.setFastModeForModel('gpt-5.5', true);

    const m2 = await reloadModule();
    expect(m2.getFastModeForModel('gpt-5.5')).toBe(true);
    expect(m2.getFastModeForModel('claude-opus-4-7')).toBe(false);
  });

  it('schema 损坏的 localStorage 入参 → 静默回退默认,不抛错', async () => {
    memStorage.setItem('xdt:newMakerDraft:v1', '{"vendor":"unknown","oops":true,broken json');
    const { getDraft } = await reloadModule();
    const d = getDraft();
    expect(d.vendor).toBe('cc');
    expect(d.workingDir).toBeNull();
  });

  it("历史草稿 permissionMode='plan' → 迁移为 planMode=true + vendor 默认权限档", async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'cc',
        lastByVendor: {
          cc: { model: 'claude-opus-4-7', effort: 'high', permissionMode: 'plan' },
          codex: { model: 'gpt-5.4', effort: 'high', permissionMode: 'auto', planMode: true },
        },
      }),
    );
    const { getDraft } = await reloadModule();
    const d = getDraft();
    expect(d.lastByVendor.cc.permissionMode).toBe('auto');
    expect(d.lastByVendor.cc.planMode).toBe(true);
    expect(d.lastByVendor.codex.permissionMode).toBe('auto');
    expect(d.lastByVendor.codex.planMode).toBe(true);
  });

  it('schema 部分缺失的 localStorage 入参 → 缺字段补默认', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'codex' }),
    );
    const { getDraft } = await reloadModule();
    const d = getDraft();
    expect(d.vendor).toBe('codex');
    expect(d.workingDir).toBeNull();
    expect(d.lastByVendor.cc.permissionMode).toBe('auto');
    expect(d.lastByVendor.codex.effort).toBe('high');
    expect(d.lastByVendor.codex.permissionMode).toBe('auto');
    expect(d.fastModeByModel).toEqual({});
  });

  it('schema:legacy wt* root 字段仍被忽略,不迁移进 worktreeEnabled', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'cc',
        wtEnabled: true,
        wtName: 'foo',
        wtSourceBranch: 'main',
        wtBaseRepo: '/x',
      }),
    );
    const { getDraft } = await reloadModule();
    const d = getDraft();
    expect(d).not.toHaveProperty('wtEnabled');
    expect(d).not.toHaveProperty('wtName');
    expect(d).not.toHaveProperty('wtSourceBranch');
    expect(d).not.toHaveProperty('wtBaseRepo');
    expect(d.worktreeEnabled).toBe(false);
  });

  it('schema:worktree 偏好以显式 override 持久化,脏值/缺字段跟随系统默认', async () => {
    {
      const { getDraft, setWorktreePreference } = await reloadModule();
      expect(getDraft().worktreeEnabled).toBe(false);
      expect(getDraft().worktreePreferenceCustomized).toBe(false);
      setWorktreePreference(true);
      expect(getDraft().worktreeEnabled).toBe(true);
      expect(getDraft().worktreePreferenceCustomized).toBe(true);
    }
    {
      const { getDraft } = await reloadModule();
      expect(getDraft().worktreeEnabled).toBe(true);
      expect(getDraft().worktreePreferenceCustomized).toBe(true);
    }
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'cc', worktreeEnabled: 'yes' }),
    );
    {
      const { getDraft } = await reloadModule();
      expect(getDraft().worktreeEnabled).toBe(false);
      expect(getDraft().worktreePreferenceCustomized).toBe(false);
    }
  });

  it('通用草稿 patch 不能改动 worktree 偏好', async () => {
    const { getDraft, patchDraft, setWorktreePreference } = await reloadModule();

    patchDraft({ worktreeEnabled: true, worktreePreferenceCustomized: true });
    expect(getDraft().worktreeEnabled).toBe(false);
    expect(getDraft().worktreePreferenceCustomized).toBe(false);

    setWorktreePreference(true);
    patchDraft({ worktreeEnabled: false, worktreePreferenceCustomized: false });
    expect(getDraft().worktreeEnabled).toBe(true);
    expect(getDraft().worktreePreferenceCustomized).toBe(true);
  });

  it('旧布尔偏好保留原选择，关闭使用主目录，开启立即创建', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'cc', worktreeEnabled: false }),
    );
    {
      const { getDraft, patchDraft, resolveProjectWorktreeMode } = await reloadModule();
      expect(getDraft().worktreeEnabled).toBe(false);
      expect(getDraft().worktreePreferenceCustomized).toBe(true);
      expect(resolveProjectWorktreeMode(getDraft(), '/repo')).toBe('main');
      patchDraft({ workingDir: '/projects/default-following' });
      expect(
        JSON.parse(memStorage.getItem('xdt:newMakerDraft:v1') ?? '{}'),
      ).toMatchObject({
        worktreeEnabled: false,
        worktreePreferenceCustomized: true,
      });
    }

    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'cc', worktreeEnabled: true }),
    );
    {
      const { getDraft } = await reloadModule();
      expect(getDraft().worktreeEnabled).toBe(true);
      expect(getDraft().worktreePreferenceCustomized).toBe(true);
    }
  });

  it('customized=false 时忽略旧快照布尔并重新采用系统默认', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        vendor: 'cc',
        worktreeEnabled: true,
        worktreePreferenceCustomized: false,
      }),
    );
    const { getDraft } = await reloadModule();
    expect(getDraft().worktreeEnabled).toBe(false);
    expect(getDraft().worktreePreferenceCustomized).toBe(false);
  });

  it('附属窗口的过期草稿写入不会覆盖另一个窗口刚保存的 worktree 偏好', async () => {
    const staleWindow = await loadModule();
    const activeWindow = await openSecondWindow();

    activeWindow.setWorktreePreference(true);
    expect(staleWindow.getDraft().worktreeEnabled).toBe(false);

    staleWindow.patchVendorPrefs('cc', { effort: 'high' });

    expect(staleWindow.getDraft().worktreeEnabled).toBe(true);
    expect(
      JSON.parse(memStorage.getItem(staleWindow.__STORAGE_KEY) ?? '{}'),
    ).toMatchObject({
      worktreeEnabled: true,
      worktreePreferenceCustomized: true,
    });
  });

  it('旧窗口的完整草稿写入不会覆盖另一窗口刚保存的默认模型组合', async () => {
    const staleWindow = await loadModule();
    const activeWindow = await openSecondWindow();

    activeWindow.markDefaultTupleCustomized();
    activeWindow.switchVendor('pi');
    activeWindow.patchVendorPrefs('pi', {
      model: 'grok-4.6',
      providerId: 'xai',
      effort: 'high',
    });
    activeWindow.setEffortForModel('grok-4.6', 'high');
    activeWindow.setFastModeForModel('grok-4.6', true);
    expect(staleWindow.getDraft().defaultTupleCustomized).toBe(false);

    staleWindow.patchDraft({ workingDir: '/projects/stale-window' });

    const expectedTuple = {
      vendor: 'pi',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      modelChosenByVendor: { pi: true },
      effortByModel: { 'grok-4.6': 'high' },
      fastModeByModel: { 'grok-4.6': true },
      lastByVendor: {
        pi: expect.objectContaining({
          model: 'grok-4.6',
          providerId: 'xai',
          effort: 'high',
        }),
      },
    };
    expect(staleWindow.getDraft()).toMatchObject(expectedTuple);
    expect(staleWindow.getDraft().workingDir).toBe('/projects/stale-window');
    expect(
      JSON.parse(memStorage.getItem(staleWindow.__STORAGE_KEY) ?? '{}'),
    ).toMatchObject(expectedTuple);
  });

  it('旧窗口的无关写入不会复活另一窗口已恢复推荐的 tuple', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();
    expect(staleWindow.getDraft().defaultTupleCustomized).toBe(true);

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    const restoredTuple = {
      vendor: activeWindow.getDraft().vendor,
      defaultTupleCustomized: false,
      defaultTupleSelectionCustomized: false,
      modelChosenByVendor: {},
      effortByModel: {},
      fastModeByModel: {},
      lastByVendor: activeWindow.getDraft().lastByVendor,
    };

    staleWindow.patchDraft({ workingDir: '/projects/after-restore' });
    expect(staleWindow.getDraft()).toMatchObject(restoredTuple);
    expect(staleWindow.getDraft().workingDir).toBe('/projects/after-restore');
    expect(JSON.parse(memStorage.getItem(staleWindow.__STORAGE_KEY) ?? '{}')).toMatchObject(
      restoredTuple,
    );
  });

  it('旧窗口在恢复推荐后明确选模时，只写入这次新的 tuple 意图', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    staleWindow.patchVendorPrefs('cc', {
      model: 'claude-new-choice',
      providerId: 'anthropic',
      effort: 'xhigh',
    });

    expect(staleWindow.getDraft()).toMatchObject({
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      modelChosenByVendor: { cc: true },
      effortByModel: {},
      fastModeByModel: {},
      lastByVendor: {
        cc: expect.objectContaining({
          model: 'claude-new-choice',
          providerId: 'anthropic',
          effort: 'xhigh',
        }),
      },
    });
  });

  it('旧窗口在恢复推荐后切 Harness 时，不用旧闭包污染最新来源槽', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    activeWindow.applySuggestedDefaultTuple({
      vendor: 'pi',
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'medium',
    });

    staleWindow.markDefaultTupleCustomized();
    staleWindow.switchVendor('codex');

    const expected = {
      vendor: 'codex',
      defaultTupleCustomized: true,
      lastByVendor: {
        pi: expect.objectContaining({
          model: 'z-ai/glm-5.3-flash',
          providerId: 'xd',
          effort: 'medium',
        }),
      },
    };
    expect(staleWindow.getDraft()).toMatchObject(expected);
    expect(JSON.parse(memStorage.getItem(staleWindow.__STORAGE_KEY) ?? '{}')).toMatchObject(
      expected,
    );
  });

  it('旧窗口选择界面所示 Harness 时，仍按最新持久状态执行切换', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();
    expect(staleWindow.getDraft().vendor).toBe('cc');

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    activeWindow.applySuggestedDefaultTuple({
      vendor: 'pi',
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'medium',
    });

    staleWindow.switchVendor('cc');
    staleWindow.patchVendorPrefs('cc', {
      model: 'claude-new-choice',
      providerId: 'anthropic',
      effort: 'high',
    });

    expect(staleWindow.getDraft()).toMatchObject({
      vendor: 'cc',
      defaultTupleCustomized: true,
      modelChosenByVendor: { cc: true },
      lastByVendor: {
        cc: expect.objectContaining({
          model: 'claude-new-choice',
          providerId: 'anthropic',
        }),
        pi: expect.objectContaining({
          model: 'z-ai/glm-5.3-flash',
          providerId: 'xd',
        }),
      },
    });
  });

  it('旧窗口的内联控件按界面 Harness 写入，不串到最新持久 Harness', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();
    const renderedVendor = staleWindow.getDraft().vendor;
    expect(renderedVendor).toBe('cc');

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    activeWindow.applySuggestedDefaultTuple({
      vendor: 'pi',
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'medium',
    });

    staleWindow.markDefaultTupleCustomized();
    staleWindow.switchVendor(renderedVendor);
    staleWindow.patchVendorPrefs(renderedVendor, {
      model: 'claude-inline-choice',
      providerId: 'anthropic',
      effort: 'xhigh',
    });

    expect(staleWindow.getDraft()).toMatchObject({
      vendor: 'cc',
      defaultTupleCustomized: true,
      modelChosenByVendor: { cc: true },
      lastByVendor: {
        cc: expect.objectContaining({
          model: 'claude-inline-choice',
          providerId: 'anthropic',
          effort: 'xhigh',
        }),
        pi: expect.objectContaining({
          model: 'z-ai/glm-5.3-flash',
          providerId: 'xd',
          effort: 'medium',
        }),
      },
    });
  });

  it('旧窗口切 Fast 时回到界面 Harness，并保留最新 Pi 默认', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();
    const renderedVendor = staleWindow.getDraft().vendor;

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    activeWindow.applySuggestedDefaultTuple({
      vendor: 'pi',
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'medium',
    });

    staleWindow.markDefaultTupleCustomized(false);
    staleWindow.switchVendor(renderedVendor);
    staleWindow.setFastModeForModel('claude-visible-model', true);

    expect(staleWindow.getDraft()).toMatchObject({
      vendor: 'cc',
      defaultTupleCustomized: true,
      fastModeByModel: { 'claude-visible-model': true },
      lastByVendor: {
        pi: expect.objectContaining({
          model: 'z-ai/glm-5.3-flash',
          providerId: 'xd',
        }),
      },
    });
  });

  it('旧窗口改权限等非 tuple 字段时，只更新界面 Harness 槽', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    activeWindow.applySuggestedDefaultTuple({
      vendor: 'pi',
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'medium',
    });

    staleWindow.patchVendorPrefs('cc', { permissionMode: 'bypassPermissions' });

    expect(staleWindow.getDraft()).toMatchObject({
      vendor: 'pi',
      defaultTupleCustomized: false,
      lastByVendor: {
        cc: expect.objectContaining({ permissionMode: 'bypassPermissions' }),
        pi: expect.objectContaining({
          model: 'z-ai/glm-5.3-flash',
          providerId: 'xd',
        }),
      },
    });
  });

  it('preserving 活动同步基于恢复后的 tuple，不带回旧 marker 和调档', async () => {
    const activeWindow = await loadModule();
    activeWindow.setEffortForModel('legacy-model', 'high');
    activeWindow.markDefaultTupleCustomized(false);
    const staleWindow = await openSecondWindow();

    activeWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: false,
    });
    staleWindow.patchVendorPrefsPreservingModelChoice('cc', { effort: 'medium' });

    expect(staleWindow.getDraft()).toMatchObject({
      defaultTupleCustomized: false,
      defaultTupleSelectionCustomized: false,
      modelChosenByVendor: {},
      effortByModel: {},
      fastModeByModel: {},
      lastByVendor: {
        cc: expect.objectContaining({ effort: 'medium' }),
      },
    });
  });

  it('旧窗口只清调档但未解锁时仍保住另一窗口的新默认组合', async () => {
    const staleWindow = await loadModule();
    staleWindow.setEffortForModel('legacy-model', 'high');
    const activeWindow = await openSecondWindow();

    activeWindow.markDefaultTupleCustomized();
    activeWindow.switchVendor('pi');
    activeWindow.patchVendorPrefs('pi', {
      model: 'grok-4.6',
      providerId: 'xai',
      effort: 'high',
    });

    staleWindow.clearDefaultTupleTuningCustomization({
      modelId: 'legacy-model',
      hasExternalOverrides: true,
    });

    expect(staleWindow.getDraft()).toMatchObject({
      vendor: 'pi',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      modelChosenByVendor: { pi: true },
      lastByVendor: {
        pi: expect.objectContaining({ model: 'grok-4.6', providerId: 'xai' }),
      },
    });
  });

  it('远程 worktree 广播不会让旧窗口回滚持久草稿或 main 偏好镜像', async () => {
    const staleWindow = await loadModule();
    staleWindow.patchDraft({ workingDir: '/projects/stale' });
    staleWindow.patchVendorPrefs('cc', { model: 'claude-stale' });

    const activeWindow = await openSecondWindow();
    activeWindow.patchDraft({ workingDir: '/projects/current' });
    activeWindow.patchVendorPrefs('cc', { model: 'claude-current' });

    expect(staleWindow.getDraft().workingDir).toBe('/projects/stale');
    expect(staleWindow.getDraft().lastByVendor.cc.model).toBe('claude-stale');

    activeWindow.setWorktreePreference(true);
    staleWindow.setWorktreePreference(true);

    const persisted = JSON.parse(
      memStorage.getItem(staleWindow.__STORAGE_KEY) ?? '{}',
    ) as {
      workingDir?: string;
      worktreeEnabled?: boolean;
      worktreePreferenceCustomized?: boolean;
      lastByVendor?: { cc?: { model?: string } };
    };
    expect(persisted.workingDir).toBe('/projects/current');
    expect(persisted.lastByVendor?.cc?.model).toBe('claude-current');
    expect(persisted.worktreeEnabled).toBe(true);
    expect(persisted.worktreePreferenceCustomized).toBe(true);

    expect(staleWindow.getDraft().workingDir).toBe('/projects/stale');
    expect(staleWindow.getDraftForPreferenceSync().workingDir).toBe('/projects/current');
    expect(staleWindow.getDraftForPreferenceSync().lastByVendor.cc.model).toBe(
      'claude-current',
    );
    expect(activeWindow.getDraftForPreferenceSync()).toEqual(
      staleWindow.getDraftForPreferenceSync(),
    );
  });

  it('worktree 单字段落盘失败时 main 只回退该布尔，不回退旧窗口整份草稿', async () => {
    const staleWindow = await loadModule();
    staleWindow.patchDraft({ workingDir: '/projects/stale' });
    staleWindow.patchVendorPrefs('cc', { model: 'claude-stale' });

    const activeWindow = await openSecondWindow();
    activeWindow.patchDraft({ workingDir: '/projects/current' });
    activeWindow.patchVendorPrefs('cc', { model: 'claude-current' });

    vi.spyOn(memStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota exceeded');
    });
    staleWindow.setWorktreePreference(true);

    const syncDraft = staleWindow.getDraftForPreferenceSync();
    expect(syncDraft.worktreeEnabled).toBe(true);
    expect(syncDraft.worktreePreferenceCustomized).toBe(true);
    expect(syncDraft.workingDir).toBe('/projects/current');
    expect(syncDraft.lastByVendor.cc.model).toBe('claude-current');
    expect(staleWindow.getDraft().workingDir).toBe('/projects/stale');
  });

  it('storage event 会把其它窗口保存的 worktree 偏好同步进当前 store 并通知订阅者', async () => {
    expect(onStorage).toBeTypeOf('function');
    const draftStore = await loadModule();
    const subscriber = vi.fn();
    draftStore.subscribeDraft(subscriber);
    const serialized = JSON.stringify({
      ...draftStore.getDraft(),
      worktreeEnabled: true,
      worktreePreferenceCustomized: true,
      vendor: 'pi',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      modelChosenByVendor: { pi: true },
      effortByModel: { 'grok-4.6': 'high' },
      fastModeByModel: { 'grok-4.6': true },
      lastByVendor: {
        ...draftStore.getDraft().lastByVendor,
        pi: {
          ...draftStore.getDraft().lastByVendor.pi,
          model: 'grok-4.6',
          providerId: 'xai',
          effort: 'high',
        },
      },
    });
    memStorage.setItem(draftStore.__STORAGE_KEY, serialized);

    onStorage?.({
      key: draftStore.__STORAGE_KEY,
      newValue: serialized,
    } as StorageEvent);

    expect(draftStore.getDraft().worktreeEnabled).toBe(true);
    expect(draftStore.getDraft().worktreePreferenceCustomized).toBe(true);
    expect(draftStore.getDraft()).toMatchObject({
      vendor: 'pi',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      modelChosenByVendor: { pi: true },
      effortByModel: { 'grok-4.6': 'high' },
      fastModeByModel: { 'grok-4.6': true },
      lastByVendor: {
        pi: expect.objectContaining({
          model: 'grok-4.6',
          providerId: 'xai',
          effort: 'high',
        }),
      },
    });
    expect(subscriber).toHaveBeenCalledTimes(1);

    subscriber.mockClear();
    onStorage?.({
      key: draftStore.__STORAGE_KEY,
      newValue: JSON.stringify({
        ...draftStore.getDraft(),
        worktreeEnabled: false,
        worktreePreferenceCustomized: true,
      }),
    } as StorageEvent);
    expect(draftStore.getDraft().worktreeEnabled).toBe(true);
    expect(subscriber).not.toHaveBeenCalled();
  });

  it('vendor 字段非合法值(非 cc/codex)→ 回退 cc', async () => {
    memStorage.setItem('xdt:newMakerDraft:v1', JSON.stringify({ vendor: 'gemini' }));
    const { getDraft } = await reloadModule();
    expect(getDraft().vendor).toBe('cc');
  });

  it('schema:fastModeByModel 只把 true 当作 enabled,其余值归一为 false', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({
        fastModeByModel: {
          'gpt-5.5': true,
          'gpt-5.4': 'true',
          'claude-opus-4-7': 1,
        },
      }),
    );
    const { getDraft, getFastModeForModel } = await reloadModule();
    expect(getFastModeForModel('gpt-5.5')).toBe(true);
    expect(getFastModeForModel('gpt-5.4')).toBe(false);
    expect(getFastModeForModel('claude-opus-4-7')).toBe(false);
    expect(getDraft().fastModeByModel).toEqual({
      'gpt-5.5': true,
      'gpt-5.4': false,
      'claude-opus-4-7': false,
    });
  });

  describe('device-link 设备字段与 workingDir 的关系', () => {
    it('显式带设备 + workingDir=null(选设备)→ 设备必须保留', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({
        deviceLinkDeviceId: 'dev-a',
        deviceLinkDeviceName: 'Studio Mac',
        workingDir: null,
      });
      expect(getDraft().deviceLinkDeviceId).toBe('dev-a');
      expect(getDraft().deviceLinkDeviceName).toBe('Studio Mac');
      expect(getDraft().workingDir).toBeNull();
    });

    it('显式带设备 + 具体 workingDir(选该设备上的项目)→ 两者都保留', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: '/host/proj' });
      expect(getDraft().deviceLinkDeviceId).toBe('dev-a');
      expect(getDraft().workingDir).toBe('/host/proj');
    });

    it('改 workingDir 但不带设备字段 → 仍按老规则清设备(防本地项目被误当远程)', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({
        deviceLinkDeviceId: 'dev-a',
        deviceLinkDeviceName: 'Studio Mac',
        workingDir: '/host/proj',
      });
      patchDraft({ workingDir: '/local/proj' });
      expect(getDraft().deviceLinkDeviceId).toBeNull();
      expect(getDraft().deviceLinkDeviceName).toBeNull();
    });

    it('清空 workingDir 且不带设备字段(发送后重置)→ 设备一并清掉', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: null });
      patchDraft({ workingDir: null, extraDirs: [] });
      expect(getDraft().deviceLinkDeviceId).toBeNull();
    });

    it('显式把设备清成 null(回落本机)→ 照常生效', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: null });
      patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null, workingDir: null });
      expect(getDraft().deviceLinkDeviceId).toBeNull();
      expect(getDraft().deviceLinkDeviceName).toBeNull();
    });

    it('选设备但没选项目(对话模式)→ 协同开关保留', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({ workingDir: '/local/proj' });
      patchDraft({ collab: { enabled: true, worker: 'cc' } });
      patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: null });
      expect(getDraft().collab.enabled).toBe(true);
    });

    it('选设备上的项目 → 协同开关保留(不再被 device-link 一刀切关掉)', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({ workingDir: '/local/proj' });
      patchDraft({ collab: { enabled: true, worker: 'cc' } });
      patchDraft({
        deviceLinkDeviceId: 'dev-a',
        deviceLinkDeviceName: 'Studio Mac',
        workingDir: '/host/proj',
      });
      expect(getDraft().collab.enabled).toBe(true);
      expect(getDraft().collab.worker).toBe('cc');
    });

    it('换目标设备 → 清掉 Worker 富配置,但保留协同开关与 worker 类型', async () => {
      const { getDraft, patchDraft } = await loadModule();
      patchDraft({ workingDir: '/local/proj' });
      patchDraft({
        collab: {
          enabled: true,
          worker: 'codex',
          workerConfig: {
            role: 'developer',
            model: 'codex/gpt-5.5',
            effort: 'high',
            fast: false,
            providerId: 'prov-local',
            initialTask: '先跑一遍测试',
          },
        },
      });
      patchDraft({
        deviceLinkDeviceId: 'dev-a',
        deviceLinkDeviceName: 'Studio Mac',
        workingDir: '/host/proj',
      });
      expect(getDraft().collab.enabled).toBe(true);
      expect(getDraft().collab.worker).toBe('codex');
      expect(getDraft().collab.workerConfig).toBeUndefined();
    });

    it('本机 → 设备 A → 设备 B 的每一跳都清 Worker 配置', async () => {
      const { getDraft, patchDraft, patchCollab } = await loadModule();
      patchDraft({
        deviceLinkDeviceId: 'dev-a',
        deviceLinkDeviceName: 'Studio Mac',
        workingDir: '/host-a/proj',
      });
      patchCollab({
        enabled: true,
        worker: 'cc',
        workerConfig: { role: 'reviewer', model: 'claude-opus-4-7' },
      });
      expect(getDraft().collab.workerConfig?.model).toBe('claude-opus-4-7');
      patchDraft({
        deviceLinkDeviceId: 'dev-b',
        deviceLinkDeviceName: 'Laptop',
        workingDir: '/host-b/proj',
      });
      expect(getDraft().collab.workerConfig).toBeUndefined();
      expect(getDraft().collab.enabled).toBe(true);
    });

    it('同一台设备内换项目 → Worker 配置保留(模型目录没变)', async () => {
      const { getDraft, patchDraft, patchCollab } = await loadModule();
      patchDraft({
        deviceLinkDeviceId: 'dev-a',
        deviceLinkDeviceName: 'Studio Mac',
        workingDir: '/host-a/proj',
      });
      patchCollab({
        enabled: true,
        worker: 'cc',
        workerConfig: { role: 'reviewer', model: 'claude-opus-4-7' },
      });
      patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: '/host-a/other' });
      expect(getDraft().collab.workerConfig?.model).toBe('claude-opus-4-7');
    });
  });
});


it('does not stamp a prior owner draft during the synchronous auth handoff', async () => {
  const { setNewMakerDraftOwner, getDraftForOwnerPreferenceSync, patchCurrentVendorPrefs } = await loadModule();
  setNewMakerDraftOwner('A');
  patchCurrentVendorPrefs({ model: 'owner-a-model' });
  expect(getDraftForOwnerPreferenceSync('B')).toBeNull();
  setNewMakerDraftOwner('B');
  expect(getDraftForOwnerPreferenceSync('B')?.lastByVendor.cc.model).not.toBe('owner-a-model');
  expect(getDraftForOwnerPreferenceSync('A')).toBeNull();
});

describe('Bot default model write-through', () => {
  async function setup() {
    const store = await loadModule();
    const owner = await import('@/contexts/dataOwnerGeneration');
    owner.setDataOwnerGeneration('bot-owner', 8);
    store.setNewMakerDraftOwner('bot-owner');
    store.patchVendorPrefs('codex', { model: 'luna', providerId: 'openai', effort: 'medium' });
    store.switchVendor('codex');
    const route = { harness: 'codex' as const, providerId: 'openai', model: 'luna', effort: 'medium', fastMode: false };
    return { store, selection: { requestId: "test-default-selection", route: { ...route, effort: 'low' }, expectedRoute: route,
      ownerStamp: { dataOwnerId: 'bot-owner', ownerGeneration: 8 }, expiresAt: Date.now() + 5000 } };
  }
  it('persists the same default used by new tasks and survives reloading', async () => {
    const { store, selection } = await setup();
    store.patchDraft({ agentDeviceId: 'share:old', remoteModelChoice: {
      deviceId: 'share:old', vendor: 'codex', model: 'luna', providerId: 'openai', effort: 'medium', fastMode: false,
    } });
    expect(store.applyAppDefaultModelSelection(selection)).toBe(false);
    expect(store.applyAppDefaultModelSelection({
      ...selection,
      expectedRoute: { ...selection.expectedRoute, agentDeviceId: 'share:old' },
    })).toBe(true);
    expect(store.getDraft().agentDeviceId).toBeNull();
    expect(store.getDraft().remoteModelChoice).toBeUndefined();
    const reloaded = await reloadModule();
    reloaded.setNewMakerDraftOwner('bot-owner');
    expect(reloaded.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', effort: 'low', providerId: 'openai' });
    expect(reloaded.getDraft().vendor).toBe('codex');
    expect(reloaded.getDraft().agentDeviceId).toBeNull();
    expect(reloaded.getDraft().defaultTupleSelectionCustomized).toBe(true);
  });
  it('confirms and restores a local model group with a remote source', async () => {
    const { store, selection } = await setup();
    const route = { ...selection.route, providerId: 'remote-provider', agentDeviceId: 'share:source', modelGroup: 'expert' };
    expect(store.applyAppDefaultModelSelection({ ...selection, route })).toBe(true);
    expect(store.appDefaultModelRouteForDraft(store.getDraftForPreferenceSync())).toEqual(route);
    const reloaded = await reloadModule();
    reloaded.setNewMakerDraftOwner('bot-owner');
    expect(reloaded.getDraft()).toMatchObject({ agentDeviceId: 'share:source', modelGroup: { type: 'route', id: 'expert' } });
    expect(reloaded.appDefaultModelRouteForDraft(reloaded.getDraft())).toEqual(route);
  });

  it('preserves root local sourcePinned after selecting a remote custom route, reloading, and clearing the unpaired remote device', async () => {
    const { store, selection } = await setup();
    store.patchDraft({ sourcePinned: true });
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(true);

    const remoteCustomRoute = {
      ...selection.route,
      providerId: 'remote-provider',
      agentDeviceId: 'computer-a',
      modelGroup: 'expert',
    };
    expect(store.applyAppDefaultModelSelection({
      ...selection,
      route: remoteCustomRoute,
      deviceName: 'Computer A',
    })).toBe(true);
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(false);
    expect(store.getDraft().remoteModelChoice?.sourcePinned).toBe(false);
    expect(store.getDraft().sourcePinned).toBe(true);

    const reloaded = await reloadModule();
    reloaded.setNewMakerDraftOwner('bot-owner');
    expect(reloaded.isDraftSourcePinned(reloaded.getDraft())).toBe(false);
    expect(reloaded.clearUnavailableRemoteAgentDevice('computer-a')).toBe(true);
    expect(reloaded.getDraft().vendor).toBe('codex');
    expect(reloaded.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', providerId: 'openai' });
    expect(reloaded.getDraft().sourcePinned).toBe(true);
    expect(reloaded.isDraftSourcePinned(reloaded.getDraft())).toBe(true);
  });
  it.each(['owner', 'expiry', 'selection', 'disk'] as const)('refuses %s changes without reporting success', async reason => {
    const { store, selection } = await setup();
    if (reason === 'owner') selection.ownerStamp.ownerGeneration = 7;
    if (reason === 'expiry') selection.expiresAt = Date.now() - 1;
    if (reason === 'selection') store.patchVendorPrefs('codex', { model: 'a-new-user-choice' });
    if (reason === 'disk') vi.spyOn(memStorage, 'setItem').mockImplementation(() => { throw new Error('full'); });
    const before = store.getDraft();
    expect(store.applyAppDefaultModelSelection(selection)).toBe(false);
    expect(store.getDraft()).toEqual(before);
  });

  it('persists local/remote ACP and remote built-in defaults while preserving local fallback and enforcing CAS', async () => {
    const { store, selection } = await setup();
    store.patchDraft({
      pluginModel: { pluginId: 'g1', modelId: 'm1' },
      modelGroup: { type: 'route', id: 'grp-1' },
    });
    const remoteAcp = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false as const,
      agentDeviceId: 'imac-1',
    };
    expect(store.applyAppDefaultModelSelection({
      ...selection, route: { ...remoteAcp, fastMode: true },
    })).toBe(false);
    expect(store.applyAppDefaultModelSelection({
      ...selection, route: { ...remoteAcp, effort: 'bogus' },
    })).toBe(false);

    expect(store.applyAppDefaultModelSelection({
      ...selection,
      expectedRoute: { ...selection.expectedRoute, modelGroup: 'grp-1' },
      route: remoteAcp,
      expectedOverlay: { modelGroupId: 'grp-1', pluginModel: { pluginId: 'g1', modelId: 'm1' } },
    })).toBe(true);
    expect(store.getDraft()).toMatchObject({
      pluginEngine: {
        providerId: remoteAcp.providerId,
        deviceId: 'imac-1',
        modelId: 'gemini-3-pro',
        effort: 'high',
      },
      pluginModel: null,
      modelGroup: null,
      agentDeviceId: null,
      remoteModelChoice: undefined,
    });
    expect(store.readAppDefaultModelRoute(store.getDraft())).toEqual(remoteAcp);
    expect(store.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', providerId: 'openai', effort: 'medium' });

    const afterAcpReload = await reloadModule();
    afterAcpReload.setNewMakerDraftOwner('bot-owner');
    expect(afterAcpReload.readAppDefaultModelRoute(afterAcpReload.getDraft())).toEqual(remoteAcp);
    expect(resolveActivePluginEngine([], afterAcpReload.getDraft().pluginEngine)).toBeNull();
    expect(afterAcpReload.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', providerId: 'openai', effort: 'medium' });

    const remoteBuiltin = {
      harness: 'claude' as const,
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      fastMode: false as const,
      agentDeviceId: 'imac-1',
    };
    expect(afterAcpReload.applyAppDefaultModelSelection({
      ...selection,
      route: remoteBuiltin,
      deviceName: "Studio Mac",
    })).toBe(false);

    expect(afterAcpReload.applyAppDefaultModelSelection({
      ...selection,
      expectedRoute: remoteAcp,
      route: remoteBuiltin,
      deviceName: "Studio Mac",
    })).toBe(true);
    expect(afterAcpReload.getDraft()).toMatchObject({
      vendor: 'cc',
      pluginEngine: null,
      agentDeviceId: 'imac-1',
      agentDeviceName: "Studio Mac",
      remoteModelChoice: {
        deviceId: 'imac-1',
        deviceName: "Studio Mac",
        vendor: 'cc',
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: false,
      },
    });
    expect(afterAcpReload.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', providerId: 'openai' });
    expect(afterAcpReload.getDraft().lastByVendor.cc.model).not.toBe('claude-sonnet-4-6');

    const afterRemoteReload = await reloadModule();
    afterRemoteReload.setNewMakerDraftOwner('bot-owner');
    expect(afterRemoteReload.readAppDefaultModelRoute(afterRemoteReload.getDraft())).toEqual(remoteBuiltin);
    expect(afterRemoteReload.getDraft().agentDeviceName).toBe("Studio Mac");
  });

  it.each(['modelGroup', 'pluginModel'] as const)(
    'rejects a stale selection when another window selects a %s concurrently',
    async (overlayKind) => {
      const { store: winA, selection } = await setup();
      const winB = await openSecondWindow();
      winB.setNewMakerDraftOwner('bot-owner');
      if (overlayKind === 'modelGroup') {
        winB.patchDraft({ modelGroup: { type: 'route', id: 'coding' }, pluginModel: null, pluginEngine: null });
      } else {
        winB.patchDraft({ pluginModel: { pluginId: 'g1', modelId: 'm1' }, modelGroup: null, pluginEngine: null });
      }
      expect(winA.applyAppDefaultModelSelection({
        ...selection,
        expectedOverlay: { modelGroupId: null, pluginModel: null },
      })).toBe(false);
      expect(winA.applyAppDefaultModelSelection({
        ...selection,
        route: selection.expectedRoute,
        expectedOverlay: { modelGroupId: null, pluginModel: null },
      })).toBe(false);
      const reloaded = await reloadModule();
      reloaded.setNewMakerDraftOwner('bot-owner');
      if (overlayKind === 'modelGroup') {
        expect(reloaded.getDraft().modelGroup).toEqual({ type: 'route', id: 'coding' });
      } else {
        expect(reloaded.getDraft().pluginModel).toEqual({ pluginId: 'g1', modelId: 'm1' });
      }
    },
  );

  it('keeps local Codex fallback across remote Claude selection, main mirror, tidy selection, and restart', async () => {
    const { store, selection } = await setup();
    const providerMemory = await import('@/state/providerModelMemory');
    const deviceMemory = await import('@/state/agentDeviceModelMemory');
    const mirror = await import('@/state/appDefaultModelMirror');
    const cache = await import('../../main/maker-host/newMakerDefaultsCache');
    const { selectLocalTidyRoute } = await import('../../main/maker-ipc/globalMemoryTidy');

    providerMemory.setProviderModelMemoryOwner('bot-owner');
    deviceMemory.setAgentDeviceModelMemoryOwner('bot-owner');
    store.patchVendorPrefs('cc', { model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'medium' });
    store.patchVendorPrefs('codex', { model: 'luna', providerId: 'openai', effort: 'high' });
    store.switchVendor('codex');
    const expectedLocalCodex = {
      harness: 'codex' as const,
      providerId: 'openai',
      model: 'luna',
      effort: 'high',
      fastMode: false,
    };
    const remoteClaude = {
      harness: 'claude' as const,
      providerId: 'anthropic',
      model: 'claude-opus-4-7',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'imac-1',
    };
    const ownerStamp = { dataOwnerId: 'bot-owner', ownerGeneration: 8 };
    const ownerScope = 'owner:bot-owner';

    expect(mirror.applyAppDefaultModelSelectionAndSyncMemory({
      ...selection,
      expectedRoute: expectedLocalCodex,
      route: remoteClaude,
      deviceName: 'Studio Mac',
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    expect(store.getDraft().vendor).toBe('cc');
    expect(store.getDraft().localBuiltinVendor).toBe('codex');

    const mirrored = mirror.buildNewMakerDraftMirrorPayload({
      ownerStamp,
      appDefaultModelRequestId: selection.requestId,
    });
    expect(mirrored).not.toBeNull();
    cache.syncNewMakerDraftCache(mirrored!.payload, ownerStamp, ownerScope, false);
    expect(cache.getSelectedNewMakerRoute(ownerScope)).toEqual(expectedLocalCodex);
    expect(cache.getSelectedAppDefaultRoute(ownerScope)).toEqual(remoteClaude);

    const tidyRoute = selectLocalTidyRoute(
      {
        current: remoteClaude,
        available: [
          {
            route: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
          },
          {
            route: expectedLocalCodex,
          },
        ],
      },
      cache.getSelectedNewMakerRoute(ownerScope),
    );
    expect(tidyRoute).toEqual({
      agentKind: 'codex',
      model: 'luna',
      providerId: 'openai',
    });

    const reloadedDraft = await reloadModule();
    const reloadedProviderMemory = await import('@/state/providerModelMemory');
    const reloadedDeviceMemory = await import('@/state/agentDeviceModelMemory');
    const reloadedMirror = await import('@/state/appDefaultModelMirror');
    const reloadedCache = await import('../../main/maker-host/newMakerDefaultsCache');
    reloadedDraft.setNewMakerDraftOwner('bot-owner');
    reloadedProviderMemory.setProviderModelMemoryOwner('bot-owner');
    reloadedDeviceMemory.setAgentDeviceModelMemoryOwner('bot-owner');

    const mirroredAfterRestart = reloadedMirror.buildNewMakerDraftMirrorPayload({ ownerStamp });
    expect(mirroredAfterRestart).not.toBeNull();
    reloadedCache.syncNewMakerDraftCache(mirroredAfterRestart!.payload, ownerStamp, ownerScope, false);
    expect(reloadedCache.getSelectedNewMakerRoute(ownerScope)).toEqual(expectedLocalCodex);
    expect(reloadedCache.getSelectedAppDefaultRoute(ownerScope)).toEqual(remoteClaude);

    const { toSelectableDevices } = await import('@/hooks/useControllableDevices');
    const pairedOffline = toSelectableDevices([{
      deviceId: 'imac-1',
      name: 'Studio Mac',
      platform: 'darwin',
      app: 'cindy',
      appVersion: '1.0.0',
      lastSeenAt: '2026-12-01T00:00:00Z',
      busy: false,
      isSelf: false,
      online: false,
      controlEnabled: true,
      remoteControlEnabled: false,
    }]);
    expect(pairedOffline.map((d) => d.deviceId)).toContain('imac-1');
    expect(reloadedDraft.getDraft().agentDeviceId).toBe('imac-1');
    expect(reloadedDraft.readAppDefaultModelRoute(reloadedDraft.getDraft())).toEqual(remoteClaude);
    expect(reloadedDraft.readLocalBuiltinFallbackRoute(reloadedDraft.getDraft())).toEqual(expectedLocalCodex);

    reloadedDraft.patchDraft({ agentDeviceId: null, agentDeviceName: null });
    expect(reloadedDraft.getDraft().vendor).toBe('codex');
    expect(reloadedDraft.getDraft().remoteModelChoice).toBeUndefined();
    expect(reloadedDraft.readAppDefaultModelRoute(reloadedDraft.getDraft())).toEqual(expectedLocalCodex);

    reloadedDraft.patchDraft({
      agentDeviceId: 'imac-1',
      agentDeviceName: 'Studio Mac',
      remoteModelChoice: {
        deviceId: 'imac-1',
        deviceName: 'Studio Mac',
        vendor: 'cc',
        model: 'claude-opus-4-7',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: false,
      },
    });
    const revokedDevices = toSelectableDevices([{
      deviceId: 'imac-1',
      name: 'Studio Mac',
      platform: 'darwin',
      app: 'cindy',
      appVersion: '1.0.0',
      lastSeenAt: '2026-12-01T00:00:00Z',
      busy: false,
      isSelf: false,
      online: true,
      controlEnabled: true,
      remoteControlEnabled: false,
    }]);
    expect(revokedDevices.some((d) => d.deviceId === 'imac-1')).toBe(false);
    if (!revokedDevices.some((d) => d.deviceId === reloadedDraft.getDraft().agentDeviceId)) {
      reloadedDraft.patchDraft({ agentDeviceId: null, agentDeviceName: null });
    }
    expect(reloadedDraft.getDraft().vendor).toBe('codex');
    expect(reloadedDraft.getDraft().agentDeviceId).toBeNull();
    expect(reloadedDraft.getDraft().remoteModelChoice).toBeUndefined();
    expect(reloadedDraft.readAppDefaultModelRoute(reloadedDraft.getDraft())).toEqual(expectedLocalCodex);
  });

  it('preserves remote target and local Codex fallback across model-picker cross-engine patchDraft + switchVendor sequence', async () => {
    const { store } = await setup();
    const providerMemory = await import('@/state/providerModelMemory');
    const deviceMemory = await import('@/state/agentDeviceModelMemory');
    const mirror = await import('@/state/appDefaultModelMirror');
    const cache = await import('../../main/maker-host/newMakerDefaultsCache');

    providerMemory.setProviderModelMemoryOwner('bot-owner');
    deviceMemory.setAgentDeviceModelMemoryOwner('bot-owner');
    store.patchVendorPrefs('cc', { model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'medium' });
    store.patchVendorPrefs('codex', { model: 'luna', providerId: 'openai', effort: 'high' });
    store.switchVendor('codex');

    const expectedLocalCodex = {
      harness: 'codex' as const,
      providerId: 'openai',
      model: 'luna',
      effort: 'high',
      fastMode: false,
    };
    const expectedRemoteClaude = {
      harness: 'claude' as const,
      providerId: 'anthropic',
      model: 'claude-opus-4-7',
      effort: 'high',
      fastMode: false,
      agentDeviceId: 'imac-1',
    };

    store.patchDraft({
      agentDeviceId: 'imac-1',
      agentDeviceName: 'Studio Mac',
      remoteModelChoice: {
        deviceId: 'imac-1',
        deviceName: 'Studio Mac',
        vendor: 'cc',
        model: 'claude-opus-4-7',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: false,
      },
    });
    store.switchVendor('cc', { userSelected: true });

    expect(store.getDraft()).toMatchObject({
      vendor: 'cc',
      localBuiltinVendor: 'codex',
      agentDeviceId: 'imac-1',
      agentDeviceName: 'Studio Mac',
      remoteModelChoice: {
        deviceId: 'imac-1',
        vendor: 'cc',
        model: 'claude-opus-4-7',
        providerId: 'anthropic',
      },
    });

    const ownerStamp = { dataOwnerId: 'bot-owner', ownerGeneration: 8 };
    const ownerScope = 'owner:bot-owner';
    const mirrored = mirror.buildNewMakerDraftMirrorPayload({ ownerStamp });
    expect(mirrored).not.toBeNull();
    cache.syncNewMakerDraftCache(mirrored!.payload, ownerStamp, ownerScope, false);
    expect(cache.getSelectedNewMakerRoute(ownerScope)).toEqual(expectedLocalCodex);
    expect(cache.getSelectedAppDefaultRoute(ownerScope)).toEqual(expectedRemoteClaude);

    const reloaded = await reloadModule();
    reloaded.setNewMakerDraftOwner('bot-owner');
    expect(reloaded.getDraft()).toMatchObject({
      vendor: 'cc',
      localBuiltinVendor: 'codex',
      agentDeviceId: 'imac-1',
      remoteModelChoice: { deviceId: 'imac-1', vendor: 'cc', model: 'claude-opus-4-7', providerId: 'anthropic' },
    });
    expect(reloaded.readLocalBuiltinFallbackRoute(reloaded.getDraft())).toEqual(expectedLocalCodex);
    expect(reloaded.readAppDefaultModelRoute(reloaded.getDraft())).toEqual(expectedRemoteClaude);
  });
});

describe('confirmed provider deletion default recovery', () => {
  afterEach(() => { vi.stubGlobal('window', testWindow); });
  async function setup() {
    const store = await loadModule();
    const owner = await import('@/contexts/dataOwnerGeneration');
    owner.setDataOwnerGeneration('deletion-owner', 10);
    store.setNewMakerDraftOwner('deletion-owner');
    store.patchVendorPrefs('pi', { model: 'test-shared-model', providerId: 'test-source-a' });
    store.switchVendor('pi');
    const remove = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('window', { ...testWindow, electronAPI: { maker: { deleteCustomProvider: remove } } });
    const { deleteCustomProvider } = await import('@/lib/customProviders');
    return { store, owner, remove, deleteCustomProvider,
      scope: { dataOwnerId: 'deletion-owner', ownerGeneration: 10 } };
  }

  it('persists pending reselection across reload and explicitly setting B restores the application default', async () => {
    const { store, deleteCustomProvider, scope } = await setup();
    secondWindow.setNewMakerDraftOwner(scope.dataOwnerId);
    await deleteCustomProvider('test-source-a', scope);
    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.getDraft().lastByVendor.pi).toMatchObject({ providerId: 'test-source-a', modelSelectionPending: true });
    expect(store.getPersistedVendorModel('pi')).toBe('');
    expect(store.appDefaultModelRouteForDraft(store.getDraft())).toBeUndefined();
    secondWindow.patchDraft({ workingDir: 'E:/test-project' });
    expect(secondWindow.getDraft().lastByVendor.pi.modelSelectionPending).toBe(true);
    expect(store.applyAppDefaultModelSelection({ requestId: 'reselect-default', expectedRoute: null,
      route: { harness: 'pi', model: 'test-shared-model', providerId: 'test-source-b', effort: 'high', fastMode: false },
      ownerStamp: scope, expiresAt: Date.now() + 5000 })).toBe(true);
    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.getDraft().lastByVendor.pi.providerId).toBe('test-source-b');
    expect(store.getDraft().lastByVendor.pi.modelSelectionPending).toBeUndefined();
    expect(store.appDefaultModelRouteForDraft(store.getDraft())?.providerId).toBe('test-source-b');
  });

  it('keeps deletion fail-closed in memory and reports a storage failure after Main has deleted the source', async () => {
    const { store, deleteCustomProvider, scope, remove } = await setup();
    const write = vi.spyOn(memStorage, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    try {
      await expect(deleteCustomProvider('test-source-a', scope)).rejects.toThrow('storage unavailable');
      expect(remove).toHaveBeenCalledOnce();
      expect(store.getDraft().lastByVendor.pi.modelSelectionPending).toBe(true);
      expect(store.appDefaultModelRouteForDraft(store.getDraftForPreferenceSync())).toBeUndefined();
    } finally { write.mockRestore(); }
  });

  it.each(['effort', 'fast'] as const)('retains concurrent %s tuning and still invalidates the deleted source', async tuning => {
    const { store, remove, deleteCustomProvider, scope } = await setup();
    let finish!: (result: { ok: true }) => void;
    remove.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const deletion = deleteCustomProvider('test-source-a', scope);
    if (tuning === 'effort') store.patchVendorPrefs('pi', { effort: 'low' });
    else store.setFastModeForModel('test-shared-model', true);
    finish({ ok: true });
    await deletion;
    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    const draft = store.getDraft();
    expect(draft.lastByVendor.pi.modelSelectionPending).toBe(true);
    if (tuning === 'effort') expect(draft.lastByVendor.pi.effort).toBe('low');
    else expect(draft.fastModeByModel['test-shared-model']).toBe(true);
    expect(store.appDefaultModelRouteForDraft(draft)).toBeUndefined();
  });

  it.each(['project', 'fast', 'worktree', 'storage-event'] as const)(
    'retains failed-write deletion invalidation after %s and persists it when storage recovers', async edit => {
      const { store, deleteCustomProvider, scope } = await setup();
      const write = vi.spyOn(memStorage, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
      try {
        await expect(deleteCustomProvider('test-source-a', scope)).rejects.toThrow('storage unavailable');
        if (edit === 'project') store.patchDraft({ workingDir: 'E:/test-project' });
        if (edit === 'fast') store.setFastModeForModel('test-shared-model', true);
        if (edit === 'worktree') store.setWorktreePreference(false);
        if (edit === 'storage-event') onStorage?.({ key: `${store.__STORAGE_KEY}:${scope.dataOwnerId}` } as StorageEvent);
        expect(store.getDraft().lastByVendor.pi.modelSelectionPending).toBe(true);
        expect(store.appDefaultModelRouteForDraft(store.getDraftForPreferenceSync())).toBeUndefined();
        expect(store.getPersistedVendorModel('pi')).toBe('');
      } finally { write.mockRestore(); }
      store.patchDraft({ workingDir: 'E:/recovered-project' });
      store.__reloadForTest();
      store.setNewMakerDraftOwner(scope.dataOwnerId);
      expect(store.getDraft().lastByVendor.pi.modelSelectionPending).toBe(true);
      expect(store.getPersistedVendorModel('pi')).toBe('');
    },
  );

  it.each(['picker', 'application-default', 'other-window', 'owner-generation'] as const)(
    'does not retain failed-write invalidation over a new %s choice', async choice => {
      const { store, owner, deleteCustomProvider, scope } = await setup();
      const write = vi.spyOn(memStorage, 'setItem').mockImplementationOnce(() => { throw new Error('storage unavailable'); });
      await expect(deleteCustomProvider('test-source-a', scope)).rejects.toThrow('storage unavailable');
      write.mockRestore();
      if (choice === 'picker') store.patchVendorPrefs('pi', { providerId: 'test-source-b' });
      if (choice === 'application-default') {
        expect(store.applyAppDefaultModelSelection({ requestId: 'reselect-default', expectedRoute: null,
          route: { harness: 'pi', model: 'test-shared-model', providerId: 'test-source-a', effort: 'high', fastMode: false },
          ownerStamp: scope, expiresAt: Date.now() + 5000 })).toBe(true);
      }
      if (choice === 'other-window') {
        const key = `${store.__STORAGE_KEY}:${scope.dataOwnerId}`;
        const saved = JSON.parse(memStorage.getItem(key)!);
        saved.lastByVendor.pi.providerId = 'test-source-b';
        memStorage.setItem(key, JSON.stringify(saved));
      }
      if (choice === 'owner-generation') owner.setDataOwnerGeneration(scope.dataOwnerId, 11);
      store.patchDraft({ workingDir: 'E:/new-choice-project' });
      expect(store.getDraft().lastByVendor.pi.modelSelectionPending).toBeUndefined();
      expect(store.appDefaultModelRouteForDraft(store.getDraftForPreferenceSync())?.providerId)
        .toBe(choice === 'application-default' || choice === 'owner-generation' ? 'test-source-a' : 'test-source-b');
    },
  );

  it.each(['failure', 'confirmation', 'owner', 'generation', 'selection', 'other-window'] as const)(
    'does not overwrite defaults after %s', async scenario => {
      const { store, owner, remove, deleteCustomProvider, scope } = await setup();
      let finish!: (result: { ok: true }) => void;
      remove.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      if (scenario === 'failure') remove.mockRejectedValue(new Error('delete failed'));
      if (scenario === 'confirmation') remove.mockResolvedValue({ ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1 });
      const result = deleteCustomProvider('test-source-a', scope);
      if (scenario === 'owner') { owner.setDataOwnerGeneration('other-owner', 11); store.setNewMakerDraftOwner('other-owner'); }
      if (scenario === 'generation') owner.setDataOwnerGeneration(scope.dataOwnerId, 11);
      if (scenario === 'selection') store.patchVendorPrefs('pi', { providerId: 'test-source-b' });
      if (scenario === 'other-window') {
        const key = `${store.__STORAGE_KEY}:${scope.dataOwnerId}`;
        const record = JSON.parse(memStorage.getItem(key)!);
        record.lastByVendor.pi.providerId = 'test-source-b';
        memStorage.setItem(key, JSON.stringify(record));
      }
      if (!['failure', 'confirmation'].includes(scenario)) finish({ ok: true });
      if (scenario === 'failure') await expect(result).rejects.toThrow('delete failed');
      else await result;
      expect(store.getDraftForOwnerPreferenceSync(owner.getDataOwnerGeneration().dataOwnerId)?.lastByVendor.pi.modelSelectionPending).toBeUndefined();
      if (scenario === 'selection' || scenario === 'other-window') {
        expect(store.getDraftForOwnerPreferenceSync(scope.dataOwnerId)?.lastByVendor.pi.providerId).toBe('test-source-b');
      }
    },
  );

  it.each([
    { mode: 'remote-builtin-active', timing: 'before' },
    { mode: 'acp-active', timing: 'before' },
    { mode: 'remote-builtin-mid-delete', timing: 'during' },
    { mode: 'acp-mid-delete', timing: 'during' },
  ] as const)(
    'marks the independent local Codex fallback slot pending without clobbering active default ($mode)',
    async ({ mode, timing }) => {
      const { store, remove, deleteCustomProvider, scope } = await setup();
      store.patchVendorPrefs('codex', { model: 'gpt-5.4', providerId: 'codex-source-x' });
      store.switchVendor('codex');
      let finish!: (result: { ok: true }) => void;
      remove.mockImplementation(() => new Promise(resolve => { finish = resolve; }));

      const activateNonLocalDefault = () => {
        if (mode.startsWith('remote-builtin')) {
          expect(store.applyAppDefaultModelSelection({
            requestId: `remote-${mode}`,
            expectedRoute: store.readAppDefaultModelRoute(store.getDraft()),
            route: {
              harness: 'claude',
              model: 'claude-sonnet-5',
              providerId: 'remote-claude',
              effort: 'high',
              fastMode: false,
              agentDeviceId: 'computer-b',
            },
            deviceName: 'Computer B',
            ownerStamp: scope,
            expiresAt: Date.now() + 5000,
          })).toBe(true);
        } else {
          expect(store.applyAppDefaultModelSelection({
            requestId: `acp-${mode}`,
            expectedRoute: store.readAppDefaultModelRoute(store.getDraft()),
            route: {
              harness: 'acp',
              model: 'acp-model-1',
              providerId: 'acp-plugin:demo:engine',
              effort: '',
              fastMode: false,
              agentDeviceId: 'computer-b',
            },
            ownerStamp: scope,
            expiresAt: Date.now() + 5000,
          })).toBe(true);
        }
      };

      if (timing === 'before') activateNonLocalDefault();
      const deletion = deleteCustomProvider('codex-source-x', scope);
      if (timing === 'during') activateNonLocalDefault();
      finish({ ok: true });
      await deletion;

      const expectedActive = mode.startsWith('remote-builtin')
        ? { harness: 'claude', providerId: 'remote-claude', model: 'claude-sonnet-5', agentDeviceId: 'computer-b' }
        : { harness: 'acp', providerId: 'acp-plugin:demo:engine', model: 'acp-model-1', agentDeviceId: 'computer-b' };
      expect(store.readAppDefaultModelRoute(store.getDraft())).toMatchObject(expectedActive);
      expect(store.appDefaultModelRouteForDraft(store.getDraft())).toMatchObject(expectedActive);
      expect(store.readLocalBuiltinFallbackRoute(store.getDraft())).toBeNull();
      expect(store.getDraft().lastByVendor.codex).toMatchObject({ providerId: 'codex-source-x', modelSelectionPending: true });

      store.__reloadForTest();
      store.setNewMakerDraftOwner(scope.dataOwnerId);
      expect(store.readAppDefaultModelRoute(store.getDraft())).toMatchObject(expectedActive);
      expect(store.readLocalBuiltinFallbackRoute(store.getDraft())).toBeNull();
      if (mode.startsWith('remote-builtin')) {
        store.patchDraft({ agentDeviceId: null, remoteModelChoice: undefined });
      } else {
        store.patchDraft({ pluginEngine: null });
      }
      expect(store.getDraft().vendor).toBe('codex');
      expect(store.readAppDefaultModelRoute(store.getDraft())).toBeNull();
      expect(store.appDefaultModelRouteForDraft(store.getDraft())).toBeUndefined();
      expect(store.getPersistedVendorModel('codex')).toBe('');
    },
  );

  it('invalidates deleted provider X after concurrent same-source model switch to M2 and remote switch', async () => {
    const { store, remove, deleteCustomProvider, scope } = await setup();
    secondWindow.setNewMakerDraftOwner(scope.dataOwnerId);
    store.patchVendorPrefs('codex', { model: 'gpt-5.4', providerId: 'codex-source-x' });
    store.switchVendor('codex');
    let finish!: (result: { ok: true }) => void;
    remove.mockImplementation(() => new Promise(resolve => { finish = resolve; }));

    const deletion = deleteCustomProvider('codex-source-x', scope);
    secondWindow.patchVendorPrefs('codex', { model: 'gpt-5.5', providerId: 'codex-source-x' });
    secondWindow.patchDraft({
      agentDeviceId: 'computer-b',
      agentDeviceName: 'Computer B',
      remoteModelChoice: {
        deviceId: 'computer-b',
        deviceName: 'Computer B',
        vendor: 'cc',
        model: 'claude-sonnet-5',
        providerId: 'remote-claude',
        effort: 'high',
        fastMode: false,
        sourcePinned: true,
      },
    });
    finish({ ok: true });
    await deletion;

    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.readAppDefaultModelRoute(store.getDraft())).toMatchObject({
      harness: 'claude', providerId: 'remote-claude', agentDeviceId: 'computer-b',
    });
    expect(store.getDraft().lastByVendor.codex).toMatchObject({
      model: 'gpt-5.5', providerId: 'codex-source-x', modelSelectionPending: true,
    });
    expect(store.readLocalBuiltinFallbackRoute(store.getDraft())).toBeNull();
    store.patchDraft({ agentDeviceId: null, remoteModelChoice: undefined });
    expect(store.readAppDefaultModelRoute(store.getDraft())).toBeNull();
    expect(store.getPersistedVendorModel('codex')).toBe('');
  });

  it('invalidates codex slot referencing deleted provider X even after switching local harness mid-deletion', async () => {
    const { store, remove, deleteCustomProvider, scope } = await setup();
    store.patchVendorPrefs('pi', { model: 'claude-sonnet-5', providerId: 'pi-source-y' });
    store.patchVendorPrefs('codex', { model: 'gpt-5.4', providerId: 'codex-source-x' });
    store.switchVendor('codex');
    let finish!: (result: { ok: true }) => void;
    remove.mockImplementation(() => new Promise(resolve => { finish = resolve; }));

    const deletion = deleteCustomProvider('codex-source-x', scope);
    store.switchVendor('pi');
    finish({ ok: true });
    await deletion;

    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.readAppDefaultModelRoute(store.getDraft())).toMatchObject({
      harness: 'pi', providerId: 'pi-source-y', model: 'claude-sonnet-5',
    });
    expect(store.getDraft().lastByVendor.pi.modelSelectionPending).toBeUndefined();
    expect(store.getDraft().lastByVendor.codex).toMatchObject({
      providerId: 'codex-source-x', modelSelectionPending: true,
    });
    store.switchVendor('codex');
    expect(store.readAppDefaultModelRoute(store.getDraft())).toBeNull();
    expect(store.getPersistedVendorModel('codex')).toBe('');
  });

  it('persists and cross-window syncs per-source sourcePinned when set_app_default_model targets an explicit source', async () => {
    const { store, scope } = await setup();
    secondWindow.__reloadForTest();
    secondWindow.setNewMakerDraftOwner(scope.dataOwnerId);
    store.patchDraft({
      modelGroup: { type: 'route', id: 'src:multi-pc' },
      sourcePinned: false,
    });
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(false);
    expect(secondWindow.isDraftSourcePinned(secondWindow.getDraft())).toBe(false);

    expect(store.applyAppDefaultModelSelection({
      requestId: 'pin-computer-a',
      expectedRoute: store.readAppDefaultModelRoute(store.getDraft()),
      expectedOverlay: { modelGroupId: 'src:multi-pc', pluginModel: null },
      route: {
        harness: 'claude',
        model: 'claude-sonnet-5',
        providerId: 'openai',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'computer-a',
      },
      deviceName: 'Computer A',
      ownerStamp: scope,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(true);
    expect(store.getDraft().sourcePinned).toBe(false);
    expect(store.getDraft().modelGroup).toBeNull();

    secondWindow.patchDraft({ workingDir: '/tmp/other-window-project' });
    expect(secondWindow.isDraftSourcePinned(secondWindow.getDraft())).toBe(true);
    expect(secondWindow.getDraft().remoteModelChoice?.deviceId).toBe('computer-a');

    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(true);
    expect(store.getDraft().sourcePinned).toBe(false);
    expect(store.getDraft().modelGroup).toBeNull();
    expect(store.getDraft().agentDeviceId).toBe('computer-a');

    store.patchDraft({ modelGroup: { type: 'route', id: 'src:multi-pc' }, sourcePinned: false });
    onStorage?.({ key: `${store.__STORAGE_KEY}:${scope.dataOwnerId}` } as StorageEvent);
    secondWindow.patchDraft({ workingDir: '/tmp/after-unpin' });
    expect(secondWindow.isDraftSourcePinned(secondWindow.getDraft())).toBe(false);
  });

  it.each([
    { remoteKind: 'remote-builtin', localInitiallyPinned: false },
    { remoteKind: 'remote-builtin', localInitiallyPinned: true },
    { remoteKind: 'remote-acp', localInitiallyPinned: false },
    { remoteKind: 'remote-acp', localInitiallyPinned: true },
  ] as const)(
    'restores local sourcePinned=$localInitiallyPinned after removing $remoteKind across reload',
    async ({ remoteKind, localInitiallyPinned }) => {
      const { store, scope } = await setup();
      store.patchVendorPrefs('codex', { model: 'gpt-5.4', providerId: 'local-codex' });
      store.switchVendor('codex');
      store.patchDraft({ sourcePinned: localInitiallyPinned });
      expect(store.isDraftSourcePinned(store.getDraft())).toBe(localInitiallyPinned);

      if (remoteKind === 'remote-builtin') {
        expect(store.applyAppDefaultModelSelection({
          requestId: `pin-remote-${String(localInitiallyPinned)}`,
          expectedRoute: store.readAppDefaultModelRoute(store.getDraft()),
          route: {
            harness: 'claude',
            model: 'claude-sonnet-5',
            providerId: 'remote-claude',
            effort: 'high',
            fastMode: false,
            agentDeviceId: 'computer-a',
          },
          deviceName: 'Computer A',
          ownerStamp: scope,
          expiresAt: Date.now() + 5000,
        })).toBe(true);
      } else {
        expect(store.applyAppDefaultModelSelection({
          requestId: `pin-acp-${String(localInitiallyPinned)}`,
          expectedRoute: store.readAppDefaultModelRoute(store.getDraft()),
          route: {
            harness: 'acp',
            model: 'acp-model-1',
            providerId: 'acp-plugin:demo:engine',
            effort: '',
            fastMode: false,
            agentDeviceId: 'computer-a',
          },
          ownerStamp: scope,
          expiresAt: Date.now() + 5000,
        })).toBe(true);
      }
      expect(store.isDraftSourcePinned(store.getDraft())).toBe(true);

      store.__reloadForTest();
      store.setNewMakerDraftOwner(scope.dataOwnerId);
      expect(store.isDraftSourcePinned(store.getDraft())).toBe(true);

      if (remoteKind === 'remote-builtin') {
        expect(store.clearUnavailableRemoteAgentDevice('computer-a')).toBe(true);
      } else {
        expect(store.clearUnavailableRemotePluginEngine({
          deviceId: 'computer-a',
          providerId: 'acp-plugin:demo:engine',
          modelId: 'acp-model-1',
        })).toBe(true);
      }
      expect(store.getDraft().vendor).toBe('codex');
      expect(store.isDraftSourcePinned(store.getDraft())).toBe(localInitiallyPinned);
      expect(store.getDraft().sourcePinned).toBe(localInitiallyPinned);
    },
  );

  it('preserves custom modelGroup across applyAppDefaultModelSelection, readAppDefaultModelRoute, and reload for ACP-first routes', async () => {
    const { store, scope } = await setup();
    const acpRoute = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false as const,
      modelGroup: 'acp-first',
    };
    expect(store.applyAppDefaultModelSelection({
      requestId: 'acp-group-1',
      expectedRoute: store.readAppDefaultModelRoute(store.getDraft()),
      route: acpRoute,
      ownerStamp: scope,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    expect(store.getDraft().modelGroup).toEqual({ type: 'route', id: 'acp-first' });
    expect(store.getDraft().pluginEngineSourcePinned).toBe(false);
    expect(store.readAppDefaultModelRoute(store.getDraft())).toEqual(acpRoute);

    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.getDraft().modelGroup).toEqual({ type: 'route', id: 'acp-first' });
    expect(store.getDraft().pluginEngineSourcePinned).toBe(false);
    expect(store.readAppDefaultModelRoute(store.getDraft())).toEqual(acpRoute);

    const standaloneAcp = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:agy:agy',
      model: 'gemini-3-pro',
      effort: 'high',
      fastMode: false as const,
    };
    expect(store.applyAppDefaultModelSelection({
      requestId: 'acp-standalone-2',
      expectedRoute: store.readAppDefaultModelRoute(store.getDraft()),
      expectedOverlay: { modelGroupId: 'acp-first', pluginModel: null },
      route: standaloneAcp,
      ownerStamp: scope,
      expiresAt: Date.now() + 5000,
    })).toBe(true);
    expect(store.getDraft().modelGroup).toBeNull();
    expect(store.getDraft().pluginEngineSourcePinned).toBe(true);
    expect(store.readAppDefaultModelRoute(store.getDraft())).toEqual(standaloneAcp);
  });

  it('preserves legacy root sourcePinned on upgrade while respecting explicit false in the new format', async () => {
    const { store, scope } = await setup();
    const key = `${store.__STORAGE_KEY}:${scope.dataOwnerId}`;
    memStorage.setItem(key, JSON.stringify({
      vendor: 'pi',
      sourcePinned: true,
      remoteModelChoice: {
        deviceId: 'computer-a',
        deviceName: 'Computer A',
        vendor: 'pi',
        model: 'test-shared-model',
        providerId: 'test-source-a',
        effort: 'high',
        fastMode: false,
      },
    }));
    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.getDraft().agentDeviceId).toBe('computer-a');
    expect(store.getDraft().remoteModelChoice?.sourcePinned).toBe(true);
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(true);

    memStorage.setItem(key, JSON.stringify({
      vendor: 'pi',
      sourcePinned: true,
      remoteModelChoice: {
        deviceId: 'computer-a',
        deviceName: 'Computer A',
        vendor: 'pi',
        model: 'test-shared-model',
        providerId: 'test-source-a',
        effort: 'high',
        fastMode: false,
        sourcePinned: false,
      },
    }));
    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.getDraft().remoteModelChoice?.sourcePinned).toBe(false);
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(false);
  });
});

describe('newMakerDraft agent computer', () => {
  it('preserves a local share while another window edits a remote project', async () => {
    const local = await loadModule();
    const remote = await openSecondWindow();
    remote.patchDraft({ deviceLinkDeviceId: 'office', workingDir: '/first' });
    local.patchDraft({ agentDeviceId: 'share:selected', remoteModelChoice: {
      deviceId: 'share:selected', vendor: 'cc', model: 'chosen', providerId: 'source', effort: 'high', fastMode: false,
    } });
    remote.patchDraft({ deviceLinkDeviceId: 'office', workingDir: '/second' });
    expect(remote.getDraft()).toMatchObject({ deviceLinkDeviceId: 'office', agentDeviceId: null });
    expect((await reloadModule()).getDraft()).toMatchObject({ deviceLinkDeviceId: null, agentDeviceId: 'share:selected' });
  });
  it('keeps the latest shared provider when another window changes the project', async () => {
    const store = await loadModule();
    const selectShare = (deviceId: string) => store.patchDraft({
      agentDeviceId: deviceId, remoteModelChoice: {
        deviceId, vendor: 'cc', model: 'chosen', providerId: 'source', effort: 'high', fastMode: false,
      },
    });
    selectShare('share:first');
    const stale = await openSecondWindow();
    selectShare('share:second');
    stale.patchDraft({ workingDir: '/project' });
    expect((await reloadModule()).getDraft()).toMatchObject({
      workingDir: '/project', agentDeviceId: 'share:second', remoteModelChoice: { deviceId: 'share:second' },
    });
  });
  it('keeps the agent computer across local folder changes and clears it for remote tasks', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ agentDeviceId: ' dev-b ', agentDeviceName: 'Office Mac' });
    expect(getDraft().agentDeviceId).toBe('dev-b');
    patchDraft({ workingDir: '/local/proj' });
    expect(getDraft()).toMatchObject({ agentDeviceId: 'dev-b', agentDeviceName: 'Office Mac', workingDir: '/local/proj' });
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: null });
    expect(getDraft()).toMatchObject({ agentDeviceId: null, agentDeviceName: null });
    patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null, workingDir: null });
    patchDraft({ agentDeviceId: 'dev-b', agentDeviceName: 'Office Mac' });
    patchDraft({ workingDir: '/remote/proj', remoteHostId: 'ssh-1' });
    expect(getDraft()).toMatchObject({ agentDeviceId: null, remoteHostId: 'ssh-1' });
  });

  it('keeps the agent computer for a task on a controlled computer until that computer changes', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: null });
    patchDraft({ agentDeviceId: 'dev-c', agentDeviceName: 'Office Mac' });
    expect(getDraft()).toMatchObject({ deviceLinkDeviceId: 'dev-a', agentDeviceId: 'dev-c' });
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: '/a/proj' });
    expect(getDraft()).toMatchObject({ agentDeviceId: 'dev-c', agentDeviceName: 'Office Mac' });
    patchDraft({ deviceLinkDeviceId: 'dev-d', deviceLinkDeviceName: 'Lab', workingDir: null });
    expect(getDraft()).toMatchObject({ agentDeviceId: null, agentDeviceName: null });
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: null });
    patchDraft({ agentDeviceId: 'dev-c', agentDeviceName: 'Office Mac' });
    patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null, workingDir: null });
    expect(getDraft()).toMatchObject({ agentDeviceId: null, agentDeviceName: null });
  });

  it('never lets the agent computer be the computer the task is on', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: null });
    patchDraft({ agentDeviceId: 'dev-a', agentDeviceName: 'Studio' });
    expect(getDraft()).toMatchObject({ deviceLinkDeviceId: 'dev-a', agentDeviceId: null, agentDeviceName: null });
  });

  it('does not restore the agent computer after a restart', async () => {
    let mod = await loadModule();
    mod.patchDraft({ workingDir: '/local/proj', agentDeviceId: 'dev-b', agentDeviceName: 'Office Mac' });
    mod = await reloadModule();
    expect(mod.getDraft()).toMatchObject({ workingDir: '/local/proj', agentDeviceId: null, agentDeviceName: null });
  });
});

it('persists the default, carries explicit permissions across harnesses, isolates owners and restores auto', async () => {
  const m = await loadModule();
  m.setNewMakerDraftOwner('permission-owner');
  m.setNewChatDefaultPermissionMode('bypassPermissions');
  expect(m.getDraft().lastByVendor.cc.permissionMode).toBe('bypassPermissions');
  expect(m.getDraft().lastByVendor.pi.permissionMode).toBe('bypassPermissions');
  expect(m.getDraftPermissionPreference(m.getDraft())).toBe('bypassPermissions');
  m.setNewMakerDraftOwner('another-owner');
  expect(m.getDraft().lastByVendor.pi.permissionMode).toBe('auto');
  m.setNewMakerDraftOwner('permission-owner');
  expect(m.getDraft().newChatDefaultPermissionMode).toBe('bypassPermissions');
  m.setNewChatDefaultPermissionMode(null);
  expect(m.getDraft().lastByVendor.pi.permissionMode).toBe('auto');
  m.patchVendorPrefs('cc', { permissionMode: 'acceptEdits' });
  m.setNewChatDefaultPermissionMode('bypassPermissions');
  expect(m.getDraft().permissionMode).toBe('acceptEdits');
  expect(m.getDraft().lastByVendor.cc.permissionMode).toBe('acceptEdits');
  expect(m.getDraft().lastByVendor.pi.permissionMode).toBe('ask');
  m.setNewMakerDraftOwner('another-owner');
  m.setNewMakerDraftOwner('permission-owner');
  expect(m.getDraft().newChatDefaultPermissionMode).toBe('bypassPermissions');
  expect(m.getDraft().permissionMode).toBe('acceptEdits');
  expect(m.getDraftPermissionPreference(m.getDraft())).toBe('bypassPermissions');
  m.setNewChatDefaultPermissionMode(null);
  expect(m.getDraft().newChatDefaultPermissionMode).toBeNull();
  expect(m.getDraftPermissionPreference(m.getDraft())).toBe('acceptEdits');
  expect(m.getDraft().lastByVendor.cc.permissionMode).toBe('acceptEdits');
});

it('persists the new-buddy default permission per owner and restores auto', async () => {
  const m = await loadModule();
  m.setNewMakerDraftOwner('bot-permission-owner');
  expect(m.getNewBotDefaultPermissionPreference(m.getDraft())).toBe('auto');
  m.setNewBotDefaultPermissionMode('bypassPermissions');
  expect(m.getDraft().newBotDefaultPermissionMode).toBe('bypassPermissions');
  expect(m.getNewBotDefaultPermissionPreference(m.getDraft())).toBe('bypassPermissions');
  m.setNewMakerDraftOwner('another-bot-owner');
  expect(m.getDraft().newBotDefaultPermissionMode).toBeNull();
  m.setNewMakerDraftOwner('bot-permission-owner');
  expect(m.getDraft().newBotDefaultPermissionMode).toBe('bypassPermissions');
  m.patchDraft({ newBotDefaultPermissionMode: 'auto' });
  expect(m.getDraft().newBotDefaultPermissionMode).toBe('bypassPermissions');
  m.setNewBotDefaultPermissionMode('auto');
  expect(m.getDraft().newBotDefaultPermissionMode).toBeNull();
  expect(m.getNewBotDefaultPermissionPreference(m.getDraft())).toBe('auto');
  const reloaded = await reloadModule();
  expect(reloaded.getDraft().newBotDefaultPermissionMode).toBeNull();
});

describe('unified new-task permission across harnesses and plugin engines', () => {
  it('carries the last selected permission across built-in vendors, plugin engines and reload', async () => {
    const m1 = await loadModule();
    m1.setDraftPermissionMode('bypassPermissions');
    expect(m1.getDraft().permissionMode).toBe('bypassPermissions');
    expect(m1.getDraft().lastByVendor.cc.permissionMode).toBe('bypassPermissions');
    expect(m1.getDraft().lastByVendor.codex.permissionMode).toBe('bypassPermissions');
    expect(m1.getDraft().lastByVendor.pi.permissionMode).toBe('bypassPermissions');
    expect(m1.applyPluginEngineDraftRoute({ providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon' })).toBe(true);
    expect(m1.getDraft().pluginEngine?.permissionMode).toBe('bypassPermissions');

    m1.setDraftPermissionMode('default');
    expect(m1.getDraft().permissionMode).toBe('default');
    expect(m1.getDraft().pluginEngine?.permissionMode).toBe('default');
    expect(m1.getDraft().lastByVendor.cc.permissionMode).toBe('ask');
    expect(m1.getDraft().lastByVendor.codex.permissionMode).toBe('ask');

    const m2 = await reloadModule();
    expect(m2.getDraft().permissionMode).toBe('default');
    expect(m2.getDraft().lastByVendor.cc.permissionMode).toBe('ask');
  });

  it('preserves un-clamped mode intent across harnesses that do not support it', async () => {
    const m = await loadModule();
    m.setDraftPermissionMode('acceptEdits');
    expect(m.resolveBuiltinVendorPermissionMode('cc', m.getDraftPermissionPreference(m.getDraft()))).toBe('acceptEdits');
    expect(m.resolveBuiltinVendorPermissionMode('codex', m.getDraftPermissionPreference(m.getDraft()))).toBe('ask');
    expect(m.getDraft().permissionMode).toBe('acceptEdits');
  });

  it('syncs pluginEngine.permissionMode when another window tightens root permissionMode', async () => {
    const winA = await loadModule();
    winA.setDraftPermissionMode('bypassPermissions');
    expect(winA.applyPluginEngineDraftRoute({ providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon' })).toBe(true);
    expect(winA.getDraft().pluginEngine?.permissionMode).toBe('bypassPermissions');

    secondWindow.__reloadForTest();
    secondWindow.setDraftPermissionMode('ask');
    const updatedPayload = memStorage.getItem(winA.__STORAGE_KEY);
    onStorage?.({
      key: winA.__STORAGE_KEY,
      newValue: updatedPayload,
      storageArea: memStorage,
    } as unknown as StorageEvent);

    expect(winA.getDraft().permissionMode).toBe('ask');
    expect(winA.getDraft().pluginEngine?.permissionMode).toBe('ask');

    const stored = JSON.parse(updatedPayload!);
    const inconsistentPayload = JSON.stringify({
      ...stored,
      permissionMode: 'ask',
      pluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', permissionMode: 'bypassPermissions' },
    });
    memStorage.setItem(winA.__STORAGE_KEY, inconsistentPayload);
    const reloaded = await reloadModule();
    expect(reloaded.getDraft().permissionMode).toBe('ask');
    expect(reloaded.getDraft().pluginEngine?.permissionMode).toBe('ask');
  });
});

describe('remote engine is a window-local choice', () => {
  function followRemote() {
    draftStore.switchVendor('pi');
    const next = engineFollow.nextRemoteDraftEngine({
      ownerId: null, deviceId: 'remote', currentVendor: 'pi',
      defaultsReady: true, selectedAgentKind: 'claude-code',
    });
    expect(next).toBe('cc');
    draftStore.switchVendor(next!, { remoteFollow: true });
  }
  it('keeps the local engine on disk and in preference sync through unrelated writes and restart', () => {
    followRemote();
    draftStore.patchDraft({ extraDirs: ['/extra'] });
    expect(draftStore.getDraft().vendor).toBe('cc');
    expect(draftStore.getDraftForPreferenceSync().vendor).toBe('pi');
    draftStore.__reloadForTest();
    expect(draftStore.getDraft().vendor).toBe('pi');
  });
  it('remembers a controller choice while this window is following another computer', () => {
    followRemote();
    draftStore.patchVendorPrefs('codex', { model: 'chosen' }, { selectVendor: true });
    expect(draftStore.getDraft().vendor).toBe('cc');
    expect(draftStore.getDraftForPreferenceSync().vendor).toBe('codex');
    expect(engineFollow.nextRemoteDraftEngine({
      ownerId: null, deviceId: null, currentVendor: 'cc',
      defaultsReady: false, selectedAgentKind: undefined,
    })).toBe('codex');
  });
  it('keeps a manual engine change on the remote computer out of the local draft', () => {
    followRemote();
    draftStore.switchVendor('codex', { userSelected: true });
    draftStore.patchDraft({ extraDirs: ['/extra'] });
    expect(draftStore.getDraft().vendor).toBe('codex');
    expect(draftStore.getDraftForPreferenceSync().vendor).toBe('pi');
    expect(engineFollow.nextRemoteDraftEngine({
      ownerId: null, deviceId: null, currentVendor: 'codex',
      defaultsReady: false, selectedAgentKind: undefined,
    })).toBe('pi');
    draftStore.__reloadForTest();
    expect(draftStore.getDraft().vendor).toBe('pi');
  });
});

describe('applyLocalBuiltinDraftRoute', () => {
  it('leaves the remote computer and selects the local source even while its engine is being followed', () => {
    draftStore.patchDraft({
      deviceLinkDeviceId: 'desk-9',
      deviceLinkDeviceName: 'Lab Mac',
      workingDir: '/remote/repo',
      agentDeviceId: 'desk-2',
      agentDeviceName: 'Office Mac',
    });
    engineFollow.nextRemoteDraftEngine({
      ownerId: null, deviceId: 'desk-9', currentVendor: draftStore.getDraft().vendor,
      defaultsReady: false, selectedAgentKind: undefined,
    });

    draftStore.applyLocalBuiltinDraftRoute('codex', { model: 'gpt-6.2-sol', providerId: 'openai' });

    const draft = draftStore.getDraft();
    expect(draft).toMatchObject({
      vendor: 'codex',
      deviceLinkDeviceId: null,
      deviceLinkDeviceName: null,
      workingDir: null,
      agentDeviceId: null,
      agentDeviceName: null,
    });
    expect(draft.lastByVendor.codex).toMatchObject({ model: 'gpt-6.2-sol', providerId: 'openai' });
    expect(draftStore.isDraftSourcePinned(draft)).toBe(true);
    expect(draftStore.consumePendingLocalPluginEngineNavigation()).toBe(true);
    draftStore.__reloadForTest();
    expect(draftStore.getDraft().vendor).toBe('codex');
  });
});

describe('applyPluginEngineDraftRoute', () => {
  it('selects draft.pluginEngine, routes off remote/SSH locations, leaves cc prefs untouched, and clears mutually exclusive selections', () => {
    draftStore.patchVendorPrefs('cc', { model: 'claude-opus-5', providerId: 'anthropic', effort: 'high' });
    draftStore.patchDraft({
      vendor: 'orca',
      deviceLinkDeviceId: 'desk-9',
      deviceLinkDeviceName: 'Lab Mac',
      remoteHostId: 'ssh-prod',
      workingDir: '/remote/repo',
      explicitNoProject: true,
      pluginEngine: { providerId: 'acp-plugin:old:eng', modelId: 'default', permissionMode: 'acceptEdits' },
      pluginModel: { pluginId: 'g1', modelId: 'm1' },
      modelGroup: { type: 'route', id: 'grp-1' },
      sourcePinned: false,
      agentDeviceId: 'desk-2',
      agentDeviceName: 'Office Mac',
    });

    expect(draftStore.applyPluginEngineDraftRoute({
      providerId: 'acp-plugin:dsh:dsh',
      modelId: 'default',
    })).toBe(true);

    const draft = draftStore.getDraft();
    expect(draft.vendor).toBe('cc');
    expect(draft.deviceLinkDeviceId).toBeNull();
    expect(draft.deviceLinkDeviceName).toBeNull();
    expect(draft.remoteHostId).toBeNull();
    expect(draft.workingDir).toBeNull();
    expect(draft.explicitNoProject).toBe(false);
    expect(draft.pluginEngine).toEqual({
      providerId: 'acp-plugin:dsh:dsh',
      modelId: 'default',
      permissionMode: 'acceptEdits',
    });
    expect(draft.pluginModel).toBeNull();
    expect(draft.modelGroup).toBeNull();
    expect(draftStore.isDraftSourcePinned(draft)).toBe(true);
    expect(draft.pluginEngineSourcePinned).toBe(true);
    expect(draft.sourcePinned).toBe(false);
    expect(draft.agentDeviceId).toBeNull();
    expect(draft.agentDeviceName).toBeNull();
    expect(draft.lastByVendor.cc).toMatchObject({
      model: 'claude-opus-5',
      providerId: 'anthropic',
      effort: 'high',
    });
    expect(draftStore.consumePendingLocalPluginEngineNavigation()).toBe(true);
    expect(draftStore.consumePendingLocalPluginEngineNavigation()).toBe(false);
    expect(draftStore.applyPluginEngineDraftRoute({ providerId: 'anthropic', modelId: 'claude-opus-5' })).toBe(false);
  });

  it('keeps remote worktree settings separate from local paths and other devices', async () => {
    const { remoteWorktreeProjectKey } = await import('@cindy/maker-shared/worktree-paths');
    const store = await loadModule();
    const key = remoteWorktreeProjectKey('device-a', '/project/')!;
    store.setWorktreePreference(false);
    store.setProjectWorktreePreference(key, true, 'on-demand');
    const reloaded = await reloadModule();
    const mode = (key: string | null) => reloaded.resolveProjectWorktreeMode(reloaded.getDraft(), key);
    expect(mode(remoteWorktreeProjectKey('device-a', '/project'))).toBe('on-demand');
    expect(mode(remoteWorktreeProjectKey('device-b', '/project'))).toBe('main');
    expect(mode('/project')).toBe('main');
    expect(reloaded.getDraft().worktreeEnabled).toBe(false);
  });

  it.each(['main', 'immediate', 'on-demand'] as const)('restores the latest global %s mode for just one project', async globalMode => {
    const store = await loadModule();
    store.setProjectWorktreePreference('C:\\Work\\App\\', true, 'on-demand');
    store.setProjectWorktreePreference('/second', false);
    const other = await openSecondWindow();
    other.setWorktreePreference(globalMode !== 'main', globalMode);
    other.setProjectWorktreePreference('/third', true, 'on-demand');
    store.resetProjectWorktreePreference('c:/work/app');
    const draft = store.getDraft();
    expect(draft.worktreeEnabledByProject).toEqual({ '/second': false, '/third': true });
    expect(draft.worktreeOnDemandByProject).toEqual({ '/third': true });
    expect(store.resolveProjectWorktreeMode(draft, 'C:/Work/App')).toBe(globalMode);
    const reloaded = await reloadModule();
    expect(reloaded.resolveProjectWorktreeMode(reloaded.getDraft(), 'C:/Work/App')).toBe(globalMode);
    expect(reloaded.resolveProjectWorktreeMode(reloaded.getDraft(), '/second')).toBe('main');
    expect(reloaded.resolveProjectWorktreeMode(reloaded.getDraft(), '/third')).toBe('on-demand');
    reloaded.setWorktreePreference(globalMode === 'main', 'immediate');
    expect(reloaded.resolveProjectWorktreeMode(reloaded.getDraft(), 'C:/Work/App')).toBe(globalMode === 'main' ? 'immediate' : 'main');
  });

  it('follows changes from another window only after the project override is removed', async () => {
    const store = await loadModule();
    store.setProjectWorktreePreference('/repo', false);
    const other = await openSecondWindow();
    const sync = () => onStorage?.({ key: store.__STORAGE_KEY, newValue: memStorage.getItem(store.__STORAGE_KEY) } as StorageEvent);
    other.setWorktreePreference(true, 'immediate');
    sync();
    expect(store.resolveProjectWorktreeMode(store.getDraft(), '/repo')).toBe('main');
    other.resetProjectWorktreePreference('/repo/');
    sync();
    expect(store.resolveProjectWorktreeMode(store.getDraft(), '/repo')).toBe('immediate');
    other.setWorktreePreference(true, 'on-demand');
    sync();
    expect(store.resolveProjectWorktreeMode(store.getDraft(), '/repo')).toBe('on-demand');
  });

  it('defaults to on-demand and preserves explicit on/off and per-project modes across reload', async () => {
    const store = await loadModule();
    const mode = (key: string) => store.resolveProjectWorktreeMode(store.getDraft(), key);
    expect(mode('/repo/new')).toBe('on-demand');
    store.setProjectWorktreePreference('/repo/a', true);
    store.setProjectWorktreePreference('/repo/b', false);
    store.setProjectWorktreePreference('/repo/c', true, 'on-demand');
    store.setWorktreePreference(false);
    expect(mode('/repo/a')).toBe('immediate');
    expect(mode('/repo/b')).toBe('main');
    expect(mode('/repo/new')).toBe('main');
    const reloaded = await reloadModule();
    expect(reloaded.resolveProjectWorktreeMode(reloaded.getDraft(), '/repo/c/')).toBe('on-demand');
    reloaded.setProjectWorktreePreference('/repo/c', true, 'immediate');
    expect(reloaded.resolveProjectWorktreeMode(reloaded.getDraft(), '/repo/c/')).toBe('immediate');
  });

  it('scopes worktree choices to the selected directory even when Git reports an ancestor', async () => {
    const store = await loadModule();
    const target = (dir: string, repo: string, device?: string) =>
      store.resolveDraftWorktreeTarget(store.getDraft(), dir, repo, device);
    const workspace = '/xd/src/search-workspace';
    store.setProjectWorktreePreference('/xd', true, 'on-demand');
    expect(target(workspace, '/xd')).toEqual({ projectKey: workspace, mode: 'main' });
    expect(target('/xd/packages/ui', '/xd').mode).toBe('main');
    expect(target(workspace + '/api', workspace + '/api').mode).toBe('on-demand');
    expect(target('/xd/', '/xd').mode).toBe('on-demand');
    expect(target('C:\\Repo\\', 'c:/repo').mode).toBe('on-demand');
    expect(target('/XD', '/xd').mode).toBe('main');
    store.setProjectWorktreePreference(workspace, true, 'immediate');
    expect(target(workspace, '/xd').mode).toBe('immediate');
    expect(target('/xd', '/xd').mode).toBe('on-demand');
    expect(target(workspace, '/xd', 'device-a').mode).toBe('main');
    expect(target(workspace, workspace, 'device-a').mode).toBeUndefined();
    const key = target(workspace, '/xd', 'device-a').projectKey!;
    store.setProjectWorktreePreference(key, true, 'on-demand');
    expect(target(workspace, '/xd', 'device-a').mode).toBe('on-demand');
    expect(target(workspace, '/xd', 'device-b').mode).toBe('main');
  });

  it('按项目独立记忆 worktree 开关，未设过的项目回退全局默认，支持重启恢复与跨窗口同步', async () => {
    const store = await loadModule();
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/alpha')).toBe(false);

    store.setProjectWorktreePreference('/repo/alpha/', true);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/alpha')).toBe(true);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/beta')).toBe(false);

    store.setWorktreePreference(true);
    store.setProjectWorktreePreference('/repo/beta', false);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/beta')).toBe(false);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/gamma')).toBe(true);

    const reloaded = await reloadModule();
    expect(reloaded.resolveProjectWorktreeEnabled(reloaded.getDraft(), '/repo/alpha')).toBe(true);
    expect(reloaded.resolveProjectWorktreeEnabled(reloaded.getDraft(), '/repo/beta')).toBe(false);

    const win2 = await openSecondWindow();
    win2.setProjectWorktreePreference('/repo/alpha', false);
    const raw = memStorage.getItem(store.__STORAGE_KEY);
    onStorage?.({ key: store.__STORAGE_KEY, newValue: raw } as StorageEvent);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/alpha')).toBe(false);

    store.setProjectWorktreePreference('C:\\Work\\MyRepo\\', true);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), 'c:/work/myrepo')).toBe(true);
  });
});

describe('cross-window tuple sync for exclusive model selections', () => {
  it('keeps pluginEngine, modelGroup, pluginModel, and sourcePinned atomic across windows without spurious churn', async () => {
    const winA = await loadModule();
    winA.patchDraft({
      modelGroup: { type: 'route', id: 'src:anthropic-fable' },
      pluginEngine: null,
      pluginModel: null,
      sourcePinned: false,
    });

    secondWindow.__reloadForTest();
    secondWindow.patchDraft({
      pluginEngine: {
        providerId: 'acp-plugin:agy:agy',
        modelId: 'gemini-4-neon',
        permissionMode: 'ask',
        effort: 'high',
      },
      modelGroup: null,
      pluginModel: null,
      sourcePinned: true,
    });

    winA.patchDraft({ workingDir: '/tmp/proj-a' });
    expect(winA.getDraft().workingDir).toBe('/tmp/proj-a');
    expect(winA.getDraft().pluginEngine).toEqual({
      providerId: 'acp-plugin:agy:agy',
      modelId: 'gemini-4-neon',
      permissionMode: 'ask',
      effort: 'high',
    });
    expect(winA.getDraft().modelGroup).toBeNull();
    expect(winA.getDraft().pluginEngineSourcePinned).toBe(true);
    expect(winA.isDraftSourcePinned(winA.getDraft())).toBe(true);
    expect(winA.getDraft().sourcePinned).toBe(false);

    const listener = vi.fn();
    const unsub = winA.subscribeDraft(listener);
    winA.rebaseDraftFromStorage();
    expect(listener).not.toHaveBeenCalled();
    unsub();

    secondWindow.patchDraft({
      modelGroup: { type: 'route', id: 'src:agy-neon' },
      sourcePinned: false,
    });
    const updatedPayload = memStorage.getItem(winA.__STORAGE_KEY);
    onStorage?.({
      key: winA.__STORAGE_KEY,
      newValue: updatedPayload,
      storageArea: memStorage,
    } as unknown as StorageEvent);

    expect(winA.getDraft().pluginEngine).toEqual({
      providerId: 'acp-plugin:agy:agy',
      modelId: 'gemini-4-neon',
      permissionMode: 'ask',
      effort: 'high',
    });
    expect(winA.getDraft().modelGroup).toEqual({ type: 'route', id: 'src:agy-neon' });
    expect(winA.getDraft().pluginEngineSourcePinned).toBe(false);
    expect(winA.isDraftSourcePinned(winA.getDraft())).toBe(false);

    secondWindow.patchDraft({
      pluginModel: { pluginId: 'router-plugin', modelId: 'auto' },
      pluginEngine: null,
      modelGroup: null,
      sourcePinned: false,
    });
    winA.patchDraft({ workingDir: '/tmp/proj-b' });
    expect(winA.getDraft().pluginModel).toEqual({ pluginId: 'router-plugin', modelId: 'auto' });
    expect(winA.getDraft().pluginEngine).toBeNull();
    expect(winA.getDraft().modelGroup).toBeNull();

    winA.patchDraft({ pluginModel: null, modelGroup: null, pluginEngine: null, sourcePinned: true });
    secondWindow.__reloadForTest();
    secondWindow.patchDraft({
      pluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon', effort: 'high' },
      modelGroup: null,
      sourcePinned: false,
    });
    winA.patchDraft({ pluginModel: null, modelGroup: null, pluginEngine: null, sourcePinned: true });
    winA.switchVendor('codex', { userSelected: true });
    expect(winA.getDraft().vendor).toBe('codex');
    expect(winA.getDraft().pluginEngine).toBeNull();
    expect(winA.getDraft().modelGroup).toBeNull();
    expect(winA.getDraft().sourcePinned).toBe(true);
  });

  it('updates ACP effort from a single storage read without re-reading and overwriting another window’s pinned computer', async () => {
    const winA = await loadModule();
    const providerId = 'acp-plugin:agy:agy';
    const modelId = 'gemini-4-neon';
    const routeId = 'src:agy-neon';

    winA.patchDraft({
      pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
      modelGroup: { type: 'route', id: routeId },
      sourcePinned: false,
    });
    secondWindow.__reloadForTest();
    secondWindow.setWorktreePreference(true);

    const originalGetItem = memStorage.getItem.bind(memStorage);
    const originalSetItem = memStorage.setItem.bind(memStorage);
    const events: string[] = [];
    let getItemCount = 0;
    let secondReadInjected = false;
    let intercepting = true;
    const unsub = winA.subscribeDraft(() => {
      if (intercepting) events.push('emit');
    });
    memStorage.getItem = (key: string) => {
      if (intercepting && key === winA.__STORAGE_KEY) {
        getItemCount += 1;
        events.push(`getItem:${getItemCount}`);
        if (getItemCount === 2) {
          secondReadInjected = true;
          intercepting = false;
          secondWindow.__reloadForTest();
          secondWindow.patchDraft({
            pluginEngine: { providerId, deviceId: 'computer-b', modelId, effort: 'low' },
            modelGroup: null,
            sourcePinned: true,
          });
          intercepting = true;
        }
      }
      return originalGetItem(key);
    };
    memStorage.setItem = (key: string, value: string) => {
      if (intercepting && key === winA.__STORAGE_KEY) {
        events.push('setItem');
      }
      return originalSetItem(key, value);
    };

    try {
      const updated = winA.updatePluginEngineEffortIfCurrent(
        { providerId, deviceId: 'computer-a', modelId, effort: 'high' },
        { modelGroupId: routeId, modelGroupDeviceId: null, sourcePinned: false },
      );
      expect(updated).toBe(true);
      expect(getItemCount).toBe(1);
      expect(secondReadInjected).toBe(false);
      expect(events).toEqual(['getItem:1', 'setItem', 'emit']);

      intercepting = false;
      secondWindow.__reloadForTest();
      const persistedSynced = secondWindow.getDraft();
      expect(persistedSynced.pluginEngine).toMatchObject({
        providerId,
        deviceId: 'computer-a',
        modelId,
        effort: 'high',
      });
      expect(persistedSynced.modelGroup).toEqual({ type: 'route', id: routeId });
      expect(persistedSynced.pluginEngineSourcePinned).toBe(false);
      expect(persistedSynced.worktreeEnabled).toBe(true);

      secondWindow.patchDraft({
        pluginEngine: { providerId, deviceId: 'computer-b', modelId, effort: 'low' },
        modelGroup: null,
        sourcePinned: true,
      });
      events.length = 0;
      getItemCount = 0;
      intercepting = true;
      const rejected = winA.updatePluginEngineEffortIfCurrent(
        { providerId, deviceId: 'computer-a', modelId, effort: 'xhigh' },
        { modelGroupId: routeId, modelGroupDeviceId: null, sourcePinned: false },
      );
      expect(rejected).toBe(false);
      expect(getItemCount).toBe(1);
      expect(events).toEqual(['getItem:1', 'emit']);

      intercepting = false;
      secondWindow.__reloadForTest();
      const persistedPinnedB = secondWindow.getDraft();
      expect(persistedPinnedB.pluginEngine).toMatchObject({
        providerId,
        deviceId: 'computer-b',
        modelId,
        effort: 'low',
      });
      expect(persistedPinnedB.modelGroup).toBeNull();
      expect(persistedPinnedB.pluginEngineSourcePinned).toBe(true);
      expect(secondWindow.isDraftSourcePinned(persistedPinnedB)).toBe(true);
    } finally {
      intercepting = false;
      unsub();
      memStorage.getItem = originalGetItem;
      memStorage.setItem = originalSetItem;
    }
  });

  it('preserves another window’s per-project worktreeEnabledByProject across single-snapshot conditional writes', async () => {
    const winA = await loadModule();
    const providerId = 'acp-plugin:agy:agy';
    const modelId = 'gemini-4-neon';

    winA.patchVendorPrefs('codex', { model: 'gpt-5.4', providerId: 'openai', effort: 'high' });
    winA.switchVendor('codex');
    winA.patchDraft({
      pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
      modelGroup: null,
      sourcePinned: true,
    });
    secondWindow.__reloadForTest();
    secondWindow.setProjectWorktreePreference('/repo/alpha', true);

    expect(
      winA.updatePluginEngineEffortIfCurrent(
        { providerId, deviceId: 'computer-a', modelId, effort: 'high' },
        { modelGroupId: null, modelGroupDeviceId: null, sourcePinned: true },
      ),
    ).toBe(true);
    expect(winA.resolveProjectWorktreeEnabled(winA.getDraft(), '/repo/alpha')).toBe(true);
    secondWindow.__reloadForTest();
    expect(secondWindow.getDraft().pluginEngine?.effort).toBe('high');
    expect(secondWindow.getDraft().worktreeEnabledByProject).toEqual({ '/repo/alpha': true });
    expect(secondWindow.resolveProjectWorktreeEnabled(secondWindow.getDraft(), '/repo/alpha')).toBe(true);

    secondWindow.setProjectWorktreePreference('/repo/alpha', false);
    secondWindow.setProjectWorktreePreference('/repo/beta', true);

    expect(
      winA.clearUnavailableRemotePluginEngine({
        deviceId: 'computer-a',
        providerId,
        modelId,
      }),
    ).toBe(true);
    expect(winA.getDraft().pluginEngine).toBeNull();
    expect(winA.getDraft().vendor).toBe('codex');
    expect(winA.getDraft().worktreeEnabledByProject).toEqual({
      '/repo/alpha': false,
      '/repo/beta': true,
    });
    secondWindow.__reloadForTest();
    expect(secondWindow.getDraft().pluginEngine).toBeNull();
    expect(secondWindow.getDraft().worktreeEnabledByProject).toEqual({
      '/repo/alpha': false,
      '/repo/beta': true,
    });

    winA.patchDraft({
      agentDeviceId: 'computer-b',
      agentDeviceName: 'Computer B',
      remoteModelChoice: {
        deviceId: 'computer-b',
        deviceName: 'Computer B',
        vendor: 'cc',
        model: 'claude-sonnet-5',
        providerId: 'remote-claude',
        effort: 'high',
        fastMode: false,
        sourcePinned: true,
      },
    });
    secondWindow.__reloadForTest();
    secondWindow.setProjectWorktreePreference('/repo/gamma', true);

    expect(winA.clearUnavailableRemoteAgentDevice('computer-b')).toBe(true);
    expect(winA.getDraft().agentDeviceId).toBeNull();
    expect(winA.getDraft().remoteModelChoice).toBeUndefined();
    expect(winA.getDraft().vendor).toBe('codex');
    expect(winA.getDraft().worktreeEnabledByProject).toEqual({
      '/repo/alpha': false,
      '/repo/beta': true,
      '/repo/gamma': true,
    });
    secondWindow.__reloadForTest();
    expect(secondWindow.getDraft().agentDeviceId).toBeNull();
    expect(secondWindow.getDraft().worktreeEnabledByProject).toEqual({
      '/repo/alpha': false,
      '/repo/beta': true,
      '/repo/gamma': true,
    });

    winA.patchDraft({
      pluginEngine: { providerId, deviceId: 'computer-a', modelId, effort: 'medium' },
      modelGroup: null,
      sourcePinned: true,
    });
    const storedBeforeReset = JSON.parse(memStorage.getItem(winA.__STORAGE_KEY) ?? '{}');
    memStorage.setItem(
      winA.__STORAGE_KEY,
      JSON.stringify({ ...storedBeforeReset, worktreeEnabledByProject: {} }),
    );
    expect(
      winA.updatePluginEngineEffortIfCurrent(
        { providerId, deviceId: 'computer-a', modelId, effort: 'low' },
        { modelGroupId: null, modelGroupDeviceId: null, sourcePinned: true },
      ),
    ).toBe(true);
    expect(winA.getDraft().worktreeEnabledByProject).toEqual({});
    secondWindow.__reloadForTest();
    expect(secondWindow.getDraft().worktreeEnabledByProject).toEqual({});
  });

  it('applies and clears remote custom model group preferences while preserving window-local task targets', async () => {
    const store = await loadModule();
    store.__resetForTest();
    store.patchVendorPrefs('codex', { model: 'gpt-5.4', providerId: 'openai', effort: 'high' });
    store.switchVendor('codex', { userSelected: true });
    store.patchDraft({
      deviceLinkDeviceId: 'other-pc',
      deviceLinkDeviceName: 'Other PC',
      pluginModel: { pluginId: 'p1', modelId: 'm1' },
      pluginEngine: { providerId: 'acp-plugin:acme:engine', modelId: 'gemini-3-pro', effort: 'high' },
      sourcePinned: true,
    });

    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'auto:openai' })).toBe(false);
    expect(
      store.applyRemoteDraftModelGroupPreference({
        type: 'route',
        id: 'src:merged:opus',
        deviceId: 'other-pc',
      } as { type: 'route'; id: string }),
    ).toBe(false);
    expect(store.getDraft().modelGroup).toBeNull();

    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'src:merged:opus' })).toBe(true);
    expect(store.getDraft()).toMatchObject({
      modelGroup: { type: 'route', id: 'src:merged:opus' },
      pluginModel: null,
      pluginEngine: { providerId: 'acp-plugin:acme:engine', modelId: 'gemini-3-pro', effort: 'high' },
      pluginEngineSourcePinned: false,
      sourcePinned: false,
      deviceLinkDeviceId: 'other-pc',
      deviceLinkDeviceName: 'Other PC',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    });
    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'src:merged:opus' })).toBe(false);

    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'route-fast' })).toBe(true);
    expect(store.getDraft()).toMatchObject({
      modelGroup: { type: 'route', id: 'route-fast' },
      pluginModel: null,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      sourcePinned: false,
      deviceLinkDeviceId: 'other-pc',
      deviceLinkDeviceName: 'Other PC',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    });
    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'route-fast' })).toBe(false);

    expect(store.applyRemoteDraftModelGroupPreference(null)).toBe(true);
    expect(store.getDraft().modelGroup).toBeNull();
    expect(store.getDraft().lastByVendor.codex).toMatchObject({ model: 'gpt-5.4', providerId: 'openai' });
    expect(store.getDraft().deviceLinkDeviceId).toBe('other-pc');
    expect(store.applyRemoteDraftModelGroupPreference(null)).toBe(false);
  });

  it('applies remote plugin engine preference, clears it on selectVendor built-in switch, and rebases both worktree and tuple preferences', async () => {
    const store = await loadModule();
    store.__resetForTest();
    store.patchVendorPrefs('cc', { model: 'claude-opus-4-6', providerId: 'anthropic', effort: 'high' });
    store.switchVendor('cc', { userSelected: true });
    store.patchDraft({
      deviceLinkDeviceId: 'other-pc',
      deviceLinkDeviceName: 'Other PC',
      modelGroup: { type: 'route', id: 'route-fast' },
      pluginModel: { pluginId: 'p1', modelId: 'm1' },
    });

    expect(store.applyRemoteDraftPluginEnginePreference({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    })).toBe(true);
    expect(store.getDraft()).toMatchObject({
      pluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        modelId: 'gemini-3-pro',
        effort: 'high',
      },
      modelGroup: null,
      pluginModel: null,
      deviceLinkDeviceId: 'other-pc',
      deviceLinkDeviceName: 'Other PC',
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    });
    expect(store.consumePendingLocalPluginEngineNavigation()).toBe(false);
    expect(store.applyRemoteDraftPluginEnginePreference({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    })).toBe(false);

    store.patchVendorPrefs(
      'codex',
      { model: 'gpt-5.4', providerId: 'openai', effort: 'medium' },
      { selectVendor: true },
    );
    expect(store.getDraft()).toMatchObject({
      vendor: 'codex',
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      pluginModel: null,
      deviceLinkDeviceId: 'other-pc',
    });

    const stored = JSON.parse(memStorage.getItem(store.__STORAGE_KEY) ?? '{}');
    memStorage.setItem(
      store.__STORAGE_KEY,
      JSON.stringify({
        ...stored,
        vendor: 'pi',
        localBuiltinVendor: 'pi',
        lastByVendor: {
          ...stored.lastByVendor,
          pi: { model: 'qwen3-max', effort: 'medium', permissionMode: 'default', providerId: 'bailian' },
        },
        worktreeEnabled: true,
        worktreePreferenceCustomized: true,
        defaultTupleCustomized: true,
        defaultTupleSelectionCustomized: true,
      }),
    );

    const rebased = store.rebaseDraftFromStorage();
    expect(rebased.worktreeEnabled).toBe(true);
    expect(rebased.vendor).toBe('pi');
    expect(rebased.lastByVendor.pi.model).toBe('qwen3-max');
    expect(rebased.deviceLinkDeviceId).toBe('other-pc');
  });
});
