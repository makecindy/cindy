import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveTaskModelSwitchDraftWrite } from '@/lib/taskModelSwitchDraft';
import type * as DraftStore from '@/state/newMakerDraft';

const hostDeviceId = '65e96025c3c18e848cfe0b97de10e463f45d874113e57111c43f9e74b49a9602';
const shareDeviceId = 'share:40e7a801-4437-4b5e-b33e-52aff6a8fc81';
const shareProviderId = 'anthropic-sub-44037dfa';

let writeBack: typeof import('@/components/new-chat/agentDeviceModelWriteBack');
let draft: typeof DraftStore;

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
    addEventListener() {},
    removeEventListener() {},
  });
  writeBack = await import('@/components/new-chat/agentDeviceModelWriteBack');
  draft = await import('@/state/newMakerDraft');
});
beforeEach(() => {
  draft.__resetForTest();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const choice = {
  agentDeviceId: shareDeviceId,
  agentDeviceName: '来自 李毅 的分享',
  agent: 'claude-code' as const,
  providerId: shareProviderId,
  modelId: 'claude-opus-5-5',
  patch: { effort: 'xhigh' as const, fast: false as const },
};

describe('writeAgentDeviceModelPrefs', () => {
  function write(overrides: Record<string, unknown>, impl: () => Promise<unknown> = () => Promise.resolve(null)) {
    const invoke = vi.fn<(deviceId: string, channel: string, args: unknown[]) => Promise<unknown>>(impl);
    const warn = vi.fn();
    writeBack.writeAgentDeviceModelPrefs(
      { ...choice, remoteDeviceId: hostDeviceId, remoteAccepts: true, markModelChoice: true, ...overrides },
      { invoke, warn },
    );
    return { invoke, warn };
  }

  it('任务在另一台电脑上时，把模型、来源、设备和档位写回那台电脑', () => {
    const { invoke } = write({});
    expect(invoke).toHaveBeenCalledWith(hostDeviceId, 'maker:apply-new-maker-draft-pref', [{
      agent: 'claude-code',
      providerId: shareProviderId,
      modelId: 'claude-opus-5-5',
      active: true,
      markModelChoice: true,
      agentDeviceId: shareDeviceId,
      agentDeviceName: '来自 李毅 的分享',
      effort: 'xhigh',
      fast: false,
    }]);
  });

  it('只调档时不要求那台电脑改默认模型', () => {
    const { invoke } = write({ markModelChoice: false, patch: { effort: 'high' } });
    expect(invoke.mock.calls[0][2]).toEqual([{
      agent: 'claude-code',
      providerId: shareProviderId,
      modelId: 'claude-opus-5-5',
      active: true,
      markModelChoice: false,
      agentDeviceId: shareDeviceId,
      agentDeviceName: '来自 李毅 的分享',
      effort: 'high',
    }]);
  });

  it('任务所在电脑不支持这种写回时不发送', () => {
    expect(write({ remoteAccepts: false }).invoke).not.toHaveBeenCalled();
    expect(write({ providerId: null }).invoke).not.toHaveBeenCalled();
  });

  it('发送失败只留下一条告警', async () => {
    const failure = new Error('offline');
    const { invoke, warn } = write({}, () => Promise.reject(failure));
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('agent device draft model preference sync failed:', failure);
  });

  it('任务在本机时，选了模型就直接记进本机新建任务的默认', () => {
    write({ remoteDeviceId: null });
    expect(draft.getDraft().remoteModelChoice).toMatchObject({
      deviceId: shareDeviceId,
      deviceName: '来自 李毅 的分享',
      model: 'claude-opus-5-5',
      providerId: shareProviderId,
      effort: 'xhigh',
      fastMode: false,
    });
    expect(draft.getDraft().agentDeviceId).toBe(shareDeviceId);
  });

  it('任务在本机时，只调档不改动默认模型', () => {
    write({ remoteDeviceId: undefined, markModelChoice: false });
    expect(draft.getDraft().remoteModelChoice).toBeUndefined();
  });
});

describe('relocatedDraftPrefSyncOptions', () => {
  it('换到另一台 Agent 设备时按目标设备写回', () => {
    expect(writeBack.relocatedDraftPrefSyncOptions({
      relocateTo: 'studio-mac',
      agentKind: 'codex',
      providerId: 'openai',
      remoteDeviceId: hostDeviceId,
      agentDeviceName: 'Studio',
    })).toEqual({
      activeProviderId: 'openai',
      memoryProviderId: 'openai',
      remoteDeviceId: hostDeviceId,
      agentKind: 'codex',
      markModelChoice: true,
      catalogAgentDeviceId: 'studio-mac',
      agentDeviceName: 'Studio',
    });
  });

  it('改回任务所在电脑自己的模型时，让那台电脑把默认改回本机模型', () => {
    expect(writeBack.relocatedDraftPrefSyncOptions({
      relocateTo: null,
      agentKind: 'codex',
      providerId: 'openai',
      remoteDeviceId: hostDeviceId,
      agentDeviceName: null,
    })).toEqual({
      activeProviderId: 'openai',
      memoryProviderId: 'openai',
      remoteDeviceId: hostDeviceId,
      agentKind: 'codex',
      markModelChoice: true,
      catalogAgentDeviceId: null,
      agentDeviceName: null,
      selectDraftAgent: true,
    });
  });
});

describe('resolveTaskModelSwitchDraftWrite with a requested draft agent selection', () => {
  const input = {
    requestedMarkModelChoice: true,
    agentKind: 'claude-code' as const,
    currentAgentKind: 'claude-code' as const,
    activeProviderId: 'xd',
    memoryProviderId: 'xd',
    effectiveSourceId: 'xd',
    initialProviderId: null,
  };

  it('选模成立时才把这次选择当作任务所在电脑的新建默认', () => {
    expect(resolveTaskModelSwitchDraftWrite({ ...input, requestedSelectDraftAgent: true }).selectsDraftAgent).toBe(true);
    expect(resolveTaskModelSwitchDraftWrite({ ...input, requestedSelectDraftAgent: false }).selectsDraftAgent).toBe(false);
    expect(resolveTaskModelSwitchDraftWrite(input).selectsDraftAgent).toBe(false);
    expect(resolveTaskModelSwitchDraftWrite({
      ...input, requestedSelectDraftAgent: true, activeProviderId: null, effectiveSourceId: null,
    }).selectsDraftAgent).toBe(false);
  });
});
