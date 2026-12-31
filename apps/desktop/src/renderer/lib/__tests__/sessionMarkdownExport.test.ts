import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listMessagesFor: vi.fn(),
  getSession: vi.fn(),
  saveMarkdownFile: vi.fn<
    (params: {
      sessionId: string;
      defaultFileName?: string;
      content: string;
    }) => Promise<{ status: 'ok' | 'canceled' | 'aborted' }>
  >(),
}));

vi.mock('@/lib/makerTransport', () => ({
  listMessagesFor: mocks.listMessagesFor,
}));

vi.mock('@/lib/sessionService', () => ({
  get: mocks.getSession,
  forkAtMessage: vi.fn(),
}));

import {
  setDataOwnerGeneration,
  __testing as dataOwnerTesting,
} from '@/contexts/dataOwnerGeneration';
import type { Message, Session } from '@/lib/ccAgent.types';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import {
  closeUnclosedCodeFences,
  exportSessionMarkdown,
  formatExportableMarkdownSection,
} from '../sessionMarkdownExport';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    userId: 'user-1',
    title: 'Design Review',
    workingDir: null,
    workspaceKind: 'dialogue',
    model: 'claude-sonnet-4-6',
    effort: 'high',
    permissionMode: 'ask',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    clientId: 'client-1',
    sessionId: 'session-1',
    role: 'user',
    content: 'hello',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-12-31T00:00:00.000Z',
    ...overrides,
  };
}

const t = (key: string): string => {
  if (key === 'ccAgent.common.unnamedSession') return '未命名任务';
  return key;
};

describe('closeUnclosedCodeFences', () => {
  it('closes unclosed backtick and tilde fences with matching length', () => {
    expect(closeUnclosedCodeFences('Here:\n```ts\nconst x = 1;')).toBe(
      'Here:\n```ts\nconst x = 1;\n```',
    );
    expect(closeUnclosedCodeFences('````markdown\n```js\n1\n```')).toBe(
      '````markdown\n```js\n1\n```\n````',
    );
    expect(closeUnclosedCodeFences('~~~py\nprint(1)')).toBe('~~~py\nprint(1)\n~~~');
  });

  it('leaves closed fences and inline triple backticks untouched', () => {
    const closed = '```js\nconsole.log(1)\n```';
    expect(closeUnclosedCodeFences(closed)).toBe(closed);
    const inline = '```inline code```';
    expect(closeUnclosedCodeFences(inline)).toBe(inline);
  });
});

