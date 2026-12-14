import { beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';

const saveDraft = vi.fn();
const lastWorkspace = vi.hoisted(() => ({
  current: null as null | { deviceId: string | null; deviceName: string | null; remoteHostId: string | null; workingDir: string | null },
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: (...args: unknown[]) => saveDraft(...args),
  plainTextToTiptapDoc: (text: string) => ({ type: 'doc', plain: text }),
  clearComposerVoiceDictation: vi.fn(),
}));

vi.mock('@/state/lastCreatedTaskWorkspace', () => ({
  getLastCreatedTaskWorkspace: () => lastWorkspace.current,
}));

const { ISSUE_COMMAND_DRAFT_TEXT, prefillIssueCommandDraft } = await import('../lib/startIssueChat');

describe('prefillIssueCommandDraft', () => {
  beforeEach(() => {
    saveDraft.mockClear();
    lastWorkspace.current = null;
  });

  it('把 /issue 预填进 New Maker 草稿,不带附件', () => {
    const state = prefillIssueCommandDraft();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    const [key, draft] = saveDraft.mock.calls[0]!;
    expect(key).toBe('__new_maker_draft__');
    expect(draft).toEqual({
      text: { type: 'doc', plain: ISSUE_COMMAND_DRAFT_TEXT },
      attachments: [],
    });
    expect(state).toMatchObject({
      workspacePrompt: 'dialogue',
      workspaceTargetRequest: {
        deviceId: null,
        deviceName: null,
        workingDir: null,
        explicitNoProject: true,
      },
    });
  });

  it('预填文本能被发送路径的命令正则识别成 issue 命令', () => {
    const match = ISSUE_COMMAND_DRAFT_TEXT.match(/^\/(\S+)(?:\s+(.*))?$/s);
    expect(match?.[1]).toBe('issue');
    expect(match?.[2] ?? '').toBe('');
  });

  it('用户在命令后补描述时,描述作为 args 传下去', () => {
    const match = `${ISSUE_COMMAND_DRAFT_TEXT}列表刷新按钮点了没反应`.match(
      /^\/(\S+)(?:\s+(.*))?$/s,
    );
    expect(match?.[1]).toBe('issue');
    expect(match?.[2]).toBe('列表刷新按钮点了没反应');
  });

  it('通过统一路由状态继承最近任务的远端设备，并以对话模式打开', () => {
    lastWorkspace.current = {
      deviceId: 'remote-dev-1',
      deviceName: 'Remote Workstation',
      remoteHostId: null,
      workingDir: '/srv/app',
    };
    const state = prefillIssueCommandDraft();
    expect(saveDraft).toHaveBeenCalledWith(remoteNewMakerDraftKey('remote-dev-1'), {
      text: { type: 'doc', plain: ISSUE_COMMAND_DRAFT_TEXT },
      attachments: [],
    });
    expect(state).toMatchObject({
      workspacePrompt: 'dialogue',
      workspaceTargetRequest: {
        deviceId: 'remote-dev-1',
        deviceName: 'Remote Workstation',
        workingDir: null,
        explicitNoProject: true,
      },
    });
  });
});
