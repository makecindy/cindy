// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import {
  __resetForTest,
  getDraft,
  patchCollab,
  patchDraft,
  resetDraftWorkspaceTargets,
  setNewMakerDraftOwner,
} from '@/state/newMakerDraft';

beforeEach(() => {
  __resetForTest();
});

describe('resetDraftWorkspaceTargets', () => {
  it('清空额外目录授权', () => {
    patchDraft({ workingDir: '/Users/someone/project', extraDirs: ['/Users/someone/secrets'] });
    expect(getDraft().extraDirs).toEqual(['/Users/someone/secrets']);

    resetDraftWorkspaceTargets();
    expect(getDraft().extraDirs).toEqual([]);
  });

  it('清空工作目录和远程目标,并显式消费本次协同选择', () => {
    patchDraft({ workingDir: '/Users/someone/project' });
    patchDraft({ remoteHostId: 'host-1' });
    patchCollab({ enabled: true });
    patchDraft({ workingDir: '/Users/someone/project', deviceLinkDeviceId: 'dev-1' });

    resetDraftWorkspaceTargets();
    const draft = getDraft();
    expect(draft.workingDir).toBeNull();
    expect(draft.remoteHostId).toBeNull();
    expect(draft.deviceLinkDeviceId).toBeNull();
    expect(draft.deviceLinkDeviceName).toBeNull();
    expect(draft.collab.enabled).toBe(false);
  });

  it('不动模型 / agent 层偏好 —— 那是「我常用哪个」的记忆,与「这次跑在哪」正交', () => {
    patchDraft({ vendor: 'codex', workingDir: '/tmp/x', extraDirs: ['/tmp/y'] });
    const vendorBefore = getDraft().vendor;
    const lastByVendorBefore = getDraft().lastByVendor;

    resetDraftWorkspaceTargets();
    expect(getDraft().vendor).toBe(vendorBefore);
    expect(getDraft().lastByVendor).toEqual(lastByVendorBefore);
  });

  it('幂等:已经是干净对话态时再调一次没有副作用', () => {
    resetDraftWorkspaceTargets();
    const first = getDraft();
    resetDraftWorkspaceTargets();
    expect(getDraft()).toEqual(first);
  });

  it('记住明确选择的无项目对话，功能引导保留而发送复位清除该选择', () => {
    setNewMakerDraftOwner('explicit-dialogue-owner');
    patchDraft({ workingDir: null, explicitNoProject: true });
    setNewMakerDraftOwner('other-owner');
    setNewMakerDraftOwner('explicit-dialogue-owner');
    expect(getDraft().explicitNoProject).toBe(true);

    resetDraftWorkspaceTargets();
    expect(getDraft().explicitNoProject).toBe(true);
    resetDraftWorkspaceTargets({ explicitNoProject: false });
    expect(getDraft().explicitNoProject).toBe(false);
  });
});
