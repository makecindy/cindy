import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

class MemLocalStorage {
  private store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
}

const storage = new MemLocalStorage();

const shareDeviceId = 'share:40e7a801-4437-4b5e-b33e-52aff6a8fc81';
const shareProviderId = 'anthropic-sub-44037dfa';

async function loadStores() {
  return {
    draft: await import('@/state/newMakerDraft'),
    mirror: await import('@/state/appDefaultModelMirror'),
    memory: await import('@/state/agentDeviceModelMemory'),
  };
}

beforeAll(() => {
  vi.stubGlobal('window', {
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
  });
});
beforeEach(async () => {
  storage.clear();
  const stores = await loadStores();
  stores.draft.__resetForTest();
  stores.memory.__resetForTest();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('applyAgentDeviceModelChoice', () => {
  it('把别的设备写回的模型记成本机新建任务的默认，效果与本机手动选择一致', async () => {
    const { draft } = await loadStores();
    draft.patchDraft({ pluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-3-pro' } });
    draft.switchVendor('pi', { userSelected: true });

    expect(draft.applyAgentDeviceModelChoice({
      agentDeviceId: shareDeviceId,
      agentDeviceName: '来自 李毅 的分享',
      agent: 'claude-code',
      providerId: shareProviderId,
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      fastMode: false,
    })).toBe(true);

    const current = draft.getDraft();
    expect(current.vendor).toBe('cc');
    expect(current.agentDeviceId).toBe(shareDeviceId);
    expect(current.agentDeviceName).toBe('来自 李毅 的分享');
    expect(current.remoteModelChoice).toEqual({
      deviceId: shareDeviceId,
      deviceName: '来自 李毅 的分享',
      vendor: 'cc',
      model: 'claude-opus-5-5',
      providerId: shareProviderId,
      effort: 'xhigh',
      fastMode: false,
      sourcePinned: true,
    });
    expect(current.pluginEngine).toBeNull();
    expect(current.localBuiltinVendor).toBe('pi');
    expect(draft.readAppDefaultModelRoute(current)).toMatchObject({
      harness: 'claude',
      providerId: shareProviderId,
      model: 'claude-opus-5-5',
      agentDeviceId: shareDeviceId,
    });
  });

  it('选择被保存，重新打开后仍是默认', async () => {
    const first = await loadStores();
    first.draft.applyAgentDeviceModelChoice({
      agentDeviceId: shareDeviceId,
      agentDeviceName: '来自 李毅 的分享',
      agent: 'claude-code',
      providerId: shareProviderId,
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: true,
    });
    // reset-modules: 模拟重新打开应用后重新读取本机保存的默认模型
    vi.resetModules();
    const reloaded = await loadStores();
    expect(reloaded.draft.getDraft().remoteModelChoice).toMatchObject({
      deviceId: shareDeviceId,
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: true,
    });
    expect(reloaded.draft.getDraft().agentDeviceId).toBe(shareDeviceId);
  });

  it('新选择没带设备名时沿用这台设备已有的名字', async () => {
    const { draft } = await loadStores();
    draft.applyAgentDeviceModelChoice({
      agentDeviceId: shareDeviceId,
      agentDeviceName: '来自 李毅 的分享',
      agent: 'claude-code',
      providerId: shareProviderId,
      model: 'claude-fable-5-2',
      effort: 'medium',
      fastMode: false,
    });
    draft.applyAgentDeviceModelChoice({
      agentDeviceId: shareDeviceId,
      agent: 'claude-code',
      providerId: shareProviderId,
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      fastMode: false,
    });
    expect(draft.getDraft().remoteModelChoice).toMatchObject({
      deviceName: '来自 李毅 的分享',
      model: 'claude-opus-5-5',
    });
    expect(draft.getDraft().agentDeviceName).toBe('来自 李毅 的分享');
  });

  it('本机草稿正在控制另一台电脑时只记下选择，不改动那个任务的模型来源', async () => {
    const { draft } = await loadStores();
    draft.patchDraft({ deviceLinkDeviceId: 'workbook', deviceLinkDeviceName: 'Workbook', workingDir: null });
    draft.applyAgentDeviceModelChoice({
      agentDeviceId: shareDeviceId,
      agent: 'codex',
      providerId: shareProviderId,
      model: 'gpt-6.1-sol',
      effort: 'high',
      fastMode: false,
    });
    expect(draft.getDraft().deviceLinkDeviceId).toBe('workbook');
    expect(draft.getDraft().agentDeviceId).toBeNull();
    expect(draft.getDraft().remoteModelChoice).toMatchObject({ deviceId: shareDeviceId, model: 'gpt-6.1-sol' });

    draft.patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null });
    expect(draft.getDraft().agentDeviceId).toBe(shareDeviceId);
    expect(draft.getDraft().vendor).toBe('codex');
  });

  it('设备 ID、来源或模型不合法时不改动默认', async () => {
    const { draft } = await loadStores();
    const before = draft.getDraft();
    const choice = {
      agentDeviceId: shareDeviceId,
      agent: 'claude-code' as const,
      providerId: shareProviderId,
      model: 'claude-opus-5-5',
      effort: 'high' as const,
      fastMode: false as const,
    };
    expect(draft.applyAgentDeviceModelChoice({ ...choice, agentDeviceId: 'bad device' })).toBe(false);
    expect(draft.applyAgentDeviceModelChoice({ ...choice, agentDeviceId: 'share:_invalid' })).toBe(false);
    expect(draft.applyAgentDeviceModelChoice({ ...choice, providerId: '  ' })).toBe(false);
    expect(draft.applyAgentDeviceModelChoice({ ...choice, model: '' })).toBe(false);
    expect(draft.getDraft()).toBe(before);
  });

  it('远端附着合并来源路由时解除单源锁定并保留代表来源（内置与 ACP）', async () => {
    const { draft } = await loadStores();
    draft.applyAgentDeviceModelChoice({
      agentDeviceId: shareDeviceId,
      agentDeviceName: '共享电脑 A',
      agent: 'claude-code',
      providerId: shareProviderId,
      model: 'claude-opus-5-6',
      effort: 'high',
      fastMode: false,
    });
    expect(draft.getDraft().remoteModelChoice?.sourcePinned).toBe(true);

    expect(draft.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'src:merged:opus' })).toBe(true);
    expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'src:merged:opus' });
    expect(draft.getDraft().sourcePinned).toBe(false);
    expect(draft.getDraft().remoteModelChoice?.sourcePinned).toBe(false);
    expect(draft.getDraft().remoteModelChoice?.deviceId).toBe(shareDeviceId);
    expect(draft.getDraft().agentDeviceId).toBe(shareDeviceId);

    draft.applyRemoteDraftPluginEnginePreference({
      providerId: 'acp-plugin:agy:agy',
      modelId: 'gemini-4-neon',
      effort: 'high',
      deviceId: 'mac-studio',
    });
    expect(draft.getDraft().pluginEngineSourcePinned).toBe(true);

    expect(draft.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'src:merged:neon' })).toBe(true);
    expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'src:merged:neon' });
    expect(draft.getDraft().pluginEngineSourcePinned).toBe(false);
    expect(draft.getDraft().sourcePinned).toBe(false);
    expect(draft.getDraft().pluginEngine?.modelId).toBe('gemini-4-neon');

    expect(draft.applyRemoteDraftModelGroupPreference({ type: 'route', id: 'custom-route-1' })).toBe(true);
    expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'custom-route-1' });
    expect(draft.getDraft().pluginEngine).toBeNull();
    expect(draft.getDraft().remoteModelChoice).toBeUndefined();
  });
});

