import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('@/lib/sessionService', () => ({
  rewindCommit: vi.fn(),
}));
vi.mock('@/lib/makerTransport', () => ({
  listMessagesFor: vi.fn(async () => []),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { sendMessage: vi.fn(), dropMessagesFromClientId: vi.fn() },
}));
vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  areAttachedFileSnapshotsEqual: vi.fn(() => false),
  captureDraftRecoveryScope: vi.fn(() => ({
    flush: vi.fn(),
    get: vi.fn(() => undefined),
    clearVoiceDictation: vi.fn(),
    save: vi.fn(),
  })),
  draftHasContent: vi.fn(() => false),
  saveDraft: vi.fn(),
  plainTextToTiptapDoc: vi.fn((s: string) => ({ type: 'doc', text: s })),
  tiptapDocHasContent: vi.fn((doc: unknown) => Boolean(doc)),
}));
vi.mock('@/lib/httpClient', () => ({
  ApiError: class ApiError extends Error {
    code: string;
    status: number;
    constructor(code: string, status: number, message: string) {
      super(message);
      this.code = code;
      this.status = status;
    }
  },
}));

import {
  commitEditAndResend,
  commitEditAndResendWithRunningRetry,
  fetchLatestUserMessageClientIdViaDb,
  RUNNING_RETRY_DEFAULTS,
  type CommitEditAndResendDeps,
} from '@/lib/editLastUserMessage';
import { listMessagesFor as listMessagesMock } from '@/lib/makerTransport';
import { ApiError } from '@/lib/httpClient';
import { formatQuoteForSend } from '@/lib/chatQuotes';
import type { Session } from '@/lib/ccAgent.types';

const SESSION_ID = 'sess-1';
const CLIENT_ID = 'msg-42';

function fakeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: SESSION_ID,
    model: 'claude-sonnet-4-6',
    effort: 'high',
    permissionMode: 'default',
    workingDir: '/repo/from-session',
    sdkSessionId: 'sdk-new',
    updatedAt: '2026-07-03T00:00:00.000Z',
    userSendAt: '2026-07-03T00:00:00.000Z',
    ...overrides,
  } as Session;
}

function makeDeps(
  session: Session = fakeSession(),
  { dispatchResult = true }: { dispatchResult?: boolean } = {},
): {
  deps: CommitEditAndResendDeps;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      rewindCommit: vi.fn(async () => {
        calls.push('rewindCommit');
        return session;
      }),
      emitPatch: vi.fn(() => {
        calls.push('emitPatch');
      }) as unknown as CommitEditAndResendDeps['emitPatch'],
      dropMessagesFromClientId: vi.fn(() => {
        calls.push('drop');
      }),
      sendMessage: vi.fn(async () => {
        calls.push('send');
        return dispatchResult;
      }) as unknown as CommitEditAndResendDeps['sendMessage'],
      saveDraftFallback: vi.fn(() => {
        calls.push('saveDraftFallback');
      }),
      hasPendingQueue: vi.fn(() => false),
      fetchLatestUserMessageClientId: vi.fn(async () => CLIENT_ID),
    },
  };
}

