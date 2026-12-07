/**
 * newMakerDraft.test.ts
 * ---------------------------------------------------------------------------
 * 回归 state/newMakerDraft.ts 的核心约定:
 *   1. 默认 vendor='cc',workingDir=null,lastByVendor 各 vendor 的硬默认填齐
 *   2. localStorage 持久化:patch 后 reload(模拟 app 重启)→ 状态恢复
 *   3. switchVendor:把当前 vendor 的 prefs 落进 lastByVendor[oldVendor]
 *   4. patchCurrentVendorPrefs:仅修当前 vendor 的 prefs,不影响另一个 vendor
 *   5. Fast Mode 按模型记忆,缺省 false
 *   6. schema 损坏的 localStorage 入参 → 静默回退默认,不抛错
 *
 * 项目 vitest env=node,无 window。这里用 vi.stubGlobal 注入最小 localStorage
 * 实现,避免新增 jsdom/happy-dom 依赖。
 *
 * 模块只加载一次:每例用 __reloadForTest 从新的空 localStorage 复位;「app 重启」
 * 同样用它从持久值重新加载。两个 Electron renderer 的场景另用一个文件开始时加载的
 * 独立模块实例(secondWindow),两者只共享 localStorage。
 */

import { sharedTaskHostPeer } from '@cindy/device-link';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { pluginEngineSessionCreateFields, remotePluginEngineChoices, resolveActivePluginEngine } from '@/lib/pluginEngineSelection';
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

/** 模拟 app 重启:丢弃内存态,从 localStorage 重新加载。 */
async function reloadModule() {
  draftStore.__reloadForTest();
  return draftStore;
}

/** 另一个 renderer 窗口此刻打开:独立内存,从共享 localStorage 加载。 */
async function openSecondWindow() {
  secondWindow.__reloadForTest();
  return secondWindow;
}