describe('applyAgentDeviceModelPreference', () => {
  const preference = {
    agentDeviceId: shareDeviceId,
    agentDeviceName: '来自 李毅 的分享',
    agent: 'claude-code' as const,
    providerId: shareProviderId,
    modelId: 'claude-opus-5-5',
    effort: 'xhigh',
    fast: 'ultrafast' as const,
  };

  it('带选模标记的写回更新默认模型，并记住这台设备上该模型的推理强度和快速模式', async () => {
    const { draft, mirror, memory } = await loadStores();
    expect(mirror.applyAgentDeviceModelPreference({ ...preference, markModelChoice: true })).toBe(true);
    expect(draft.getDraft().remoteModelChoice).toMatchObject({ model: 'claude-opus-5-5', effort: 'xhigh', fastMode: 'ultrafast' });
    expect(memory.getAgentDeviceModelEffort(shareDeviceId, 'claude-code', shareProviderId, 'claude-opus-5-5')).toBe('xhigh');
    expect(memory.getAgentDeviceModelFast(shareDeviceId, 'claude-code', shareProviderId, 'claude-opus-5-5')).toBe('ultrafast');
  });

  it('只调档的写回只更新记忆，不改动默认模型', async () => {
    const { draft, mirror, memory } = await loadStores();
    expect(mirror.applyAgentDeviceModelPreference({ ...preference, markModelChoice: false })).toBe(false);
    expect(draft.getDraft().remoteModelChoice).toBeUndefined();
    expect(memory.getAgentDeviceModelEffort(shareDeviceId, 'claude-code', shareProviderId, 'claude-opus-5-5')).toBe('xhigh');
  });

  it('设备 ID 不合法时整条写回都不生效', async () => {
    const { draft, mirror, memory } = await loadStores();
    expect(mirror.applyAgentDeviceModelPreference({ ...preference, agentDeviceId: 'bad device', markModelChoice: true })).toBe(false);
    expect(draft.getDraft().remoteModelChoice).toBeUndefined();
    expect(memory.getAgentDeviceModelEffort(shareDeviceId, 'claude-code', shareProviderId, 'claude-opus-5-5')).toBeUndefined();
  });
});