describe('commitEditAndResend', () => {
  it('空文本 + 无附件:拒绝执行,rewindCommit 不被调用(避免"只回退没重发")', async () => {
    const { deps } = makeDeps();
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: '   ', fallbackWorkingDir: '/repo' },
        deps,
      ),
    ).rejects.toThrow();
    expect(deps.rewindCommit).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('happy path:rewindCommit → emitPatch → drop → send 顺序执行,send 用 session 行的设置', async () => {
    const { deps, calls } = makeDeps();
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'edited text', fallbackWorkingDir: '/repo-fallback' },
        deps,
      ),
    ).resolves.toBe(true);

    expect(calls).toEqual(['rewindCommit', 'emitPatch', 'drop', 'send']);
    expect(deps.rewindCommit).toHaveBeenCalledWith(SESSION_ID, CLIENT_ID);
    expect(deps.dropMessagesFromClientId).toHaveBeenCalledWith(SESSION_ID, CLIENT_ID);

    const sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[0]).toBe(SESSION_ID);
    expect(sendArgs[1]).toBe('edited text');
    expect(sendArgs[2]).toBe('claude-sonnet-4-6');
    expect(sendArgs[3]).toBe('high');
    expect(sendArgs[4]).toBe('default');
    expect(sendArgs[5]).toBe('/repo/from-session');
    expect(sendArgs[6]).toBeUndefined();

    const patchArgs = (deps.emitPatch as unknown as Mock).mock.calls[0];
    expect(patchArgs[0]).toBe(SESSION_ID);
    expect(patchArgs[1]).toMatchObject({
      sdkSessionId: 'sdk-new',
      contextTokens: 0,
      contextWindow: 0,
    });
  });

  it('conversation-only preview binds rewindCommit to skip file restore', async () => {
    const { deps } = makeDeps();
    await commitEditAndResend(
      {
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: 'edited text',
        fallbackWorkingDir: '/repo',
        allowFileRestore: false,
      },
      deps,
    );
    expect(deps.rewindCommit).toHaveBeenCalledWith(SESSION_ID, CLIENT_ID, {
      allowFileRestore: false,
    });
  });

  it('原消息 quotesEncoded 时重发透传标志(opts 第 9 参);未带时不注入', async () => {
    const { deps } = makeDeps();
    await commitEditAndResend(
      {
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: '> quoted\n\nbody',
        fallbackWorkingDir: '/repo',
        quotesEncoded: true,
      },
      deps,
    );
    let sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[8]).toEqual({ quotesEncoded: true });

    const { deps: deps2 } = makeDeps();
    await commitEditAndResend(
      { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'plain', fallbackWorkingDir: '/repo' },
      deps2,
    );
    sendArgs = (deps2.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[8]).toBeUndefined();
  });

  it('原消息语义引用与 chip ranges 由编辑框确认未修改后透传到重发 opts', async () => {
    const { deps } = makeDeps();
    const agentReferences = [{
      kind: 'session' as const,
      start: 0,
      end: 11,
      href: 'cindy://session/source',
      sessionId: 'source',
    }];
    const pastedTextRanges = [{ start: 0, end: 11, display: 'Pasted text (1 line)' }];
    await commitEditAndResend(
      {
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: 'pasted body',
        fallbackWorkingDir: '/repo',
        agentReferences,
        pastedTextRanges,
        slashCommandRanges: [],
      },
      deps,
    );
    const sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[8]).toEqual({ agentReferences, pastedTextRanges, slashCommandRanges: [] });
  });

  it('session 行 workingDir 为 null 时回落到 fallbackWorkingDir', async () => {
    const { deps } = makeDeps(fakeSession({ workingDir: null }));
    await commitEditAndResend(
      { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'hi', fallbackWorkingDir: '/repo-fallback' },
      deps,
    );
    const sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[5]).toBe('/repo-fallback');
  });

  it('原消息附件被原样重建重发(图片 url + 文件路径保留);纯附件无文本也允许发送', async () => {
    const { deps } = makeDeps();
    await commitEditAndResend(
      {
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: '',
        images: [{ url: 'xdt-image://cache/a.png', mimeType: 'image/png', originalName: 'a.png' }],
        files: [{ name: 'notes.md', path: '/repo/notes.md' }],
        fallbackWorkingDir: '/repo',
      },
      deps,
    );
    const sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    const attachments = sendArgs[6] as Array<Record<string, unknown>>;
    expect(attachments).toHaveLength(2);
    expect(attachments[0]).toMatchObject({
      category: 'image',
      url: 'xdt-image://cache/a.png',
      mimeType: 'image/png',
    });
    expect(attachments[1]).toMatchObject({ name: 'notes.md', path: '/repo/notes.md' });
  });

  it('重发入队成功:不落草稿兜底', async () => {
    const { deps } = makeDeps(fakeSession(), { dispatchResult: true });
    await commitEditAndResend(
      { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'ok', fallbackWorkingDir: '/repo' },
      deps,
    );
    expect(deps.saveDraftFallback).not.toHaveBeenCalled();
  });

  it('重发入队失败:rewind 已 commit,编辑文本 + 附件落 composer 草稿兜底', async () => {
    const { deps, calls } = makeDeps(fakeSession(), { dispatchResult: false });
    await commitEditAndResend(
      {
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: 'precious edit',
        files: [{ name: 'notes.md', path: '/repo/notes.md' }],
        fallbackWorkingDir: '/repo',
      },
      deps,
    );
    expect(calls).toEqual(['rewindCommit', 'emitPatch', 'drop', 'send', 'saveDraftFallback']);
    const [sid, document, attachments] = (deps.saveDraftFallback as unknown as Mock).mock.calls[0] as [
      string,
      Record<string, unknown>,
      Array<Record<string, unknown>>,
    ];
    expect(sid).toBe(SESSION_ID);
    expect(document).toEqual({ type: 'doc', text: 'precious edit' });
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ name: 'notes.md', path: '/repo/notes.md' });
  });

  it('quoted 消息重发失败:兜底草稿按正文顺序还原 inline quote chip', async () => {
    const { deps } = makeDeps(fakeSession(), { dispatchResult: false });
    await commitEditAndResend(
      {
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: [
          formatQuoteForSend({ text: 'quoted line', sourcePath: 'src/a.ts' }),
          'edited body',
          formatQuoteForSend({ text: 'second' }),
          'second reply',
        ].join('\n\n'),
        fallbackWorkingDir: '/repo',
        quotesEncoded: true,
      },
      deps,
    );
    const [, document] = (deps.saveDraftFallback as unknown as Mock).mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(document).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerQuote',
              attrs: {
                text: 'quoted line',
                sourcePath: 'src/a.ts',
                startLine: null,
                endLine: null,
              },
            },
            { type: 'text', text: 'edited body' },
            {
              type: 'composerQuote',
              attrs: { text: 'second', sourcePath: null, startLine: null, endLine: null },
            },
            { type: 'text', text: 'second reply' },
          ],
        },
      ],
    });
  });

  it('旧版 markerless quoted 消息重发失败:只还原前置引用并保留正文 blockquote', async () => {
    const { deps } = makeDeps(fakeSession(), { dispatchResult: false });
    await commitEditAndResend(
      {
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: '> first quote\n\nfirst reply\n\n> second quote\n\nsecond reply',
        fallbackWorkingDir: '/repo',
        quotesEncoded: true,
      },
      deps,
    );
    const [, document] = (deps.saveDraftFallback as unknown as Mock).mock.calls[0] as [
      string,
      {
        content?: Array<{
          content?: Array<{ type?: string; text?: string; attrs?: { text?: string } }>;
        }>;
      },
    ];
    const nodes = document.content?.flatMap((paragraph) => paragraph.content ?? []) ?? [];
    expect(nodes.filter((node) => node.type === 'composerQuote')).toEqual([
      expect.objectContaining({ attrs: expect.objectContaining({ text: 'first quote' }) }),
    ]);
    expect(nodes.filter((node) => node.type === 'text').map((node) => node.text).join('\n')).toContain(
      '> second quote',
    );
  });

  it('非 quoted 消息重发失败:兜底不注入 quotes(第 4 参 undefined)', async () => {
    const { deps } = makeDeps(fakeSession(), { dispatchResult: false });
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: '> manual md\n\nbody', fallbackWorkingDir: '/repo' },
        deps,
      ),
    ).resolves.toBe(false);
    const args = (deps.saveDraftFallback as unknown as Mock).mock.calls[0];
    expect(args[1]).toEqual({ type: 'doc', text: '> manual md\n\nbody' });
    expect(args).toHaveLength(3);
  });

  it('排队消息非空:在 rewindCommit 之前拦下(EDIT_QUEUE_NOT_EMPTY),整体未发生', async () => {
    const { deps } = makeDeps();
    (deps.hasPendingQueue as unknown as Mock).mockReturnValue(true);
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'edited', fallbackWorkingDir: '/repo' },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'EDIT_QUEUE_NOT_EMPTY' });
    expect(deps.rewindCommit).not.toHaveBeenCalled();
    expect(deps.dropMessagesFromClientId).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('DB 真值校验:目标不是最新 user 消息时拦下(EDIT_NOT_LAST_MESSAGE),不 rewind', async () => {
    const { deps } = makeDeps();
    (deps.fetchLatestUserMessageClientId as unknown as Mock).mockResolvedValue('msg-newer-99');
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'edited', fallbackWorkingDir: '/repo' },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'EDIT_NOT_LAST_MESSAGE' });
    expect(deps.rewindCommit).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('目标消息仍处于乐观未落库态(isPendingPersist)时抛 EDIT_MESSAGE_NOT_PERSISTED,不误报 EDIT_NOT_LAST_MESSAGE', async () => {
    const { deps } = makeDeps();
    deps.isMessagePendingPersist = vi.fn(() => true);
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'edited', fallbackWorkingDir: '/repo' },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'EDIT_MESSAGE_NOT_PERSISTED' });
    expect(deps.fetchLatestUserMessageClientId).not.toHaveBeenCalled();
    expect(deps.rewindCommit).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('DB 无任何已落库 user 消息(返回 null)时抛 EDIT_MESSAGE_NOT_PERSISTED,不误报「已有更新的消息」', async () => {
    const { deps } = makeDeps();
    (deps.fetchLatestUserMessageClientId as unknown as Mock).mockResolvedValue(null);
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'edited', fallbackWorkingDir: '/repo' },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'EDIT_MESSAGE_NOT_PERSISTED' });
    expect(deps.rewindCommit).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('rewindCommit 失败:不裁内存、不重发(整体未发生,调用方保持编辑态)', async () => {
    const { deps } = makeDeps();
    (deps.rewindCommit as unknown as Mock).mockRejectedValueOnce(new Error('SESSION_RUNNING'));
    await expect(
      commitEditAndResend(
        { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'x', fallbackWorkingDir: '/repo' },
        deps,
      ),
    ).rejects.toThrow('SESSION_RUNNING');
    expect(deps.dropMessagesFromClientId).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(deps.emitPatch).not.toHaveBeenCalled();
    expect(deps.saveDraftFallback).not.toHaveBeenCalled();
  });
});