describe('newMakerDraft store', () => {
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
    // 种子模型不再写死在 store 里（原先是 'gpt-5.4'，与 modelDefinitions 写死的 'gpt-5.5'
    // 漂移，且两者在目录里都是默认隐藏的模型）。现在统一从 getDefaultModelForVendor 取，
    // capabilities 未加载时它给冷启动占位 id —— 这里只锁「非空且与那个入口同源」。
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

  // docs/dev-rules/protocol-compatibility/model-access-silent-switch.md: a draft the user set to
  // Pi + auto used to stay blocked ("model") once the catalog moved auto to Codex only, because the
  // product default never overrides a customized draft. It now follows the flagged engine.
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

    // 同值写入应短路 (此处只能间接断言不抛错; 持久化层面无外部信号)
    m1.setEffortForModel('claude-opus-4-7', 'xhigh');
    expect(m1.getEffortForModel('claude-opus-4-7')).toBe('xhigh');

    // 模拟 app 重启 → 仍按模型恢复
    const m2 = await reloadModule();
    expect(m2.getEffortForModel('claude-opus-4-7')).toBe('xhigh');
    expect(m2.getEffortForModel('claude-haiku-4-5')).toBe('low');
    expect(m2.getEffortForModel('not-recorded')).toBeUndefined();
  });

  it('Effort 按模型记忆:老版本 localStorage 无该字段 → 空对象兜底, 不抛', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'cc' /* 无 effortByModel */ }),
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
    // scheduleWrite 改成同步落盘后, patch 完应立刻可见
    expect(memStorage.getItem(m1.__STORAGE_KEY)).not.toBeNull();

    // 模拟"app 重启"——重置 module cache,重新 import 后从 localStorage 恢复
    const m2 = await reloadModule();
    expect(m2.getDraft().workingDir).toBe('E:/projects/foo');
  });

  // 插件引擎(docs/plans/acp-plugin-bridge.md)记为新任务默认：重启后仍选着它；不是 acp-plugin 来源
  // 或模型缺失的脏值丢弃(按没选处理，用内置模型)，且不改内置 Harness 的记忆。
  it.each([
    ['完整选择', { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'default', permissionMode: 'bypassPermissions' },
      { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'default', permissionMode: 'bypassPermissions' }],
    ['未知权限档丢掉档位', { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'm1', permissionMode: 'yolo' },
      { providerId: 'acp-plugin:dsh-plugin:dsh', modelId: 'm1' }],
    // 2026-11-19:Agent 自己的工作模式(Antigravity 的 plan 等)与思考深度随引擎选择保留。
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

  // #13442（unit）：原有草稿用例只覆盖本机引擎。用一条授权目录中的分享 ACP 模型通过
  // patchDraft 保存并重载，验证任务路由仍指向该分享；目录不再授权时，同名本机引擎也不能接替。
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
    // 同一次运行内:内存态生效
    expect(m1.getDraft().extraDirs).toEqual(['E:/projects/shared-lib']);

    // 模拟 app 重启 → workingDir 等偏好保留,extraDirs 清空(sanitize 一律置空)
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
    // 当前运行内 initialTask 可用(Send/New Goal 立即消费)
    expect(m1.getDraft().collab.workerConfig?.initialTask).toBe('先跑一遍测试');

    // 模拟 app 重启:耐久选择(role/model/effort/fast)恢复,一次性任务不复活——
    // 否则重启后 Send 会静默把过期任务当 delegateTask 派给 Worker,而收起态
    // pill 无从看见/编辑。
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

  // Unit: reopening a saved draft must keep the plugin engine and model together.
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

  // 远控草稿保留同机 ACP Worker（含跨机 agentDeviceId），换机/SSH/共享访客重置；重启后本机 ACP 保留显式本机位置、远端 ACP 清空。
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
    // 显式带 agentDeviceId 的 ACP 草稿不受 Lead 换位置影响；省略 agentDeviceId 的旧宿主 ACP 在 Lead 切到他机/分享后须重置。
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
    // 本机草稿的 Lead 在远端、Worker 选了不支持独立 Agent 位置的云端/独立运行设备（省略 agentDeviceId）时，须保留 ACP 协同。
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
    // 旧 vendor(cc)的 prefs 被落地为传入的值，且新建任务的权限选择跨 Harness 沿用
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
      // 逐个写死白名单时,新上线的引擎在这里会被静默重置回 'cc' —— 用户选中后重启就丢。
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
    // 初始:没有任何显式选择 → getPersistedVendorModel 返回 ''
    //（即使 patchDraft 已把含种子默认 model 的快照落盘)
    m1.patchDraft({ workingDir: '/foo' });
    expect(m1.getDraft().modelChosenByVendor).toEqual({});
    expect(m1.getPersistedVendorModel('cc')).toBe('');

    // 只改 effort → 仍不算选过 model
    m1.patchCurrentVendorPrefs({ effort: 'xhigh' });
    expect(m1.getPersistedVendorModel('cc')).toBe('');

    // 显式选 model → 打标记,getPersistedVendorModel 返回该值
    m1.patchCurrentVendorPrefs({ model: 'claude-opus-4-8' });
    expect(m1.getDraft().modelChosenByVendor).toEqual({ cc: true });
    expect(m1.getPersistedVendorModel('cc')).toBe('claude-opus-4-8');
    expect(m1.getPersistedVendorModel('codex')).toBe('');

    // 模拟 app 重启 → 标记与值都恢复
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
    // 服务端把该 Auto 搬到了 xd:实际来源是 xd，不是存着的 org-pool。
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
    // 解析不出来时回退用存着的来源比较。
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
    // Auto 已搬到 xd：旧 org-pool 对任何模型都解析不到，实际落点是 xd。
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
    // Auto 已搬到 xd：存着的 org-pool 实际落点是 xd；org-pool 对普通模型仍然能提供。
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

    // 新建默认的来源解析不出来(目录未就绪等)时不能放行，否则会绕过保护把默认搬到任务的来源。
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
    // 另一窗口把新建默认改成 anthropic，本窗口的 storage 事件还没送达。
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
    // legacy 'plan' 档 → planMode 开关 + 回落该 vendor 默认权限档(与 DB 迁移同语义)
    expect(d.lastByVendor.cc.permissionMode).toBe('auto');
    expect(d.lastByVendor.cc.planMode).toBe(true);
    // 显式 planMode 布尔原样保留
    expect(d.lastByVendor.codex.permissionMode).toBe('auto');
    expect(d.lastByVendor.codex.planMode).toBe(true);
  });

  it('schema 部分缺失的 localStorage 入参 → 缺字段补默认', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'codex' /* workingDir / lastByVendor 都缺 */ }),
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
    // 2026-07-28「勾选状态保存在工作端」上线后 worktree 记忆走新字段 worktreeEnabled;
    // 历史残留的 wtEnabled/wtName/wtSourceBranch/wtBaseRepo(更早的持久化实验)继续
    // 丢弃,且不从旧值猜测用户意图做迁移(configuration-and-overrides 规则)。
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
    // 勾选记忆是「工作端一份」的显式 override:专用 setter 写入 → 重载后恢复。
    {
      const { getDraft, setWorktreePreference } = await reloadModule();
      expect(getDraft().worktreeEnabled).toBe(false); // 出厂默认不勾选(防误操作)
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
    // 脏值(非布尔 true)一律归一 false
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

  it('旧 false 快照不固化默认,旧 true 迁移为显式 override', async () => {
    memStorage.setItem(
      'xdt:newMakerDraft:v1',
      JSON.stringify({ vendor: 'cc', worktreeEnabled: false }),
    );
    {
      const { getDraft, patchDraft } = await reloadModule();
      expect(getDraft().worktreeEnabled).toBe(false);
      expect(getDraft().worktreePreferenceCustomized).toBe(false);
      patchDraft({ workingDir: '/projects/default-following' });
      expect(
        JSON.parse(memStorage.getItem('xdt:newMakerDraft:v1') ?? '{}'),
      ).toMatchObject({
        worktreeEnabled: false,
        worktreePreferenceCustomized: false,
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
    // 两次 import 模拟两个 Electron renderer:模块内存独立,localStorage 共享。
    const staleWindow = await loadModule();
    const activeWindow = await openSecondWindow();

    activeWindow.setWorktreePreference(true);
    expect(staleWindow.getDraft().worktreeEnabled).toBe(false);

    // storage event 尚未送达时,旧窗口修改任意其它字段；写入前必须从共享持久值
    // rebase worktreeEnabled,不能把旧 false 随完整草稿快照覆盖回去。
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
    // 两个 renderer 的模块内存独立；旧窗口仍停在未自定义的 cc 草稿。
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

    // storage event 尚未送达时，旧窗口只改无关的工作目录。完整写入前必须把用户组合
    // 整体 rebase，不能只保住 marker 而丢 Harness / 来源 / 模型 / 深度 / Fast。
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

    // storage event 尚未到达 B；仅改工作目录时必须采用 A 已写入的完整恢复结果。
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

    // B 仍渲染着旧 cc tuple，但这次明确意图只有“切到 Codex”。切换前必须采用 A 的
    // 最新 Pi tuple，不能把旧 cc prefs 填进 Pi 槽。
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

    // B 仍显示 cc，用户明确点 cc。调用方必须始终进入 switchVendor，让它先看到真实 Pi
    // 再切回 cc；若用旧 draft.vendor 预判，这次明确意图会被错误跳过。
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

    // 模拟 classic/inline 回调：marker 会先 rebase 到 Pi，但后续必须按渲染时捕获的 cc
    // 执行切换并写 cc 槽，不能用 rebase 后的 currentDraft.vendor 把值串进 Pi。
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

    // 模拟 Fast handler：先标记调档，再确保当前 Harness 是用户仍看见的 cc，最后写模型记忆。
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

    // staleWindow 自己仍是 false，所以这不是合法的 true → false 解锁；清理写入也必须 rebase。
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
    // 先让附属窗口持有旧的模型/目录，再由活跃窗口保存新值；两个模块实例模拟两个 renderer。
    const staleWindow = await loadModule();
    staleWindow.patchDraft({ workingDir: '/projects/stale' });
    staleWindow.patchVendorPrefs('cc', { model: 'claude-stale' });

    const activeWindow = await openSecondWindow();
    activeWindow.patchDraft({ workingDir: '/projects/current' });
    activeWindow.patchVendorPrefs('cc', { model: 'claude-current' });

    expect(staleWindow.getDraft().workingDir).toBe('/projects/stale');
    expect(staleWindow.getDraft().lastByVendor.cc.model).toBe('claude-stale');

    // main 广播会让所有窗口依次执行 setter。每个窗口都只能基于共享持久对象合并布尔字段，
    // 不能把各自完整 currentDraft 写回。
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

    // 旧窗口的临时内存仍可保持不同，但 App 向 main 同步时必须读取同一份持久真相。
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
    // onStorage 是模块加载时向 window 注册的 storage 监听。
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

    // 旧 false 事件若迟到,当前 localStorage 的 true 仍是权威值,不得回滚内存或 main 镜像。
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

  // #807:设备是独立于 workingDir 的一级维度。原先「workingDir 变 null 就无条件清设备」的
  // 不变量会把「选设备」这个动作本身打死 —— 选设备传的正是 { deviceId, workingDir: null }。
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

    // 协同与项目/对话形态正交:切设备后落到该设备的对话态也不能静默关掉用户选择。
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

    // model / providerId / effort / fast 都是设备作用域:原样带到另一台机器会撞被控端的
    // 精确 preflight,协同静默降级成单会话 —— 正是 #1170 抱怨的「入口能点但走不完」。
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
    // Stale expectedRoute without active remoteModelChoice is rejected by CAS.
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
  // PR #14869 (unit): the default mirror and a restarted draft must keep a custom route's
  // remote source; the existing local replacement case cannot catch a dropped location.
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

  // 测试价值
  // - 生产入口与可观察结果：通过 applyAppDefaultModelSelection 选择预览落在远程电脑的自定义路由后，
  //   重载草稿并调用 clearUnavailableRemoteAgentDevice 清理已解除配对的电脑，验证激活期远程自定义路由的
  //   isDraftSourcePinned 为 false，而清理远程回到本机 Codex 供应商后原本机根级 sourcePinned: true 完整保留。
  // - 规则/Bug 依据：PR #14634 复审（6195019428 P2）：此前合并远程分支时在 nextModelGroup 存在时覆盖了根级
  //   sourcePinned: false，导致清理远程后本机固定供应商回退为未固定，触发普通首发隐式改派。
  // - 现有覆盖缺口：此前远程回退回归未覆盖携带 modelGroup 的远程自定义路由分支。
  // - 最小失败输入（unit）：本机 Codex sourcePinned: true → applyAppDefaultModelSelection 写入带 agentDeviceId +
  //   modelGroup 的远程自定义路由 → 重载并 clearUnavailableRemoteAgentDevice；旧代码清理后 isDraftSourcePinned 变为 false。
  // - tier：unit（纯内存 localStorage，无真实等待）。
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
    // While the remote custom route is active, its nested remoteModelChoice.sourcePinned stays false.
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

  // 依据：应用默认模型需支持本机/远程 ACP 插件引擎与远程内置供应商，重启保留且离线/不可用时回退本机内置偏好。
  // 覆盖缺口：此前 applyAppDefaultModelSelection 仅读写 lastByVendor 并清空 remoteModelChoice，不支持 pluginEngine 或远程路由。
  // 最小失败输入（unit）：写入远程 ACP（带 effort）与远程内置路由后重启校验持久化与底层 lastByVendor 回退，并验证 ACP Fast/并发 CAS 拒绝。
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
    // ACP rejects Fast mode and unsupported effort without mutating the draft.
    expect(store.applyAppDefaultModelSelection({
      ...selection, route: { ...remoteAcp, fastMode: true },
    })).toBe(false);
    expect(store.applyAppDefaultModelSelection({
      ...selection, route: { ...remoteAcp, effort: 'bogus' },
    })).toBe(false);

    // Switch local built-in -> remote ACP (explicitly acknowledging existing overlays).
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
    // Underlying local built-in prefs remain untouched as offline/unavailable fallback.
    expect(store.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', providerId: 'openai', effort: 'medium' });

    // Survives reload; if the remote computer is offline (not in engine list), resolveActivePluginEngine falls back cleanly.
    const afterAcpReload = await reloadModule();
    afterAcpReload.setNewMakerDraftOwner('bot-owner');
    expect(afterAcpReload.readAppDefaultModelRoute(afterAcpReload.getDraft())).toEqual(remoteAcp);
    expect(resolveActivePluginEngine([], afterAcpReload.getDraft().pluginEngine)).toBeNull();
    expect(afterAcpReload.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', providerId: 'openai', effort: 'medium' });

    // Stale CAS expectedRoute (still expecting old local codex instead of active remoteAcp) is rejected.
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

    // Switch remote ACP -> remote built-in with matching expectedRoute.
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
    // Local cc/codex prefs are never overwritten by a remote built-in selection.
    expect(afterAcpReload.getDraft().lastByVendor.codex).toMatchObject({ model: 'luna', providerId: 'openai' });
    expect(afterAcpReload.getDraft().lastByVendor.cc.model).not.toBe('claude-sonnet-4-6');

    const afterRemoteReload = await reloadModule();
    afterRemoteReload.setNewMakerDraftOwner('bot-owner');
    expect(afterRemoteReload.readAppDefaultModelRoute(afterRemoteReload.getDraft())).toEqual(remoteBuiltin);
    expect(afterRemoteReload.getDraft().agentDeviceName).toBe("Studio Mac");
  });

  // 依据：PR #14634 P2 评审回归（另一窗口在 set_app_default_model 写入前选了模型组或插件模型时，过期请求不得清空它们）。
  // 覆盖缺口：此前 CAS 只比较底层内置路由，忽略 modelGroup 与 pluginModel 变化。
  // 最小失败输入（unit）：窗口 A 发出基于无 overlay 的 selection，窗口 B 随后选中 modelGroup 或 pluginModel，再由窗口 A 落盘。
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
      // Stale idempotent target write also must not wipe the newly selected overlay.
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

  // 依据：PR #14634 复审 P1 回归（本机默认为 Codex 时设为远程 Claude，草稿 vendor 切为 cc 后不得把本机回退从 Codex 换成 Claude）。
  // 覆盖缺口：此前 syncNewMakerPrefs 按 lastByVendor[draft.vendor] 构造本机回退，且缓存单测直接传入了准备好的本机路由。
  // 最小失败输入（unit）：本机默认 Codex，通过草稿 setter 设为远程 Claude，走真实镜像写入 newMakerDefaultsCache 并模拟重开后读回。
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

    // Background global memory tidy still prefers the saved local Codex fallback even when Claude is first in catalog.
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

    // Simulate desktop restart: reload renderer modules from localStorage and mirror again to main cache.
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

    // Ordinary transient disconnect: an offline paired computer remains in selectableDevices, so the draft keeps
    // the explicit remote target (send fails closed / prompts user) while local-only callers stay on local Codex.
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

    // Manual return to local restores the original local Codex default.
    reloadedDraft.patchDraft({ agentDeviceId: null, agentDeviceName: null });
    expect(reloadedDraft.getDraft().vendor).toBe('codex');
    expect(reloadedDraft.getDraft().remoteModelChoice).toBeUndefined();
    expect(reloadedDraft.readAppDefaultModelRoute(reloadedDraft.getDraft())).toEqual(expectedLocalCodex);

    // Target removed (unpaired or online with remoteControlEnabled=false): no longer in selectableDevices,
    // so NewMakerDraftRoute's unavailable-device cleanup clears agentDeviceId and restores local Codex.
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

  // 依据：PR #14634 第三轮复审 P1 回归（模型面板跨引擎选远程模型：先 patchDraft 写远程选择再 switchVendor，不得因 vendor 不匹配在 rebase 时丢掉远程目标或改写本机回退）。
  // 覆盖缺口：此前仅测试草稿 setter（applyAppDefaultModelSelection），未覆盖模型面板 patchDraft → switchVendor 写入顺序与落盘重读。
  // 最小失败输入（unit）：本机默认 Codex，按模型面板顺序 patchDraft({ agentDeviceId, remoteModelChoice(cc) }) 后 switchVendor('cc')，校验内存、持久化与主进程镜像。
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

    // Exact write order of NewMakerDraftRoute.handleUnifiedModelSelect for a cross-engine remote model choice.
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

    // Persisted localStorage state survives restart with both remote target and local Codex fallback intact.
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

// #14211, unit: the real renderer deletion must invalidate the persisted default, not just
// its Main mirror. Existing write-through tests never delete a source. Minimal failure:
// successful deletion of the current Pi source A, followed by same-model source B.
// Uses only in-memory localStorage/IPC; no model requests or user profile writes.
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
    // An unrelated stale window write must not resurrect the deleted default.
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

  // Review #14633: the existing storage-failure case stops before the next edit.
  // A successful deletion + failed write + ordinary edit must stay blocked (unit).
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
        // Explicitly recreating/reselecting the same identity must also clear the guard.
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

  // Review #14634 P2 (unit): existing deletion tests only ran while a local built-in default was
  // active or skipped remote drafts entirely. Minimal failure: local Codex source X is the saved
  // fallback while a remote built-in or ACP default is active (or selected mid-deletion); deleting
  // X must preserve the active remote/ACP default yet mark the local Codex slot pending so reload
  // and returning to local never resurrect deleted source X.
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

      // Active remote/ACP default stays intact while the local Codex fallback slot is invalidated.
      const expectedActive = mode.startsWith('remote-builtin')
        ? { harness: 'claude', providerId: 'remote-claude', model: 'claude-sonnet-5', agentDeviceId: 'computer-b' }
        : { harness: 'acp', providerId: 'acp-plugin:demo:engine', model: 'acp-model-1', agentDeviceId: 'computer-b' };
      expect(store.readAppDefaultModelRoute(store.getDraft())).toMatchObject(expectedActive);
      expect(store.appDefaultModelRouteForDraft(store.getDraft())).toMatchObject(expectedActive);
      expect(store.readLocalBuiltinFallbackRoute(store.getDraft())).toBeNull();
      expect(store.getDraft().lastByVendor.codex).toMatchObject({ providerId: 'codex-source-x', modelSelectionPending: true });

      // Reload and clear the remote/ACP selection: returning to local must not read back deleted X.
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

  // Review #14634 P2 (unit): deleting a provider removes the entire source across models and
  // local harnesses. Existing deletion tests assumed model and active local harness stayed fixed
  // until completion. Minimal failure: (a) another window switches X/M1 -> X/M2 then to remote
  // before deletion finishes; (b) user switches local harness codex -> pi while deleting codex's
  // provider X, then switches back to codex. Both must invalidate every slot still referencing X
  // while keeping the latest model name and any other provider intact.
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
    // The switched-to Pi slot stays active and healthy, while Codex is marked pending.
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

  // Review #14634 P1 & P2 (unit): existing cross-window default tuple tests did not cover
  // per-source sourcePinned. Minimal failure: (a) an unpinned draft on a multi-computer provider
  // route receives set_app_default_model for computer A — sourcePinned must bind to that remote
  // selection and sync across windows; (b) removing the remote built-in or ACP target after reload
  // must restore the local built-in model's original pinned/unpinned flag instead of inheriting
  // the remote source's pinned flag.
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

    // Another window rebasing on an unrelated write must adopt the pinned remote source.
    secondWindow.patchDraft({ workingDir: '/tmp/other-window-project' });
    expect(secondWindow.isDraftSourcePinned(secondWindow.getDraft())).toBe(true);
    expect(secondWindow.getDraft().remoteModelChoice?.deviceId).toBe('computer-a');

    // Reload preserves the remote source's pinned flag while keeping the local flag untouched.
    store.__reloadForTest();
    store.setNewMakerDraftOwner(scope.dataOwnerId);
    expect(store.isDraftSourcePinned(store.getDraft())).toBe(true);
    expect(store.getDraft().sourcePinned).toBe(false);
    expect(store.getDraft().modelGroup).toBeNull();
    expect(store.getDraft().agentDeviceId).toBe('computer-a');

    // Re-selecting a merged route clears remote pinning and syncs false to other windows on storage event.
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

  // Review #14634 P2 (unit): existing per-source sourcePinned tests only wrote the new nested
  // field. Minimal failure: (a) an upgraded main-branch draft has root sourcePinned: true and
  // remoteModelChoice without a nested sourcePinned — reload must preserve pinning; (b) a new-
  // format draft with explicit remoteModelChoice.sourcePinned: false must stay unpinned even when
  // root sourcePinned is true.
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

// Agent 在同账号另一台电脑运行:任务、项目与命令仍在本机,只记下运行 Agent 的电脑。
describe('newMakerDraft agent computer', () => {
  // Standard: editing a controlled computer's project must preserve the owner's local model default.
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
  // Standard: an unrelated write in a stale window must not route the next task to a previous share.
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
    // 换本机项目:Agent 仍在那台。
    patchDraft({ workingDir: '/local/proj' });
    expect(getDraft()).toMatchObject({ agentDeviceId: 'dev-b', agentDeviceName: 'Office Mac', workingDir: '/local/proj' });
    // 任务改建到远程设备或 SSH 主机时不成立。
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: null });
    expect(getDraft()).toMatchObject({ agentDeviceId: null, agentDeviceName: null });
    patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null, workingDir: null });
    patchDraft({ agentDeviceId: 'dev-b', agentDeviceName: 'Office Mac' });
    patchDraft({ workingDir: '/remote/proj', remoteHostId: 'ssh-1' });
    expect(getDraft()).toMatchObject({ agentDeviceId: null, remoteHostId: 'ssh-1' });
  });

  // 远程控制下新建任务:任务建到被控电脑 dev-a,Agent 在第三台电脑 dev-c。
  it('keeps the agent computer for a task on a controlled computer until that computer changes', async () => {
    const { getDraft, patchDraft } = await loadModule();
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: null });
    patchDraft({ agentDeviceId: 'dev-c', agentDeviceName: 'Office Mac' });
    expect(getDraft()).toMatchObject({ deviceLinkDeviceId: 'dev-a', agentDeviceId: 'dev-c' });
    // 同一台被控电脑上换项目(设备字段照样显式带上):Agent 仍在那台。
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio', workingDir: '/a/proj' });
    expect(getDraft()).toMatchObject({ agentDeviceId: 'dev-c', agentDeviceName: 'Office Mac' });
    // 换到另一台被控电脑 / 回到本机:上一台的选择不再适用。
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

// Standard: the new-task preference must survive owner reload without becoming a picker override,
// while explicit picker choices carry across built-in harnesses and plugin engines.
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
  // Explicit picker choice is preserved across owners and resolves safely per harness.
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

// Unit: unified new-task permission memory across built-in harnesses and plugin engines.
// Gap: switching from Claude/Codex/Pi (bypassPermissions) to a plugin engine (Antigravity) previously dropped
// permissionMode to undefined and fell back to the engine's 'default' mode.
// Minimum failing input: setDraftPermissionMode('bypassPermissions') -> applyPluginEngineDraftRoute -> reload.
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

    // Switching permission while on a plugin engine updates built-in harnesses too (default <-> ask).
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

  // Security regression (PR #12880 review): tightening root permissionMode in window B must also
  // tighten window A's in-memory pluginEngine.permissionMode so A never submits stale bypassPermissions.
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

    // sanitize also reconciles a persisted snapshot where pluginEngine still holds stale bypassPermissions.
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

// #10731 review: unit，真实 store + 内存存储。旧覆盖缺少临时引擎、无关写入与重启的组合。
// 最小失败输入：本机 Pi → 远程 Claude → 改目录 → 重启，应仍用本机 Pi。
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
  // 引擎按电脑记：远程电脑上手动换的引擎属于那台电脑，不写进本机落盘。
  // 最小失败输入：本机 Pi → 远程跟随 Claude → 手动换 Codex → 改目录 → 重启，应仍是 Pi。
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

// Regression (#12247 review): preselecting a local plugin engine from the quota panel must set
// draft.pluginEngine and clear mutually exclusive selections without corrupting Claude prefs.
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

  /*
   * Test value (engineering-conventions §3.2)
   * - Production entry: state/newMakerDraft.ts per-project worktree preference (`setProjectWorktreePreference` / `resolveProjectWorktreeEnabled`).
   * - Bug/rule basis: global worktreeEnabled leaked across unrelated repositories; toggling ON for repo A forced repo B into worktree too.
   * - Existing coverage gap: newMakerDraft.test.ts only tested global `setWorktreePreference`.
   * - Minimal failing inputs: setting repo A = true and repo B = false, verifying isolation, trailing-slash normalization, reload persistence, and cross-window storage sync.
   */
  it('按项目独立记忆 worktree 开关，未设过的项目回退全局默认，支持重启恢复与跨窗口同步', async () => {
    const store = await loadModule();
    // Default global is false; unseen project falls back to false.
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/alpha')).toBe(false);

    // Turning ON for repo A must not leak into repo B.
    store.setProjectWorktreePreference('/repo/alpha/', true);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/alpha')).toBe(true);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/beta')).toBe(false);

    // Explicit false override on repo B stays false even if global worktreeEnabled is true.
    store.setWorktreePreference(true);
    store.setProjectWorktreePreference('/repo/beta', false);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/beta')).toBe(false);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/gamma')).toBe(true);

    // Persists across reload.
    const reloaded = await reloadModule();
    expect(reloaded.resolveProjectWorktreeEnabled(reloaded.getDraft(), '/repo/alpha')).toBe(true);
    expect(reloaded.resolveProjectWorktreeEnabled(reloaded.getDraft(), '/repo/beta')).toBe(false);

    // Syncs across windows via storage event.
    const win2 = await openSecondWindow();
    win2.setProjectWorktreePreference('/repo/alpha', false);
    const raw = memStorage.getItem(store.__STORAGE_KEY);
    onStorage?.({ key: store.__STORAGE_KEY, newValue: raw } as StorageEvent);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), '/repo/alpha')).toBe(false);

    // Windows drive-letter paths normalize slashes and case identically.
    store.setProjectWorktreePreference('C:\\Work\\MyRepo\\', true);
    expect(store.resolveProjectWorktreeEnabled(store.getDraft(), 'c:/work/myrepo')).toBe(true);
  });
});

