// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('@/lib/httpClient', () => ({
  ApiError: class ApiError extends Error {
    code: string;
    constructor(code: string, _status: number, message: string) {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('@/lib/sessionService', () => ({
  rewindPreview: vi.fn(async () => ({
    canRewind: true,
    filesChanged: [] as string[],
    insertions: 0,
    deletions: 0,
  })),
}));

vi.mock('@/lib/editLastUserMessage', () => ({
  commitEditAndResendWithRunningRetry: vi.fn(async () => true),
}));

vi.mock('@/lib/rewindDraftAttachments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rewindDraftAttachments')>();
  return { ...actual, dropMissingAnnotationSources: vi.fn(actual.dropMissingAnnotationSources) };
});

import { toast } from '@/lib/toast';
import { ApiError } from '@/lib/httpClient';
import { rewindPreview } from '@/lib/sessionService';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { readUserMessageEditDraft } from '@/lib/userMessageEditDrafts';
import { commitEditAndResendWithRunningRetry } from '@/lib/editLastUserMessage';
import { dropMissingAnnotationSources } from '@/lib/rewindDraftAttachments';
import {
  readFollowLatestRequestKey,
  bumpSendFollowCancelGeneration,
} from '../components/chat/autoFollowIntent';
import { UserMessageEditBox } from '../components/chat/UserMessageEditBox';

const commitMock = commitEditAndResendWithRunningRetry as unknown as ReturnType<typeof vi.fn>;
const previewMock = rewindPreview as unknown as ReturnType<typeof vi.fn>;

