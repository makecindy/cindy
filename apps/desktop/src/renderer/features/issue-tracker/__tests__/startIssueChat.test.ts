import { beforeEach, describe, expect, it, vi } from 'vitest';

const saveDraft = vi.fn();
const resetDraftWorkspaceTargets = vi.fn();

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: (...args: unknown[]) => saveDraft(...args),
  plainTextToTiptapDoc: (text: string) => ({ type: 'doc', plain: text }),
  clearComposerVoiceDictation: vi.fn(),
}));

vi.mock('@/state/newMakerDraft', () => ({
  resetDraftWorkspaceTargets: () => resetDraftWorkspaceTargets(),
}));

const { ISSUE_COMMAND_DRAFT_TEXT, prefillIssueCommandDraft } = await import('../lib/startIssueChat');

describe('prefillIssueCommandDraft', () => {
  beforeEach(() => {
    saveDraft.mockClear();
    resetDraftWorkspaceTargets.mockClear();
  });

  it('把 /issue 预填进 New Maker 草稿,不带附件', () => {
    prefillIssueCommandDraft();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    const [key, draft] = saveDraft.mock.calls[0]!;
    expect(key).toBe('__new_maker_draft__');
    expect(draft).toEqual({
      text: { type: 'doc', plain: ISSUE_COMMAND_DRAFT_TEXT },
      attachments: [],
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

  it('走共享的工作区复位入口(而不是手写字段清单)', () => {
    prefillIssueCommandDraft();
    expect(resetDraftWorkspaceTargets).toHaveBeenCalledTimes(1);
  });
});