// 测试价值
// - 生产入口与可观察结果：newMakerDraft 的跨窗口 rebase（patchDraft / rebaseDraftFromStorage）与 storage 事件同步，
//   保证 pluginEngine / modelGroup / pluginModel / sourcePinned 作为整体一致同步，不发生跨窗口拼装错配，且字段顺序稳定不制造虚假重绘。
// - 规则/Bug 依据：2026-12-03 排查草稿串台时发现 StoredDefaultTuplePreference 漏掉 pluginEngine/modelGroup/
//   sourcePinned/pluginModel，窗口 A 改目录等无关写入会带着旧 modelGroup 覆盖窗口 B 刚切好的插件引擎。
// - 现有覆盖缺口：此前跨窗口测试仅覆盖 vendor / lastByVendor / permissionMode，未覆盖 pluginEngine、modelGroup、pluginModel 与 sourcePinned。
// - 最小失败输入：窗口 A 存着 built-in modelGroup（或 stale null/true），窗口 B 切到 pluginEngine / pluginModel 后，
//   窗口 A 做无关 patchDraft({ workingDir })、无条件清空互斥选择、接收 storage 事件与重复 rebaseDraftFromStorage。
// - tier：unit（双模块实例 + 内存 localStorage）。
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

    // storage 事件尚未到达窗口 A 时，窗口 A 修改无关字段 workingDir 必须先采用存储里的插件引擎与清空后的 modelGroup，
    // 绝不能把窗口 A 内存里的旧 src:anthropic-fable 复活写回存储。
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

    // 同一份快照再次 rebaseDraftFromStorage 不因 permissionMode/effort 键序错位制造无意义通知。
    const listener = vi.fn();
    const unsub = winA.subscribeDraft(listener);
    winA.rebaseDraftFromStorage();
    expect(listener).not.toHaveBeenCalled();
    unsub();

    // 窗口 B 附挂归属该插件引擎的合并路由并通过 storage 事件同步，窗口 A 原子更新 modelGroup 与插件引擎固定标记。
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

    // 窗口 B 切到非空 pluginModel（清空 pluginEngine/modelGroup），窗口 A 无关写入先 rebase 后完整同步 pluginModel。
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

    // 窗口 A 已是 { null, null, null, true }，窗口 B 切到 pluginEngine 后，窗口 A 显式点内置模型（无条件清空 + switchVendor）
    // 不得被窗口 B 的 pluginEngine 劫持。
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

  // 测试价值
  // - 生产入口与可观察结果：真实双模块实例 newMakerDraft store + 共享 memStorage，直调生产 updatePluginEngineEffortIfCurrent。
  // - 规则/Bug 依据：Review #14634 (6165635489) P2：此前 updatePluginEngineEffortIfCurrent 第一次读盘校验通过后
  //   按旧值构造完整 pluginEngine 再调 patchDraft 二次读盘，若窗口 B 在两次读盘间把同一引擎固定到电脑 B，
  //   第二次读盘会保留 B 的 modelGroup: null / pinned: true 却把 pluginEngine 覆回电脑 A。
  // - 现有覆盖缺口：此前双 store 测试仅测 B 在第一次读盘前写入，未覆盖单次读盘就地更新、禁止二次读盘合入旧引擎对象与不提前 emit。
  // - 最小失败输入：窗口 A（R, computer-a, medium）调档，在第二次 getItem 触发窗口 B 固定 computer-b / low（旧代码必写入 computer-a + pinned: true）。
  // - tier：unit（双模块实例 + 共享内存 localStorage）。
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
    // 窗口 B 改了无关 worktree 偏好但保留电脑 A / 路由 R：验证单次读盘一并收敛 worktree 且不在写盘前提前 emit。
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
          // 若生产路径仍存在第二次读盘（如再次调 patchDraft），在此刻让窗口 B 固定电脑 B：旧实现会把引擎覆回电脑 A。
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

      // 重载验证：电脑 A 档位更新为 high、路由 R 保留且并发 worktreeEnabled=true 未丢失。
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

      // 对照：窗口 B 在窗口 A 读取并应用变更前把同一引擎固定到电脑 B，窗口 A 调档必须返回 false、零 setItem，
      // 重载后保留电脑 B / low / modelGroup: null / pluginEngineSourcePinned: true。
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

  // 测试价值
  // - 生产入口与可观察结果：真实双模块实例 newMakerDraft store + 共享 memStorage，直调生产
  //   setProjectWorktreePreference 与三条单次读盘条件写路径（updatePluginEngineEffortIfCurrent /
  //   clearUnavailableRemoteAgentDevice / clearUnavailableRemotePluginEngine），验证内存与重载落盘结果。
  // - 规则/Bug 依据：Review #14634 (6180327189) P1：合入 #15134 后 rebaseFromSingleStoredSnapshot
  //   漏合并 worktreeEnabledByProject，导致上述三条路径在 preserveStoredWorktreePreference: false 写盘时
  //   覆盖清空另一窗口刚保存的项目级 worktree 开关。
  // - 现有覆盖缺口：此前单次读盘双 store 测试只验证了全局 worktreeEnabled，未覆盖按项目记忆 worktreeEnabledByProject
  //   在三条条件写路径上的新增、翻转与重置保留。
  // - 最小失败输入：窗口 B 调 setProjectWorktreePreference('/repo/alpha', true)（无 storage 事件送达窗口 A），
  //   随后窗口 A 依次执行三条条件写并从共享存储重载；旧代码会丢失 '/repo/alpha'。
  // - tier：unit（双模块实例 + 共享内存 localStorage）。
  it('preserves another window’s per-project worktreeEnabledByProject across single-snapshot conditional writes', async () => {
    const winA = await loadModule();
    const providerId = 'acp-plugin:agy:agy';
    const modelId = 'gemini-4-neon';

    // 1) updatePluginEngineEffortIfCurrent：窗口 B 新增项目级 worktreeEnabledByProject 后，窗口 A 调 ACP 档位不得冲掉它。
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

    // 2) clearUnavailableRemotePluginEngine：窗口 B 翻转已有项目并新增第二个项目，窗口 A 清理失效远程 ACP 不得丢失或回滚。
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

    // 3) clearUnavailableRemoteAgentDevice：窗口 A 选远程内置模型后，窗口 B 再更新第三个项目（含全局偏好保持不变），
    //    窗口 A 清理失效远程设备时必须完整保留所有项目记忆。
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

    // 4) 对照：当存储中的 worktreeEnabledByProject 被清空回 {} 时，单次读盘也会收敛清空，不复活窗口 A 内存旧项目记忆。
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

  // 依据：手机端选择自定义路由后需同步回被控电脑的新建默认，切回内置模型时一并清除（protocol-compatibility.md）。
  // 覆盖缺口：此前 patchVendorPrefs 与 onMakerDraftPrefApply 均不读写 modelGroup。
  // 最小失败输入（unit）：被控端处于远程插件/远程模型默认（且窗口指向远程任务目标），远端写入本机自定义路由后再写入 null。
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

    // 非本机自定义路由（src:/auto:）被拒绝，不改写当前草稿。
    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'src:merged:opus' })).toBe(false);
    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'auto:openai' })).toBe(false);
    expect(store.getDraft().modelGroup).toBeNull();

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
    // 幂等重复写入不重复触发变更。
    expect(store.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'route-fast' })).toBe(false);

    // 清除自定义路由后保留底层内置模型与窗口本地目标。
    expect(store.applyRemoteDraftModelGroupPreference(null)).toBe(true);
    expect(store.getDraft().modelGroup).toBeNull();
    expect(store.getDraft().lastByVendor.codex).toMatchObject({ model: 'gpt-5.4', providerId: 'openai' });
    expect(store.getDraft().deviceLinkDeviceId).toBe('other-pc');
    expect(store.applyRemoteDraftModelGroupPreference(null)).toBe(false);
  });

  // 依据：控制端选择插件引擎（或切换回内置模型）需与被控端草稿同步，同时不能误触发
  // pendingLocalPluginEngineNavigation 或污染被控端自己窗口正在看的目标电脑；
  // 预热备用窗口调用 rebaseDraftFromStorage 时也必须同步 worktree 与默认模型 tuple 偏好。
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
    // Does not trigger local menu-bar plugin engine navigation redirect.
    expect(store.consumePendingLocalPluginEngineNavigation()).toBe(false);
    // Idempotent repeat returns false.
    expect(store.applyRemoteDraftPluginEnginePreference({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    })).toBe(false);

    // Switching the controlled host back to a built-in model with selectVendor: true clears pluginEngine.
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

    // Simulate another window writing a newer worktree + model tuple directly to localStorage
    // without delivering a storage event to this prewarmed window.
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
