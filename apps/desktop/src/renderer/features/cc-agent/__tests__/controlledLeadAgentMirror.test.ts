import { describe, expect, it } from 'vitest';

import {
  controlledAgentDeviceDraftDefaults,
  controlledLeadAgentDeviceDefault,
  isControlledLeadAgentMirrorPending,
  nextControlledLeadAgentMirrorStep,
  type ControlledLeadAgentMirror,
} from '../controlledLeadAgentMirror';
import { resolveDeviceLinkDraftDefaults, type RemoteDraftDefaults } from '../deviceLinkDraftDefaults';
import type { AgentCapabilities } from '@/hooks/useAgentCapabilities';

const shareDeviceId = 'share:40e7a801-4437-4b5e-b33e-52aff6a8fc81';
const studioDeviceId = '65e96025c3c18e848cfe0b97de10e463';

function remote(raw: unknown): RemoteDraftDefaults {
  return raw as RemoteDraftDefaults;
}

function mirror(overrides: Partial<ControlledLeadAgentMirror> = {}): ControlledLeadAgentMirror {
  return { deviceId: studioDeviceId, lead: null, status: 'passed', ...overrides };
}

function step(overrides: Partial<Parameters<typeof nextControlledLeadAgentMirrorStep>[0]> = {}) {
  return nextControlledLeadAgentMirrorStep({
    mirroredLead: shareDeviceId,
    current: mirror(),
    draftAgentDeviceId: null,
    readable: true,
    agentDevicesLoaded: true,
    ...overrides,
  });
}

describe('controlledLeadAgentDeviceDefault', () => {
  it('读取被控端默认模型所在的 Agent 设备', () => {
    expect(controlledLeadAgentDeviceDefault({
      model: 'xai/grok-4.6',
      selectedAgentDevice: {
        deviceId: ` ${shareDeviceId} `,
        providerId: 'anthropic-sub-44037dfa',
        model: 'claude-opus-5-5',
        effort: 'xhigh',
        fastMode: false,
      },
    })).toEqual({
      deviceId: shareDeviceId,
      providerId: 'anthropic-sub-44037dfa',
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      fastMode: false,
    });
  });

  it('缺省、结构不合法或设备 ID 非法时不提供', () => {
    expect(controlledLeadAgentDeviceDefault(undefined)).toBeNull();
    expect(controlledLeadAgentDeviceDefault({ model: 'xai/grok-4.6' })).toBeNull();
    expect(controlledLeadAgentDeviceDefault(remote({ selectedAgentDevice: null }))).toBeNull();
    expect(controlledLeadAgentDeviceDefault(remote({
      selectedAgentDevice: { deviceId: 'bad device', providerId: 'p', model: 'm', effort: '', fastMode: false },
    }))).toBeNull();
    expect(controlledLeadAgentDeviceDefault(remote({
      selectedAgentDevice: { deviceId: shareDeviceId, providerId: 'p', model: '  ', effort: '', fastMode: false },
    }))).toBeNull();
  });

  it('容忍旧端缺省的调节字段', () => {
    expect(controlledLeadAgentDeviceDefault(remote({
      selectedAgentDevice: { deviceId: shareDeviceId, model: 'claude-opus-5-5' },
    }))).toEqual({
      deviceId: shareDeviceId,
      providerId: null,
      model: 'claude-opus-5-5',
      effort: '',
      fastMode: false,
    });
    expect(controlledLeadAgentDeviceDefault(remote({
      selectedAgentDevice: { deviceId: shareDeviceId, providerId: 'p', model: 'm', effort: 3, fastMode: 'ultrafast' },
    }))).toMatchObject({ effort: '', fastMode: 'ultrafast' });
  });
});

describe('controlledAgentDeviceDraftDefaults', () => {
  const remoteDraft = {
    model: 'xai/grok-4.6',
    providerId: null,
    selectedAgentDevice: {
      deviceId: shareDeviceId,
      providerId: 'anthropic-sub-44037dfa',
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      fastMode: false,
    },
  };

  it('被控端默认模型就在当前 Agent 设备上时，把它作为用户已选的草稿默认', () => {
    expect(controlledAgentDeviceDraftDefaults(shareDeviceId, remoteDraft)).toEqual({
      model: 'claude-opus-5-5',
      providerId: 'anthropic-sub-44037dfa',
      effort: 'xhigh',
      fastMode: false,
      modelChosenByUser: true,
    });
  });

  it('被控端默认模型在别的设备或就在被控端本机时，不替当前 Agent 设备做选择', () => {
    expect(controlledAgentDeviceDraftDefaults('share:another', remoteDraft)).toBeNull();
    expect(controlledAgentDeviceDraftDefaults(null, remoteDraft)).toBeNull();
    expect(controlledAgentDeviceDraftDefaults(shareDeviceId, { model: 'xai/grok-4.6' })).toBeNull();
    expect(controlledAgentDeviceDraftDefaults(shareDeviceId, null)).toBeNull();
  });

  it('草稿解析采用该模型的来源与记忆的推理强度，而不是清单里的首个模型', () => {
    const capabilities = {
      availableModels: [
        {
          id: 'claude-fable-5-2',
          displayName: 'Fable 5.2',
          contextWindow: 200_000,
          efforts: ['low', 'high'],
          defaultEffort: 'low',
          supportsFastMode: false,
        },
        {
          id: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          contextWindow: 1_000_000,
          efforts: ['medium', 'high', 'xhigh'],
          defaultEffort: 'medium',
          supportsFastMode: true,
        },
      ],
      hasFastMode: true,
      effortLevels: [],
      permissionModes: [],
    } as unknown as AgentCapabilities;

    expect(resolveDeviceLinkDraftDefaults(capabilities, null, undefined, 'claude-code')).toMatchObject({
      model: 'claude-fable-5-2',
      effort: 'low',
    });
    expect(resolveDeviceLinkDraftDefaults(
      capabilities,
      controlledAgentDeviceDraftDefaults(shareDeviceId, remoteDraft),
      undefined,
      'claude-code',
    )).toEqual({
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      fastMode: false,
      providerId: 'anthropic-sub-44037dfa',
    });
  });
});