function renderBox(overrides: Partial<Parameters<typeof UserMessageEditBox>[0]> = {}) {
  const props = {
    sessionId: 'sess-1',
    messageClientId: 'msg-1',
    initialText: 'original text',
    workingDir: '/repo',
    sessionRunning: false,
    onRequestStop: vi.fn(),
    onCancel: vi.fn(),
    onSent: vi.fn(),
    ...overrides,
  };
  const utils = render(createElement(UserMessageEditBox, props));
  const textarea = utils.container.querySelector('textarea') as HTMLTextAreaElement;
  const buttons = [...utils.container.querySelectorAll('button')];
  const cancelBtn = buttons.find((b) => b.textContent === 'chat.userMessage.editCancel') as HTMLButtonElement;
  const sendBtn = buttons.find((b) => b.textContent?.includes('chat.userMessage.editSend')) as HTMLButtonElement;
  return { ...utils, props, textarea, cancelBtn, sendBtn };
}

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('UserMessageEditBox — idle 发送', () => {
  it('idle 时点发送:直接提交(不触发 onRequestStop),成功后 onSent', async () => {
    const { props, textarea, sendBtn } = renderBox();
    fireEvent.change(textarea, { target: { value: 'edited' } });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
    expect(commitMock).toHaveBeenCalledTimes(1);
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-1',
      clientId: 'msg-1',
      text: 'edited',
      fallbackWorkingDir: '/repo',
    });
    expect(props.onRequestStop).not.toHaveBeenCalled();
  });

  it('编辑重发在派发时就请求跟底，不等受理，等待期间上翻也不撤票', async () => {
    const acceptedId = `edit-follow-ok-${Date.now()}`;
    commitMock.mockResolvedValueOnce(true);
    const accepted = renderBox({ sessionId: acceptedId });
    fireEvent.click(accepted.sendBtn);
    await waitFor(() => expect(accepted.props.onSent).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(acceptedId)).toBe(1);
    accepted.unmount();
    vi.clearAllMocks();

    const failedId = `edit-follow-fail-${Date.now()}`;
    commitMock.mockResolvedValueOnce(false);
    const failed = renderBox({ sessionId: failedId });
    fireEvent.click(failed.sendBtn);
    await waitFor(() => expect(failed.props.onSent).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(failedId)).toBe(1);
    failed.unmount();
    vi.clearAllMocks();

    const dispatchedId = `edit-follow-dispatch-${Date.now()}`;
    let release: (value: boolean) => void = () => {};
    commitMock.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { release = resolve; }),
    );
    const dispatched = renderBox({ sessionId: dispatchedId });
    fireEvent.click(dispatched.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(dispatchedId)).toBe(1);
    bumpSendFollowCancelGeneration(dispatchedId);
    await act(async () => { release(true); });
    await waitFor(() => expect(dispatched.props.onSent).toHaveBeenCalledTimes(1));
    expect(readFollowLatestRequestKey(dispatchedId)).toBe(1);
  });

  it('被拦消息重发成功后请求跟底', async () => {
    const sessionId = `blocked-follow-${Date.now()}`;
    const override = vi.fn(async () => {});
    const box = renderBox({ sessionId, onCommitOverride: override });
    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(box.props.onSent).toHaveBeenCalledTimes(1));
    expect(override).toHaveBeenCalledTimes(1);
    expect(readFollowLatestRequestKey(sessionId)).toBe(1);
  });


  it('引用编辑框隐藏 marker，未修改时仍提交保序原文，修改后只提交可见文本', async () => {
    const encoded = '> <!-- cindy-composer-quote -->\n> quoted\n\nreply';
    const visible = '> quoted\n\nreply';
    const first = renderBox({ initialText: visible, initialSubmitText: encoded, quotesEncoded: true });
    expect(first.textarea.value).toBe(visible);
    expect(first.textarea.value).not.toContain('cindy-composer-quote');
    fireEvent.click(first.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe(encoded);
    expect(commitMock.mock.calls[0][0].quotesEncoded).toBe(true);
    first.unmount();

    vi.clearAllMocks();
    const second = renderBox({ initialText: visible, initialSubmitText: encoded, quotesEncoded: true });
    fireEvent.change(second.textarea, { target: { value: 'edited reply' } });
    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe('edited reply');
    expect(commitMock.mock.calls[0][0].quotesEncoded).toBeUndefined();
  });

  it('被拦消息覆盖重发仅在引用正文未修改时透传 quote metadata', async () => {
    const encoded = '> <!-- cindy-composer-quote -->\n> quoted\n\nreply';
    const visible = '> quoted\n\nreply';
    const firstOverride = vi.fn(async () => {});
    const first = renderBox({
      initialText: visible,
      initialSubmitText: encoded,
      quotesEncoded: true,
      onCommitOverride: firstOverride,
    });
    fireEvent.click(first.sendBtn);
    await waitFor(() => expect(firstOverride).toHaveBeenCalledWith({
      text: encoded,
      attachments: [],
      quotesEncoded: true,
    }));
    first.unmount();

    const editedOverride = vi.fn(async () => {});
    const second = renderBox({
      initialText: visible,
      initialSubmitText: encoded,
      quotesEncoded: true,
      onCommitOverride: editedOverride,
    });
    fireEvent.change(second.textarea, { target: { value: 'edited reply' } });
    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(editedOverride).toHaveBeenCalledWith({ text: 'edited reply', attachments: [] }));
  });

  it('文本未修改时保留语义引用与 chip ranges，文本修改后丢弃', async () => {
    const agentReferences = [{
      kind: 'session' as const,
      start: 0,
      end: 13,
      href: 'cindy://session/source',
      sessionId: 'source',
    }];
    const ranges = {
      agentReferences,
      pastedTextRanges: [{ start: 0, end: 13, display: 'Pasted text (1 line)' }],
      slashCommandRanges: [] as [],
    };
    const first = renderBox({ initialText: 'original text', ...ranges });
    fireEvent.click(first.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      text: 'original text',
      agentReferences,
      pastedTextRanges: ranges.pastedTextRanges,
      slashCommandRanges: [],
    });
    first.unmount();

    vi.clearAllMocks();
    const second = renderBox({ initialText: 'original text', ...ranges });
    fireEvent.change(second.textarea, { target: { value: 'edited text' } });
    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].agentReferences).toBeUndefined();
    expect(commitMock.mock.calls[0][0].pastedTextRanges).toBeUndefined();
    expect(commitMock.mock.calls[0][0].slashCommandRanges).toBeUndefined();
  });

  it('未确认的 /skill: 散文被用户删掉前缀后不再静默改回 runtime 名', async () => {
    const box = renderBox({
      initialText: '/skill:unknown is prose',
      slashCommandRanges: [],
    });
    fireEvent.change(box.textarea, { target: { value: '/unknown is prose' } });
    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe('/unknown is prose');
    expect(commitMock.mock.calls[0][0].slashCommandRanges).toBeUndefined();
  });

  it('后文已确认的命令 range 不会让首行未确认的 /skill: 散文被改回', async () => {
    const original = '/skill:unknown\n/help later';
    const helpStart = original.indexOf('/help');
    const box = renderBox({
      initialText: original,
      initialSubmitText: original,
      slashCommandRanges: [{ start: helpStart, end: helpStart + 5 }],
    });
    fireEvent.change(box.textarea, { target: { value: '/unknown\n/help later' } });
    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe('/unknown\n/help later');
    expect(commitMock.mock.calls[0][0].slashCommandRanges).toBeUndefined();
  });

  it('已确认 range 覆盖的 Pi skill 编辑后仍恢复 runtime 名', async () => {
    const box = renderBox({
      initialText: '/git please',
      initialSubmitText: '/skill:git please',
      slashCommandRanges: [{ start: 0, end: 10 }],
    });
    fireEvent.change(box.textarea, { target: { value: '/git review' } });
    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe('/skill:git review');
    expect(commitMock.mock.calls[0][0].slashCommandRanges).toEqual([{ start: 0, end: 10 }]);
  });

  it('引用 marker 落库坐标仍能恢复可见 /git',
    async () => {
    const wire = [
      '> <!-- cindy-composer-quote -->',
      '> quoted',
      '',
      '/skill:git follow-up',
    ].join('\n');
    const skillStart = wire.indexOf('/skill:git');
    const box = renderBox({
      initialText: 'quoted\n\n/git follow-up',
      initialSubmitText: wire,
      quotesEncoded: true,
      slashCommandRanges: [{ start: skillStart, end: skillStart + 10 }],
    });
    fireEvent.change(box.textarea, { target: { value: 'quoted\n\n/git please' } });
    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].text).toBe('quoted\n\n/skill:git please');
  });

  it('被拦消息覆盖重发在文本未修改时透传语义引用与 chip ranges', async () => {
    const override = vi.fn(async () => {});
    const agentReferences = [{
      kind: 'session' as const,
      start: 0,
      end: 13,
      href: 'cindy://session/source',
      sessionId: 'source',
    }];
    const ranges = {
      agentReferences,
      pastedTextRanges: [{ start: 0, end: 13, display: 'Pasted text (1 line)' }],
      slashCommandRanges: [] as [],
    };
    const box = renderBox({
      initialText: 'original text',
      onCommitOverride: override,
      ...ranges,
    });
    fireEvent.click(box.sendBtn);
    await waitFor(() =>
      expect(override).toHaveBeenCalledWith({
        text: 'original text',
        attachments: [],
        agentReferences,
        pastedTextRanges: ranges.pastedTextRanges,
        slashCommandRanges: [],
      }),
    );
  });

  it('提交挂起期间重复点发送不会二次提交(同步 ref 防重入)', async () => {
    let release: () => void = () => {};
    commitMock.mockImplementationOnce(
      () => new Promise<void>((r) => { release = r; }),
    );
    const { props, sendBtn } = renderBox();
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    expect(commitMock).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
  });

  it('空文本(无附件)发送按钮禁用', () => {
    const { textarea, sendBtn } = renderBox();
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(sendBtn.disabled).toBe(true);
    expect(commitMock).not.toHaveBeenCalled();
  });

  it('提交失败:toast 报错、保持编辑态(不 onSent),可重试', async () => {
    commitMock.mockRejectedValueOnce(new Error('boom'));
    const { props, sendBtn } = renderBox();
    fireEvent.click(sendBtn);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editFailed'),
    );
    expect(props.onSent).not.toHaveBeenCalled();
    fireEvent.click(sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(2));
  });
});