describe('fetchLatestUserMessageClientIdViaDb', () => {
  beforeEach(() => { (listMessagesMock as unknown as Mock).mockReset(); (listMessagesMock as unknown as Mock).mockResolvedValue([]); });
  const listMock = listMessagesMock as unknown as Mock;
  const user = (id: string, ts: number) => ({ id: `row-${id}`, clientId: id, role: 'user', createdAt: ts });
  const tool = (id: string, ts: number) => ({ id: `row-${id}`, clientId: id, role: 'tool_use', createdAt: ts });

  it('最新页里有 user 行:取 (createdAt, id) 最大者', async () => {
    listMock.mockResolvedValueOnce([tool('t1', 300), user('u2', 200), user('u3', 250)]);
    await expect(fetchLatestUserMessageClientIdViaDb('s')).resolves.toBe('u3');
  });

  it('工具密集长 turn:最新一页全是非 user 行时向老页翻页,不误判(bot review 回归)', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => tool(`t${i}`, 1000 - i));
    const page2 = [tool('t99', 900), user('u-latest', 890), user('u-old', 880)];
    listMock.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);
    await expect(fetchLatestUserMessageClientIdViaDb('s')).resolves.toBe('u-latest');
    expect(listMock.mock.calls[1][1]).toMatchObject({ before: 'row-t49' });
  });

  it('翻尽所有页都没有 user 行 → null(调用方 fail-closed)', async () => {
    listMock.mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => tool(`a${i}`, 500 - i)));
    listMock.mockResolvedValueOnce([tool('b1', 10)]);
    await expect(fetchLatestUserMessageClientIdViaDb('s')).resolves.toBeNull();
  });

  it.each([
    ['[UI_ACTION_TRIGGER] plain text', { id: 'row-syn', clientId: 'syn-1', role: 'user', createdAt: 300, content: '[UI_ACTION_TRIGGER] Continue.' }],
    ['[UI_ACTION_TRIGGER] object content', { id: 'row-syn-obj', clientId: 'syn-2', role: 'user', createdAt: 300, content: { text: '[UI_ACTION_TRIGGER] Continue.' } }],
    ['[UI_ACTION_TRIGGER] JSON string', { id: 'row-syn-json', clientId: 'syn-3', role: 'user', createdAt: 300, content: JSON.stringify({ text: '[UI_ACTION_TRIGGER] Continue.' }) }],
    ['silent-stop autoResume row', { id: 'row-auto', clientId: 'auto-1', role: 'user', createdAt: 300, content: '继续', agentMeta: { autoResume: true } }],
    ['answered async question row', { id: 'row-qa', clientId: 'question-reply:answered:q1', role: 'user', createdAt: 300, content: 'answer' }],
    ['subagent internal user row', { id: 'row-sub', clientId: 'sub-1', role: 'user', createdAt: 300, content: 'sub prompt', agentMeta: { parentUuid: 'toolu_01ABCDEF' } }],
  ] as const)('跳过隐藏的 %s，仍返回最后一条真实可见 user 消息', async (_label, hiddenRow) => {
    listMock.mockResolvedValueOnce([hiddenRow, user('u-visible', 200)]);
    await expect(fetchLatestUserMessageClientIdViaDb('s')).resolves.toBe('u-visible');
  });

  it('最新一页只有隐藏续跑 user 行时继续向老页翻页，并仍能识别更新的真实可见 user 行', async () => {
    const hiddenPage = Array.from({ length: 50 }, (_, i) => ({
      id: `row-h${i}`,
      clientId: `syn-${i}`,
      role: 'user',
      createdAt: 1000 - i,
      content: { text: '[UI_ACTION_TRIGGER] Continue.' },
    }));
    const olderPage = [
      user('u-visible-newer', 890),
      user('u-visible-older', 880),
    ];
    listMock.mockResolvedValueOnce(hiddenPage).mockResolvedValueOnce(olderPage);
    await expect(fetchLatestUserMessageClientIdViaDb('s')).resolves.toBe('u-visible-newer');
    expect(listMock.mock.calls[1][1]).toMatchObject({ before: 'row-h49' });
  });
});