describe('nextControlledLeadAgentMirrorStep', () => {
  const following = mirror({ status: 'following', lead: shareDeviceId });

  it('草稿还没有 Agent 设备时，跟随被控端默认模型所在的设备', () => {
    expect(step()).toEqual({ kind: 'follow', lead: shareDeviceId });
    expect(step({ current: mirror({ status: 'passed', lead: 'share:retired' }) }))
      .toEqual({ kind: 'follow', lead: shareDeviceId });
  });

  it('被控端默认就在本机时保持不跟随', () => {
    expect(step({ mirroredLead: null })).toEqual({ kind: 'keep' });
    expect(step({ mirroredLead: null, current: mirror({ status: 'passed', lead: null }) }))
      .toEqual({ kind: 'keep' });
  });

  it('已经跟随到位后保持不动', () => {
    expect(step({ current: following, draftAgentDeviceId: shareDeviceId })).toEqual({ kind: 'keep' });
  });

  it('被控端默认模型改回本机后，撤掉自己跟随上去的 Agent 设备', () => {
    expect(step({ mirroredLead: null, current: following, draftAgentDeviceId: shareDeviceId }))
      .toEqual({ kind: 'release' });
  });

  it('被控端默认模型换到另一台 Agent 设备时跟着换', () => {
    expect(step({
      mirroredLead: 'studio-mac',
      current: following,
      draftAgentDeviceId: shareDeviceId,
    })).toEqual({ kind: 'follow', lead: 'studio-mac' });
  });

  it('草稿里已有别的 Agent 设备，或用户把跟随的 Agent 设备清掉、在同设备手动选模后，交还给用户', () => {
    expect(step({ draftAgentDeviceId: 'share:mine' })).toEqual({ kind: 'takeover' });
    expect(step({ current: following, draftAgentDeviceId: 'share:mine' })).toEqual({ kind: 'takeover' });
    expect(step({ current: following, draftAgentDeviceId: null })).toEqual({ kind: 'takeover' });
    expect(step({ current: following, draftAgentDeviceId: shareDeviceId, manualTakeover: true }))
      .toEqual({ kind: 'takeover' });
    expect(step({
      current: mirror({ status: 'manual' }),
      mirroredLead: null,
      draftAgentDeviceId: 'share:mine',
    })).toEqual({ kind: 'keep' });
  });

  it('控制端读不到那台 Agent 设备时先等设备列表，确认读不到就沿用本机默认', () => {
    expect(step({ readable: false, agentDevicesLoaded: false })).toEqual({ kind: 'wait' });
    expect(step({ readable: false })).toEqual({ kind: 'release' });
    expect(step({
      readable: false,
      current: mirror({ status: 'passed', lead: shareDeviceId }),
    })).toEqual({ kind: 'keep' });
    expect(step({ readable: false, current: following, draftAgentDeviceId: shareDeviceId }))
      .toEqual({ kind: 'keep' });
  });
});

describe('isControlledLeadAgentMirrorPending', () => {
  it('被控端指明 Agent 设备而控制端还没跟上时等待', () => {
    expect(isControlledLeadAgentMirrorPending({ mirroredLead: shareDeviceId, current: null })).toBe(true);
    expect(isControlledLeadAgentMirrorPending({
      mirroredLead: shareDeviceId,
      current: mirror({ status: 'passed', lead: null }),
    })).toBe(true);
  });

  it('已跟上、确认不跟随或用户已接管后不再等待', () => {
    expect(isControlledLeadAgentMirrorPending({
      mirroredLead: shareDeviceId,
      current: mirror({ status: 'following', lead: shareDeviceId }),
    })).toBe(false);
    expect(isControlledLeadAgentMirrorPending({
      mirroredLead: shareDeviceId,
      current: mirror({ status: 'passed', lead: shareDeviceId }),
    })).toBe(false);
    expect(isControlledLeadAgentMirrorPending({
      mirroredLead: shareDeviceId,
      current: mirror({ status: 'manual' }),
    })).toBe(false);
    expect(isControlledLeadAgentMirrorPending({
      mirroredLead: shareDeviceId,
      current: null,
      manualTakeover: true,
    })).toBe(false);
  });

  it('被控端默认就在本机或尚未读到时不等待', () => {
    expect(isControlledLeadAgentMirrorPending({ mirroredLead: null, current: null })).toBe(false);
    expect(isControlledLeadAgentMirrorPending({ mirroredLead: undefined, current: null })).toBe(false);
  });
});