describe('UserMessageEditBox — 运行中发送(停止时机在发送时刻)', () => {
  it('running 时点发送:先 onRequestStop,不提交;sessionRunning 翻 false 后接力提交', async () => {
    const { props, sendBtn, rerender } = renderBox({ sessionRunning: true });
    fireEvent.click(sendBtn);

    expect(props.onRequestStop).toHaveBeenCalledTimes(1);
    expect(commitMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, { ...props, sessionRunning: false }));
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
  });

  it('等待停止超时(15s):toast 报错、退回编辑态、不提交', async () => {
    vi.useFakeTimers();
    const { props, sendBtn } = renderBox({ sessionRunning: true });
    fireEvent.click(sendBtn);
    expect(props.onRequestStop).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editStopTimeout');
    expect(commitMock).not.toHaveBeenCalled();
    expect(props.onSent).not.toHaveBeenCalled();
    expect(sendBtn.disabled).toBe(false);
  });

  it('running 时进入编辑不触发 preview;翻 false 后重跑 preview 补提示', async () => {
    const { props, rerender } = renderBox({ sessionRunning: true });
    expect(previewMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, { ...props, sessionRunning: false }));
    await waitFor(() => expect(previewMock).toHaveBeenCalledTimes(1));
  });
});

describe('UserMessageEditBox — 取消与键盘', () => {
  it('运行中取消不中断任务:onCancel 触发,不 stop、不提交(中断只发生在发送时刻)', () => {
    const { props, cancelBtn } = renderBox({ sessionRunning: true });
    fireEvent.click(cancelBtn);
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onRequestStop).not.toHaveBeenCalled();
    expect(commitMock).not.toHaveBeenCalled();
  });


  it('Enter 提交,Shift+Enter 不提交,IME 组合中的 Enter 不提交,Esc 取消', async () => {
    const { props, textarea } = renderBox();
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(commitMock).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
    expect(commitMock).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(props.onCancel).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
  });

  it('preview 报告文件改动时渲染回滚提示', async () => {
    previewMock.mockResolvedValueOnce({
      canRewind: true,
      filesChanged: ['a.ts', 'b.ts'],
      insertions: 3,
      deletions: 1,
    });
    const { findByText } = renderBox();
    expect(await findByText('chat.userMessage.editRollbackHint')).toBeTruthy();
  });

  it('preview 为 conversation-only 时明确提示文件不会恢复', async () => {
    previewMock.mockResolvedValueOnce({
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });
    const { findByText } = renderBox();
    expect(await findByText('chat.userMessage.editConversationOnlyHint')).toBeTruthy();
  });

  it('conversation-only 发送把 allowFileRestore=false 传到 rewind commit', async () => {
    previewMock.mockResolvedValueOnce({
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });
    const { findByText, sendBtn } = renderBox();
    await findByText('chat.userMessage.editConversationOnlyHint');
    fireEvent.click(sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      allowFileRestore: false,
    });
  });
});