describe('formatExportableMarkdownSection', () => {
  it('excludes rewound, synthetic, subagent, tool, thinking, and system card rows', () => {
    const rewound: Message & { rewindAt: number } = {
      ...makeMessage({ content: 'rolled back' }),
      rewindAt: 1700000000000,
    };
    expect(formatExportableMarkdownSection(rewound)).toBeNull();

    expect(
      formatExportableMarkdownSection(
        makeMessage({ content: '[UI_ACTION_TRIGGER] The previous turn errored partway through.' }),
      ),
    ).toBeNull();
    expect(
      formatExportableMarkdownSection(
        makeMessage({
          clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1:1`,
          content: 'internal answer',
        }),
      ),
    ).toBeNull();
    expect(
      formatExportableMarkdownSection(
        makeMessage({ content: 'resume', agentMeta: { autoResume: true } }),
      ),
    ).toBeNull();
    expect(
      formatExportableMarkdownSection(
        makeMessage({
          role: 'assistant',
          content: 'subagent detail',
          agentMeta: { parentUuid: 'toolu_01ABCDEF' },
        }),
      ),
    ).toBeNull();
    expect(
      formatExportableMarkdownSection(makeMessage({ role: 'tool_use', content: { toolName: 'Bash' } })),
    ).toBeNull();
    expect(
      formatExportableMarkdownSection(makeMessage({ role: 'thinking', content: { text: 'secret thought' } })),
    ).toBeNull();
    expect(
      formatExportableMarkdownSection(
        makeMessage({
          role: 'assistant',
          content: 'failed attempt text',
          agentMeta: {
            failedSamplingAttempt: {
              threadId: 't1',
              turnId: 'u1',
              attempt: 1,
              itemId: 'i1',
            },
          },
        }),
      ),
    ).toBeNull();
    expect(
      formatExportableMarkdownSection(
        makeMessage({
          role: 'assistant',
          content: 'review raw output',
          agentMeta: {
            reviewRun: {
              version: 1,
              runId: 'r1',
              sourceSessionId: 'session-1',
              status: 'completed',
              targetKind: 'changes',
              startedAt: 1700000000000,
            },
          },
        }),
      ),
    ).toBeNull();
  });

  it('strips group chat background text and internal markers from user and assistant messages', () => {
    const imGroupUser = makeMessage({
      content:
        '<group_chat_context>\n[群里最近的消息]\n[Alice] 10:00 讨论细节\n</group_chat_context>\n\n帮我总结今天进度',
      agentMeta: {
        imSource: {
          im: 'feishu',
          userText: '帮我总结今天进度',
          contentFormat: 'user-text',
        },
      },
    });
    expect(formatExportableMarkdownSection(imGroupUser)).toBe('## User\n\n帮我总结今天进度');

    const legacyGroupUser = makeMessage({
      content:
        '<group_chat_context>\n[群里最近的消息]\n[Bob] 10:01 背景\n</group_chat_context>\n\n<reply_context>\n[Alice] 引用\n</reply_context>\n请看这个需求',
      agentMeta: {
        hookSource: {
          im: 'feishu',
        },
      },
    });
    expect(formatExportableMarkdownSection(legacyGroupUser)).toBe('## User\n\n请看这个需求');

    const pluginContext = '[Plugin context]\n<group_chat_context>\nsecret bg\n</group_chat_context>\n[/Plugin context]';
    const relayText = `群里有人问进度\n\n${pluginContext}`;
    const relayUser = makeMessage({
      content: JSON.stringify({
        text: relayText,
        images: [],
        files: [],
        pastedTextRanges: [
          {
            start: '群里有人问进度\n\n'.length,
            end: relayText.length,
            display: 'context',
          },
        ],
      }),
      agentMeta: {
        sourcePlugin: {
          pluginId: 'p1',
          name: 'Feishu',
          relay: {
            platform: 'feishu',
            chatType: 'group',
            sender: { id: 'u1', name: 'Alice', isOwner: false },
          },
        },
      },
    });
    expect(formatExportableMarkdownSection(relayUser)).toBe('## User\n\n群里有人问进度');

    const quotedUser = makeMessage({
      content: JSON.stringify({
        text: '> <!-- cindy-composer-quote -->\n> quoted line\n\nmy reply',
        images: [],
        files: [],
        quotesEncoded: true,
      }),
    });
    expect(formatExportableMarkdownSection(quotedUser)).toBe('## User\n\n> quoted line\n\nmy reply');

    const assistantWithMarkers = makeMessage({
      role: 'assistant',
      content:
        'Answer text\uE200cite\uE202turn0search1\uE201.\n\n- Option A\n- Option B\n```json\n{"goal_status":"complete","reason":"ok"}\n```',
      agentMeta: {
        botStarterOptions: ['Option A', 'Option B'],
      },
    });
    expect(formatExportableMarkdownSection(assistantWithMarkers)).toBe('## Cindy\n\nAnswer text.');
  });

  it('flattens cindy-ui and cindy-draft blocks while keeping plain prose and normal code blocks intact', () => {
    const richUi = makeMessage({
      role: 'assistant',
      content: [
        'Summary:',
        '```cindy-ui',
        '{"version":1,"seq":1,"op":"create","id":"t1","kind":"text","props":{"text":"The answer is 42\uE200cite\uE202turn0search1\uE201"}}',
        '```',
      ].join('\n'),
    });
    expect(formatExportableMarkdownSection(richUi)).toBe('## Cindy\n\nSummary:\n\nThe answer is 42');

    const draftReply = makeMessage({
      role: 'assistant',
      content: '```cindy-draft title="Memo"\nDraft body line\n```',
    });
    expect(formatExportableMarkdownSection(draftReply)).toBe('## Cindy\n\nDraft body line');

    const normalCode = makeMessage({
      role: 'assistant',
      content: '```json\n{"version":1,"seq":1,"op":"create","id":"t1"}\n```',
    });
    expect(formatExportableMarkdownSection(normalCode)).toBe(
      '## Cindy\n\n```json\n{"version":1,"seq":1,"op":"create","id":"t1"}\n```',
    );
  });
});

describe('exportSessionMarkdown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-1', 1);
    mocks.getSession.mockResolvedValue(makeSession());
    mocks.saveMarkdownFile.mockResolvedValue({ status: 'ok' });
    vi.stubGlobal('window', {
      electronAPI: {
        dialog: {
          saveMarkdownFile: mocks.saveMarkdownFile,
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exports all pages in chronological order with title heading and closes unclosed fences', async () => {
    const page1: Message[] = Array.from({ length: 100 }, (_, index) =>
      makeMessage({
        id: `p1-${index}`,
        clientId: `p1-${index}`,
        role: index === 0 ? 'assistant' : 'user',
        content: index === 0 ? 'Final answer' : `later-${index}`,
        createdAt: new Date(Date.parse('2026-12-31T02:00:00.000Z') - index * 1000).toISOString(),
      }),
    );
    const page2: Message[] = [
      makeMessage({
        id: 'old-2',
        clientId: 'old-2',
        role: 'assistant',
        content: 'Here is code:\n```ts\nconst broken = 1;',
        createdAt: '2026-12-31T00:02:00.000Z',
      }),
      makeMessage({
        id: 'old-1',
        clientId: 'old-1',
        role: 'user',
        content: 'First question',
        createdAt: '2026-12-31T00:01:00.000Z',
      }),
    ];

    mocks.listMessagesFor.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);

    const status = await exportSessionMarkdown('session-1', t);

    expect(status).toBe('ok');
    expect(mocks.listMessagesFor).toHaveBeenCalledTimes(2);
    expect(mocks.saveMarkdownFile).toHaveBeenCalledTimes(1);
    const call = mocks.saveMarkdownFile.mock.calls[0][0];
    expect(call.sessionId).toBe('session-1');
    expect(call.defaultFileName).toBe('Design Review.md');
    expect(call.content.startsWith('# Design Review\n\n## User\n\nFirst question\n\n## Cindy\n\nHere is code:\n```ts\nconst broken = 1;\n```\n\n')).toBe(true);
    expect(call.content.endsWith('## Cindy\n\nFinal answer\n')).toBe(true);
  });

  it('uses unnamed fallback title when session title is empty or default draft title', async () => {
    mocks.getSession.mockResolvedValue(makeSession({ title: 'New Maker' }));
    mocks.listMessagesFor.mockResolvedValueOnce([
      makeMessage({ id: 'm1', role: 'user', content: 'Hello' }),
    ]);

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('ok');
    expect(mocks.saveMarkdownFile).toHaveBeenCalledWith({
      sessionId: 'session-1',
      defaultFileName: '未命名任务.md',
      content: '# 未命名任务\n\n## User\n\nHello\n',
    });
  });

  it('returns empty and never opens save dialog when no visible text exists', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      makeMessage({ id: 'm1', role: 'tool_use', content: { toolName: 'Read' } }),
      makeMessage({ id: 'm2', role: 'user', content: '[UI_ACTION_TRIGGER] auto' }),
    ]);

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('empty');
    expect(mocks.saveMarkdownFile).not.toHaveBeenCalled();
  });

  it('does not save when a page fetch fails mid-export', async () => {
    const page1 = Array.from({ length: 100 }, (_, index) =>
      makeMessage({
        id: `p1-${index}`,
        clientId: `p1-${index}`,
        role: 'user',
        content: `msg-${index}`,
      }),
    );
    mocks.listMessagesFor
      .mockResolvedValueOnce(page1)
      .mockRejectedValueOnce(new Error('network error'));

    await expect(exportSessionMarkdown('session-1', t)).rejects.toThrow('network error');
    expect(mocks.saveMarkdownFile).not.toHaveBeenCalled();
  });

  it('aborts without saving when account switches during pagination', async () => {
    const page1 = Array.from({ length: 100 }, (_, index) =>
      makeMessage({
        id: `p1-${index}`,
        clientId: `p1-${index}`,
        role: 'user',
        content: `msg-${index}`,
      }),
    );
    mocks.listMessagesFor.mockImplementationOnce(async () => {
      setDataOwnerGeneration('owner-2', 2);
      return page1;
    });

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('aborted');
    expect(mocks.listMessagesFor).toHaveBeenCalledTimes(1);
    expect(mocks.saveMarkdownFile).not.toHaveBeenCalled();
  });

  it('rejects without saving when session is deleted during export', async () => {
    mocks.getSession
      .mockResolvedValueOnce(makeSession({ status: 'active' }))
      .mockResolvedValueOnce(makeSession({ status: 'deleted' }));
    mocks.listMessagesFor.mockResolvedValueOnce([
      makeMessage({ id: 'm1', role: 'user', content: 'Hello' }),
    ]);

    await expect(exportSessionMarkdown('session-1', t)).rejects.toThrow(/Session not found/);
    expect(mocks.saveMarkdownFile).not.toHaveBeenCalled();
  });

  it('aborts without saving when caller becomes stale mid-pagination', async () => {
    let active = true;
    const page1 = Array.from({ length: 100 }, (_, index) =>
      makeMessage({
        id: `p1-${index}`,
        clientId: `p1-${index}`,
        role: 'user',
        content: `msg-${index}`,
      }),
    );
    mocks.listMessagesFor.mockImplementationOnce(async () => {
      active = false;
      return page1;
    });

    const status = await exportSessionMarkdown('session-1', t, () => active);
    expect(status).toBe('aborted');
    expect(mocks.listMessagesFor).toHaveBeenCalledTimes(1);
    expect(mocks.saveMarkdownFile).not.toHaveBeenCalled();
  });
});
