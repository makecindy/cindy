import { marked } from 'marked';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listMessagesFor: vi.fn<typeof import('@/lib/makerTransport').listMessagesFor>(),
  getSession: vi.fn<typeof import('@/lib/sessionService').get>(),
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
import { closeUnclosedCodeFences } from '@/lib/markdownCodeFences';
import {
  ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX,
  formatAsyncQuestionSupplement,
} from '@cindy/maker-shared/interaction';
import {
  buildExportableMarkdownSections,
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
  const labels: Record<string, string> = {
    'ccAgent.common.unnamedSession': '未命名任务',
    'chat.askUserQuestion.unanswered': 'Unanswered',
    'chat.askUserQuestion.skippedAnswer': 'Skipped',
    'chat.askUserQuestion.withdrawn': 'No longer needs an answer',
    'chat.planReviewBubble.title': 'Plan review',
    'chat.planReviewBubble.approved': 'Approved',
    'chat.planReviewBubble.revisionRequested': 'Revision requested',
    'chat.planReviewBubble.expired': 'Expired',
    'chat.planReviewBubble.cancelled': 'Cancelled',
    'chat.planReviewBubble.pendingHint': 'Agent is waiting for plan approval…',
    'chat.planReviewBubble.feedbackLabel': 'Feedback:',
    'chat.planReviewBubble.noFeedback': '(no feedback provided)',
  };
  return labels[key] ?? key;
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

  it('exports ask_user cards with multi-question, multi-select, custom text, statuses, and no internal fields', () => {
    const syncCard = makeMessage({
      role: 'ask_user',
      content: {
        requestId: 'internal-req-42',
        delivery: 'sync',
        pageIndicator: '1 / 3',
        status: 'answered',
        answeredBy: { kind: 'shared_member', memberId: 'secret-member-id', displayName: 'Alex' },
        questions: [
          {
            id: 'q-features',
            header: 'InternalHeader',
            question: 'Which features should we ship?',
            multiSelect: true,
            options: [
              { label: 'Auth (Recommended)', description: 'Hidden option description', recommended: true },
              { label: 'Billing', description: 'Hidden billing desc' },
            ],
            answerConstraints: { required: true },
          },
          {
            id: 'q-region',
            question: 'Target region?',
            options: [{ label: 'US' }, { label: 'EU' }],
          },
          {
            id: 'q-note',
            question: 'Extra notes?',
          },
        ],
        answers: {
          'q-features': JSON.stringify(['Auth (Recommended)', 'Billing', 'Custom SSO note']),
        },
        skippedKeys: ['q-region'],
        images: [
          {
            url: 'cindy-media://internal/img-secret-99',
            mimeType: 'image/png',
            originalName: 'wireframe.png',
            annotationSourceUrl: 'cindy-media://internal/source-99',
            annotationStrokes: [{ x: 1, y: 2 }],
          },
        ],
      },
    });

    const rendered = formatExportableMarkdownSection(syncCard, t);
    expect(rendered).toBe(
      [
        '## User',
        '',
        '> Which features should we ship?',
        '',
        '- Auth',
        '- Billing',
        '- Custom SSO note',
        '',
        '> Target region?',
        '',
        'Skipped',
        '',
        '> Extra notes?',
        '',
        'wireframe.png',
      ].join('\n'),
    );
    expect(rendered).not.toContain('internal-req-42');
    expect(rendered).not.toContain('secret-member-id');
    expect(rendered).not.toContain('InternalHeader');
    expect(rendered).not.toContain('Hidden option description');
    expect(rendered).not.toContain('cindy-media://');
    expect(rendered).not.toContain('1 / 3');

    const unansweredCard = makeMessage({
      role: 'ask_user',
      content: {
        requestId: 'req-expired',
        status: 'pending',
        questions: [{ id: 'q1', question: 'Confirm deployment?' }],
      },
    });
    expect(formatExportableMarkdownSection(unansweredCard, t)).toBe(
      '## Cindy\n\n> Confirm deployment?\n\nUnanswered',
    );

    const withdrawnCard = makeMessage({
      role: 'ask_user',
      content: {
        requestId: 'req-withdrawn',
        status: 'cancelled',
        withdrawalReason: 'Resolved automatically',
        questions: [{ id: 'q1', question: 'Still need input?' }],
      },
    });
    expect(formatExportableMarkdownSection(withdrawnCard, t)).toBe(
      '## Cindy\n\n> Still need input?\n\nNo longer needs an answer · Resolved automatically',
    );

    const legacyCard = makeMessage({
      role: 'ask_user',
      content: {
        status: 'answered',
        question: 'Proceed with migration?',
        reply: 'Yes, go ahead',
      },
    });
    expect(formatExportableMarkdownSection(legacyCard, t)).toBe(
      '## User\n\n> Proceed with migration?\n\nYes, go ahead',
    );
  });

  it('exports plan_review user revision feedback and approved plans without internal paths', () => {
    const revisedPlan = makeMessage({
      role: 'plan_review',
      content: {
        requestId: 'plan-req-1',
        planFilePath: '/Users/alice/secret/.cindy/plan.md',
        plan: '# Step 1\nDo work',
        status: 'revised',
        feedback: 'Please keep existing API backwards-compatible.',
      },
    });
    const revisedSection = formatExportableMarkdownSection(revisedPlan, t);
    expect(revisedSection).toBe(
      '## User\n\n**Plan review — Revision requested**\n\nFeedback:\n\nPlease keep existing API backwards-compatible.',
    );
    expect(revisedSection).not.toContain('plan-req-1');
    expect(revisedSection).not.toContain('/Users/alice/secret');

    const revisedEmpty = makeMessage({
      role: 'plan_review',
      content: { status: 'revised', plan: 'draft', feedback: '' },
    });
    expect(formatExportableMarkdownSection(revisedEmpty, t)).toBe(
      '## User\n\n**Plan review — Revision requested**\n\n(no feedback provided)',
    );

    const approvedPlan = makeMessage({
      role: 'plan_review',
      content: {
        requestId: 'plan-req-2',
        planFilePath: '/Users/alice/secret/plan2.md',
        plan: '1. Add tests\n2. Ship change',
        status: 'approved',
        feedback: null,
      },
    });
    const approvedSection = formatExportableMarkdownSection(approvedPlan, t);
    expect(approvedSection).toBe(
      '## Cindy\n\n**Plan review — Approved**\n\n1. Add tests\n2. Ship change',
    );
    expect(approvedSection).not.toContain('plan-req-2');
    expect(approvedSection).not.toContain('/Users/alice/secret');

    const pendingPlan = makeMessage({
      role: 'plan_review',
      content: {
        requestId: 'plan-req-pending',
        planFilePath: '/tmp/secret/pending.md',
        plan: '1. Inspect schema\n2. Migrate safely',
        status: 'pending',
        feedback: null,
      },
    });
    const pendingSection = formatExportableMarkdownSection(pendingPlan, t);
    expect(pendingSection).toBe(
      '## Cindy\n\n**Plan review**\n\nAgent is waiting for plan approval…\n\n1. Inspect schema\n2. Migrate safely',
    );
    expect(pendingSection).not.toContain('Expired');
    expect(pendingSection).not.toContain('plan-req-pending');
    expect(pendingSection).not.toContain('/tmp/secret');

    const cancelledPlan = makeMessage({
      role: 'plan_review',
      content: { status: 'cancelled', plan: 'Draft plan' },
    });
    expect(formatExportableMarkdownSection(cancelledPlan, t)).toBe(
      '## Cindy\n\n**Plan review — Cancelled**\n\nDraft plan',
    );

    const expiredPlan = makeMessage({
      role: 'plan_review',
      content: { status: 'expired', plan: 'Timed out plan' },
    });
    expect(formatExportableMarkdownSection(expiredPlan, t)).toBe(
      '## Cindy\n\n**Plan review — Expired**\n\nTimed out plan',
    );

    const unknownStatusPlan = makeMessage({
      role: 'plan_review',
      content: { plan: 'Legacy plan without status' },
    });
    expect(formatExportableMarkdownSection(unknownStatusPlan, t)).toBe(
      '## Cindy\n\n**Plan review — Expired**\n\nLegacy plan without status',
    );

    const emptyExpiredPlan = makeMessage({
      role: 'plan_review',
      content: { status: 'expired', plan: '' },
    });
    expect(formatExportableMarkdownSection(emptyExpiredPlan, t)).toBeNull();
  });

  it('keeps answered async row when matching ask_user card is rewound or still unanswered', () => {
    const rewoundAsk: Message & { rewindAt: number } = {
      ...makeMessage({
        id: 'ask-rewound',
        role: 'ask_user',
        content: {
          requestId: 'req-rewound',
          status: 'answered',
          questions: [{ id: 'q1', question: 'Old Q?' }],
          answers: { q1: 'Old A' },
        },
      }),
      rewindAt: 1700000000000,
    };
    const orphanAfterRewind = makeMessage({
      id: 'ans-after-rewind',
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-rewound:abc`,
      role: 'user',
      content: '> Old Q?\n\nRecovered answer',
    });
    const pendingAsk = makeMessage({
      id: 'ask-pending',
      role: 'ask_user',
      content: {
        requestId: 'req-stale',
        status: 'pending',
        questions: [{ id: 'q2', question: 'Stale Q?' }],
      },
    });
    const answeredForPending = makeMessage({
      id: 'ans-stale',
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-stale:def`,
      role: 'user',
      content: '> Stale Q?\n\nSubmitted answer',
    });

    const sections = buildExportableMarkdownSections(
      [rewoundAsk, orphanAfterRewind, pendingAsk, answeredForPending],
      t,
    );
    expect(sections).toEqual([
      '## User\n\n> Old Q?\n\nRecovered answer',
      '## Cindy\n\n> Stale Q?\n\nUnanswered',
      '## User\n\n> Stale Q?\n\nSubmitted answer',
    ]);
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

  it('exports async ask_user Q&A once at reply position and preserves orphaned answered rows', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      makeMessage({
        id: 'm5',
        clientId: 'c5',
        role: 'assistant',
        content: 'Got it, proceeding with both.',
        createdAt: '2026-12-31T00:05:00.000Z',
      }),
      makeMessage({
        id: 'm4',
        clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-orphan:digest2`,
        role: 'user',
        content: formatAsyncQuestionSupplement(
          [{ id: '["request_user_input_async","req-orphan",0]', question: 'Need dark mode?' }],
          { '["request_user_input_async","req-orphan",0]': 'Yes, both themes' },
          { late: true },
        ),
        createdAt: '2026-12-31T00:04:00.000Z',
      }),
      makeMessage({
        id: 'm3',
        clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-async-1:digest1`,
        role: 'user',
        content: '> Which DB?\n\nPostgreSQL',
        createdAt: '2026-12-31T00:03:00.000Z',
      }),
      makeMessage({
        id: 'm2',
        clientId: 'c2',
        role: 'assistant',
        content: 'Working on background task while waiting.',
        createdAt: '2026-12-31T00:02:00.000Z',
      }),
      makeMessage({
        id: 'm1',
        clientId: 'c1',
        role: 'ask_user',
        content: {
          requestId: 'req-async-1',
          delivery: 'async',
          status: 'answered',
          questions: [{ id: 'q-db', question: 'Which DB?', options: [{ label: 'PostgreSQL' }] }],
          answers: { 'q-db': 'PostgreSQL' },
        },
        createdAt: '2026-12-31T00:01:00.000Z',
      }),
    ]);

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('ok');
    const saved = mocks.saveMarkdownFile.mock.calls[0][0].content;
    expect(saved).toBe(
      [
        '# Design Review',
        '',
        '## Cindy',
        '',
        'Working on background task while waiting.',
        '',
        '## User',
        '',
        '> Which DB?',
        '',
        'PostgreSQL',
        '',
        '## User',
        '',
        '> Need dark mode?',
        '',
        'Yes, both themes',
        '',
        '## Cindy',
        '',
        'Got it, proceeding with both.',
        '',
      ].join('\n'),
    );
  });

  it('preserves business JSON matching verdict schema in ordinary conversations', async () => {
    const replies = [
      '结果：\n{"goal_status":"complete","count":2}',
      '{"goal_status":"continue"}',
      'Report\n```json\n{"goal_status":"blocked","reason":"stock"}\n```',
      '{"goal_setup":true,"ready":true}',
    ];
    mocks.listMessagesFor.mockResolvedValueOnce([
      makeMessage({
        id: 'm-split',
        clientId: 'c-split',
        role: 'assistant',
        content: [
          { type: 'text', text: '{"goal_' },
          { type: 'text', text: 'status":"waiting"}' },
        ],
      }),
      ...replies
        .map((content, idx) =>
          makeMessage({
            id: `m-${idx}`,
            clientId: `c-${idx}`,
            role: 'assistant',
            content,
          }),
        )
        .reverse(),
    ]);

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('ok');
    expect(mocks.saveMarkdownFile.mock.calls[0][0].content).toBe(
      `# Design Review\n\n${[...replies, '{"goal_status":"waiting"}']
        .map((text) => `## Cindy\n\n${text}`)
        .join('\n\n')}\n`,
    );
  });

  it('hides verdicts inside a goal across pages while keeping ordinary turns before and after intact', async () => {
    const statusJson = '{"goal_status":"complete","reason":"ok"}';
    mocks.listMessagesFor
      .mockResolvedValueOnce([
        makeMessage({
          id: 'after-goal',
          clientId: 'after-goal',
          role: 'assistant',
          content: statusJson,
          createdAt: '2026-12-31T00:05:00.000Z',
        }),
        makeMessage({
          id: 'goal-done',
          clientId: 'goal-done',
          role: 'assistant',
          content: '',
          agentMeta: {
            goalCompletion: { turnsUsed: 2, tokensUsed: 1000, elapsedMs: 5000, reason: null },
          },
          createdAt: '2026-12-31T00:04:00.000Z',
        }),
        makeMessage({
          id: 'in-goal-2',
          clientId: 'in-goal-2',
          role: 'assistant',
          content: `Done.\n${statusJson}`,
          agentMeta: { remoteRowsTrimmed: true },
          createdAt: '2026-12-31T00:03:00.000Z',
        }),
      ])
      .mockResolvedValueOnce([
        makeMessage({
          id: 'in-goal-1',
          clientId: 'in-goal-1',
          role: 'assistant',
          content: 'Working.\n{"goal_status":"continue"}',
          createdAt: '2026-12-31T00:02:00.000Z',
        }),
        makeMessage({
          id: 'goal-start',
          clientId: 'goal-start',
          role: 'user',
          content: 'Run',
          agentMeta: { goalObjective: { updated: false } },
          createdAt: '2026-12-31T00:01:00.000Z',
        }),
        makeMessage({
          id: 'before-goal',
          clientId: 'before-goal',
          role: 'assistant',
          content: statusJson,
          createdAt: '2026-12-31T00:00:00.000Z',
        }),
      ]);

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('ok');
    expect(mocks.saveMarkdownFile.mock.calls[0][0].content).toBe(
      `# Design Review\n\n## Cindy\n\n${statusJson}\n\n## User\n\nRun\n\n## Cindy\n\nWorking.\n\n## Cindy\n\nDone.\n\n## Cindy\n\n${statusJson}\n`,
    );
  });

  it('hides verdicts when an unfinished goal objective is on an older page', async () => {
    const waitingJson = '{"goal_status":"waiting"}';
    mocks.listMessagesFor
      .mockResolvedValueOnce([
        makeMessage({
          id: 'goal-only',
          clientId: 'goal-only',
          role: 'assistant',
          content: '{"goal_setup":true,"ready":true}',
          createdAt: '2026-12-31T00:04:00.000Z',
        }),
        makeMessage({
          id: 'next-turn',
          clientId: 'next-turn',
          role: 'assistant',
          content: [
            { type: 'text', text: 'Next.\n{"goal_' },
            { type: 'text', text: 'status":"waiting"}' },
          ],
          agentMeta: { remoteRowsTrimmed: true },
          createdAt: '2026-12-31T00:03:00.000Z',
        }),
      ])
      .mockResolvedValueOnce([
        makeMessage({
          id: 'goal-edit',
          clientId: 'goal-edit',
          role: 'user',
          content: 'Edit',
          agentMeta: { goalObjective: { updated: true } },
          createdAt: '2026-12-31T00:02:00.000Z',
        }),
        makeMessage({
          id: 'first-turn',
          clientId: 'first-turn',
          role: 'assistant',
          content: `First.\n${waitingJson}`,
          createdAt: '2026-12-31T00:01:30.000Z',
        }),
        makeMessage({
          id: 'goal-origin',
          clientId: 'goal-origin',
          role: 'user',
          content: waitingJson,
          agentMeta: { goalObjective: { updated: false } },
          createdAt: '2026-12-31T00:01:00.000Z',
        }),
        makeMessage({
          id: 'ordinary-before',
          clientId: 'ordinary-before',
          role: 'assistant',
          content: waitingJson,
          createdAt: '2026-12-31T00:00:00.000Z',
        }),
      ]);

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('ok');
    expect(mocks.saveMarkdownFile.mock.calls[0][0].content).toBe(
      `# Design Review\n\n## Cindy\n\n${waitingJson}\n\n## User\n\n${waitingJson}\n\n## Cindy\n\nFirst.\n\n## User\n\nEdit\n\n## Cindy\n\nNext.\n`,
    );
  });

  it('keeps attachment names in exported markdown without double-escaping them', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      makeMessage({
        id: 'm1',
        role: 'user',
        content: {
          text: 'Please review',
          images: [{ url: 'xdt-image://img/1', mimeType: 'image/png', originalName: 'shot[1].png' }],
          files: [{ name: 'report.pdf', path: '/private/report.pdf' }],
        },
      }),
    ]);

    const status = await exportSessionMarkdown('session-1', t);
    expect(status).toBe('ok');
    const saved = mocks.saveMarkdownFile.mock.calls[0][0].content;
    expect(saved).toBe(
      '# Design Review\n\n## User\n\nPlease review\n\nshot\\[1\\].png · report.pdf\n',
    );
    expect(saved).not.toContain('\\\\[1');
  });

  it.each([
    { scenario: 'no body', body: '', renderedBody: '' },
    { scenario: 'plain body', body: 'Please review', renderedBody: '<p>Please review</p>\n' },
    {
      scenario: 'unclosed code fence',
      body: '```ts\nconst x = 1;',
      renderedBody: '<pre><code class="language-ts">const x = 1;\n</code></pre>\n',
    },
    {
      scenario: 'a code fence ended by a list boundary',
      body: '- Example:\n  ```ts\n  x\n\nOutside paragraph',
      renderedBody: '<p>Outside paragraph</p>\n',
    },
  ])('renders entity-like attachment names in exported Markdown with $scenario', async ({ body, renderedBody }) => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      makeMessage({
        role: 'user',
        content: {
          text: body,
          files: [
            { name: 'a&amp;b.txt', path: '/private/entity.txt' },
            { name: 'a&b.txt', path: '/private/ordinary.txt' },
          ],
        },
      }),
    ]);

    expect(await exportSessionMarkdown('session-1', t)).toBe('ok');
    const saved = mocks.saveMarkdownFile.mock.calls[0][0].content;
    expect(saved).toContain('a&amp;amp;b.txt · a&b.txt');
    expect(await marked.parse(saved)).toContain(`${renderedBody}<p>a&amp;amp;b.txt · a&amp;b.txt</p>`);
  });
});