describe('UserMessageEditBox — 未提交修改', () => {
  it('重新挂载后恢复修改，提交失败仍保留，提交成功后清理', async () => {
    const first = renderBox();
    fireEvent.change(first.textarea, { target: { value: 'unsent edit' } });
    first.unmount();

    const second = renderBox();
    expect(second.textarea.value).toBe('unsent edit');
    commitMock.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editFailed'));
    expect(readUserMessageEditDraft('sess-1', 'msg-1')).toBe('unsent edit');

    fireEvent.click(second.sendBtn);
    await waitFor(() => expect(second.props.onSent).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[1][0].text).toBe('unsent edit');
    expect(readUserMessageEditDraft('sess-1', 'msg-1')).toBeUndefined();
  });

  it('提交期间卸载，成功后仍清理修改', async () => {
    let release: () => void = () => {};
    commitMock.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const box = renderBox();
    fireEvent.change(box.textarea, { target: { value: 'sent while away' } });
    fireEvent.click(box.sendBtn);
    box.unmount();
    expect(readUserMessageEditDraft('sess-1', 'msg-1')).toBe('sent while away');
    await act(async () => release());
    expect(readUserMessageEditDraft('sess-1', 'msg-1')).toBeUndefined();
  });

  it('sessionId 从草稿键切到真实会话 ID 时修改随之迁移', () => {
    const box = renderBox({ sessionId: 'draft-key' });
    fireEvent.change(box.textarea, { target: { value: 'edited during creation' } });
    box.rerender(createElement(UserMessageEditBox, { ...box.props, sessionId: 'real-session' }));
    expect(readUserMessageEditDraft('draft-key', 'msg-1')).toBeUndefined();
    expect(readUserMessageEditDraft('real-session', 'msg-1')).toBe('edited during creation');
  });

  it('等待发送时目标不再可编辑：不停止新一轮、不提交，保留修改并退回编辑态', () => {
    const box = renderBox({ isPendingPersist: true });
    fireEvent.change(box.textarea, { target: { value: 'unsent edit' } });
    fireEvent.click(box.sendBtn);
    expect(box.sendBtn.disabled).toBe(true);

    box.rerender(createElement(UserMessageEditBox, {
      ...box.props,
      isPendingPersist: false,
      sessionRunning: true,
      sendBlockedReason: 'not latest',
    }));
    expect(toast.error).toHaveBeenCalledWith('not latest');
    expect(box.props.onRequestStop).not.toHaveBeenCalled();
    expect(commitMock).not.toHaveBeenCalled();
    expect(box.sendBtn.disabled).toBe(false);
    expect(box.textarea.value).toBe('unsent edit');
  });
});