describe('commitEditAndResendWithRunningRetry', () => {
  const OPTS = { sessionId: SESSION_ID, clientId: CLIENT_ID, text: 'x', fallbackWorkingDir: '/repo' };
  const running = () => new ApiError('SESSION_RUNNING', 0, 'turn in flight');

  it('SESSION_RUNNING 重试后成功(stop 尾差场景),sleep 走注入假时钟且首次撞到时触发一次 onSessionRunning', async () => {
    const { deps } = makeDeps();
    (deps.rewindCommit as unknown as Mock)
      .mockRejectedValueOnce(running())
      .mockRejectedValueOnce(running());
    const sleeps: number[] = [];
    const onSessionRunning = vi.fn();
    await commitEditAndResendWithRunningRetry({ ...OPTS, onSessionRunning }, deps, {
      attempts: 4,
      delayMs: 250,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(deps.rewindCommit).toHaveBeenCalledTimes(3);
    expect(onSessionRunning).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([250, 250]);
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('重试耗尽仍 SESSION_RUNNING → 抛出,未发生重发', async () => {
    const { deps } = makeDeps();
    (deps.rewindCommit as unknown as Mock).mockRejectedValue(running());
    await expect(
      commitEditAndResendWithRunningRetry(OPTS, deps, { attempts: 2, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(deps.rewindCommit).toHaveBeenCalledTimes(3);
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('默认重试预算 ≈ 15s,与 EditBox 停止等待兜底同量级(stopSession 乐观清 isStreaming,慢停止全靠这里扛)', () => {
    const span = RUNNING_RETRY_DEFAULTS.attempts * RUNNING_RETRY_DEFAULTS.delayMs;
    expect(span).toBeGreaterThanOrEqual(14_000);
    expect(span).toBeLessThanOrEqual(16_000);
  });

  it('非 SESSION_RUNNING 错误不重试,原样抛出', async () => {
    const { deps } = makeDeps();
    (deps.rewindCommit as unknown as Mock).mockRejectedValue(
      new ApiError('NO_LIVE_QUERY', 0, 'not active'),
    );
    await expect(
      commitEditAndResendWithRunningRetry(OPTS, deps, { attempts: 4, sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'NO_LIVE_QUERY' });
    expect(deps.rewindCommit).toHaveBeenCalledTimes(1);
  });
});

describe('意识发送期展开(ghost-summon-card:编辑重发不叠双份指令)', () => {
  it('expandForSend 只作用于发出去的文本;fallback 草稿存用户编辑原文', async () => {
    const { deps } = makeDeps(fakeSession(), { dispatchResult: false });
    deps.expandForSend = vi.fn((text: string) => `${text}\n\n[意识指令] fake-directive`);
    await commitEditAndResend(
      { sessionId: SESSION_ID, clientId: CLIENT_ID, text: '$画图 一只猫', fallbackWorkingDir: '/repo' },
      deps,
    );

    const sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[1]).toBe('$画图 一只猫\n\n[意识指令] fake-directive');
    const draftArgs = (deps.saveDraftFallback as unknown as Mock).mock.calls[0];
    expect(draftArgs[1]).toEqual({ type: 'doc', text: '$画图 一只猫' });
  });

  it('未注入 expandForSend(默认实现)在无 electronAPI 环境安全退化为原文', async () => {
    const { deps } = makeDeps();
    await commitEditAndResend(
      { sessionId: SESSION_ID, clientId: CLIENT_ID, text: '$画图 x', fallbackWorkingDir: '/repo' },
      deps,
    );
    const sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[1]).toBe('$画图 x');
  });

  it('literalText 重发跳过 expandForSend,透传 literalText 并在失败兜底时保留标记', async () => {
    const { deps } = makeDeps(fakeSession(), { dispatchResult: false });
    deps.expandForSend = vi.fn((text: string) => `${text}\n\n[意识指令] fake-directive`);
    await expect(
      commitEditAndResend(
        {
          sessionId: SESSION_ID,
          clientId: CLIENT_ID,
          text: '/compact explain this command',
          fallbackWorkingDir: '/repo',
          literalText: true,
          slashCommandRanges: [],
        },
        deps,
      ),
    ).resolves.toBe(false);

    expect(deps.expandForSend).not.toHaveBeenCalled();
    const sendArgs = (deps.sendMessage as unknown as Mock).mock.calls[0];
    expect(sendArgs[1]).toBe('/compact explain this command');
    expect(sendArgs[8]).toEqual({ literalText: true, slashCommandRanges: [] });
    const draftArgs = (deps.saveDraftFallback as unknown as Mock).mock.calls[0];
    expect(draftArgs[1]).toEqual({ type: 'doc', text: '/compact explain this command' });
    expect(draftArgs[4]).toEqual({ literalText: true });
  });
});