describe('UserMessageEditBox — 未落库消息(isPendingPersist)等待接力', () => {
  it('未落库时点发送先等落库确认(不提前 stop/提交),落库后运行中再 stop → idle 后提交', async () => {
    const { props, textarea, sendBtn, rerender } = renderBox({
      isPendingPersist: true,
      sessionRunning: true,
    });
    expect(previewMock).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: 'edited before send' } });
    fireEvent.click(sendBtn);
    expect(props.onRequestStop).not.toHaveBeenCalled();
    expect(commitMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, { ...props, isPendingPersist: false, sessionRunning: true }));
    expect(props.onRequestStop).toHaveBeenCalledTimes(1);
    expect(commitMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, { ...props, isPendingPersist: false, sessionRunning: false }));
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      text: 'edited before send',
    });
    expect(commitMock.mock.calls[0][0].onSessionRunning).toBeUndefined();
    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
  });

  it('未落库转正时 renderer 仍观察到 idle:直接提交并透传 onSessionRunning 兜底 main running 尾差', async () => {
    const { props, sendBtn, rerender } = renderBox({
      isPendingPersist: true,
      sessionRunning: false,
    });
    expect(previewMock).not.toHaveBeenCalled();

    fireEvent.click(sendBtn);
    expect(props.onRequestStop).not.toHaveBeenCalled();
    expect(commitMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, { ...props, isPendingPersist: false, sessionRunning: false }));
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0].onSessionRunning).toBe(props.onRequestStop);
    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
  });

  it('未落库等待超时(15s):报 editPendingPersist(非 editNotLast),退回编辑态保留文本', () => {
    vi.useFakeTimers();
    const { props, sendBtn } = renderBox({ isPendingPersist: true, sessionRunning: false });
    fireEvent.click(sendBtn);
    expect(commitMock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editPendingPersist');
    expect(commitMock).not.toHaveBeenCalled();
    expect(props.onSent).not.toHaveBeenCalled();
    expect(sendBtn.disabled).toBe(false);
  });

  it('未落库等待期间 sessionId 从草稿键切到真实会话 ID:落库后用真实 sessionId 提交修改文本', async () => {
    const { props, textarea, sendBtn, rerender } = renderBox({
      sessionId: 'draft-key-1',
      messageClientId: 'msg-deferred-1',
      isPendingPersist: true,
      sessionRunning: false,
    });
    fireEvent.change(textarea, { target: { value: 'edited during creation' } });
    fireEvent.click(sendBtn);
    expect(commitMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, {
      ...props,
      sessionId: 'real-child-session-1',
      isPendingPersist: true,
      sessionRunning: false,
    }));
    expect(commitMock).not.toHaveBeenCalled();

    rerender(createElement(UserMessageEditBox, {
      ...props,
      sessionId: 'real-child-session-1',
      isPendingPersist: false,
      sessionRunning: false,
    }));
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    expect(commitMock.mock.calls[0][0]).toMatchObject({
      sessionId: 'real-child-session-1',
      clientId: 'msg-deferred-1',
      text: 'edited during creation',
    });
    await waitFor(() => expect(props.onSent).toHaveBeenCalledTimes(1));
  });

  it('提交抛 EDIT_MESSAGE_NOT_PERSISTED 时报 editPendingPersist 而非 editNotLast', async () => {
    commitMock.mockRejectedValueOnce(new ApiError('EDIT_MESSAGE_NOT_PERSISTED', 0, 'not persisted'));
    const { props, sendBtn } = renderBox();
    fireEvent.click(sendBtn);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editPendingPersist'),
    );
    expect(props.onSent).not.toHaveBeenCalled();
  });
});

describe('UserMessageEditBox — 附件与图片粘贴', () => {
  const originalImage = {
    url: 'xdt-image://cache/a.png',
    mimeType: 'image/png',
    originalName: 'a.png',
  };

  function stubElectron() {
    const api = {
      getFilePath: vi.fn(() => ''),
      cacheImageFromBuffer: vi.fn(async () => ({ url: 'xdt-image://cache/pasted.png' })),
      cleanupCachedImages: vi.fn(async () => undefined),
      cleanupStagedChatAttachments: vi.fn(async () => undefined),
    };
    (window as unknown as { electronAPI: typeof api }).electronAPI = api;
    return api;
  }

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('原消息的图片与文件在编辑框里可见', async () => {
    const box = renderBox({
      images: [originalImage],
      files: [{ name: 'notes.md', path: '/repo/notes.md' }],
    });
    await waitFor(() => expect(box.container.querySelectorAll('img').length).toBe(1));
    expect(box.container.textContent).toContain('notes.md');
  });

  it('粘贴图片后成为附件并随重发提交', async () => {
    stubElectron();
    const box = renderBox({ initialText: 'hi' });
    expect(box.container.querySelectorAll('img').length).toBe(0);

    const image = new File(['fixture'], 'shot.png', { type: 'image/png' });
    fireEvent.paste(box.textarea, {
      clipboardData: {
        items: [{ kind: 'file', type: image.type, getAsFile: () => image }],
        getData: () => '',
      },
    });

    await waitFor(() => expect(box.container.querySelectorAll('img').length).toBe(1));
    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    const attachments = commitMock.mock.calls[0][0].attachments as Array<Record<string, unknown>>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      category: 'image',
      url: 'xdt-image://cache/pasted.png',
      mimeType: 'image/png',
    });
  });

  it('删除原有图片后重发不再带上它', async () => {
    stubElectron();
    const box = renderBox({
      images: [originalImage],
      files: [{ name: 'notes.md', path: '/repo/notes.md' }],
    });
    await waitFor(() => expect(box.container.querySelectorAll('img').length).toBe(1));

    fireEvent.click(box.getByLabelText('Remove a.png'));
    fireEvent.click(box.sendBtn);

    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    const attachments = commitMock.mock.calls[0][0].attachments as Array<Record<string, unknown>>;
    expect(attachments.map((file) => file.name)).toEqual(['notes.md']);
  });

  it('删除原消息附件时不删磁盘缓存与暂存文件', async () => {
    const api = stubElectron();
    const box = renderBox({
      images: [originalImage],
      files: [{ name: 'setup.exe', path: '/cache/setup.exe.bin' }],
    });
    await waitFor(() => expect(box.container.querySelectorAll('img').length).toBe(1));

    fireEvent.click(box.getByLabelText('Remove a.png'));
    fireEvent.click(box.getByLabelText('Remove setup.exe'));

    expect(api.cleanupCachedImages).not.toHaveBeenCalled();
    expect(api.cleanupStagedChatAttachments).not.toHaveBeenCalled();
  });

  it('标注源探测完成前不能发送，完成后原附件随重发提交', async () => {
    stubElectron();
    const annotated = {
      url: 'xdt-image://cache/a.png',
      mimeType: 'image/png',
      originalName: 'a.png',
      annotationSourceUrl: 'xdt-image://cache/source.png',
      annotationStrokes: [{ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }],
    };
    let resolveProbe!: (value: typeof annotated[]) => void;
    const probeMock = dropMissingAnnotationSources as unknown as ReturnType<typeof vi.fn>;
    probeMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveProbe = resolve as typeof resolveProbe; }),
    );

    const box = renderBox({
      images: [annotated],
      files: [{ name: 'notes.md', path: '/repo/notes.md' }],
    });
    await act(async () => {});
    expect(box.sendBtn.disabled).toBe(true);

    resolveProbe([annotated]);
    await waitFor(() => expect(box.container.querySelectorAll('img').length).toBe(1));
    await waitFor(() => expect(box.sendBtn.disabled).toBe(false));

    fireEvent.click(box.sendBtn);
    await waitFor(() => expect(commitMock).toHaveBeenCalledTimes(1));
    const attachments = commitMock.mock.calls[0][0].attachments as Array<Record<string, unknown>>;
    expect(attachments.map((file) => file.name)).toEqual(['a.png', 'notes.md']);
  });
});
