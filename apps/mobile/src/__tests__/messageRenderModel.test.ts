import { describe, expect, it } from 'vitest';
import { deriveMyQuestions, currentMyQuestion } from '@/session/myQuestions';
import {
  buildMobileMessageRenderItems,
  extractTodosFromMessage,
  formatDuration,
  insertMobileForkOriginItem,
  type MobileMessageRenderItem,
} from '@/session/messageRenderModel';
import { reconcileMobileMessageRenderItems } from '@/session/messageRenderReconcile';
import { insertMobileTurnChanges, parseMobileTurnChanges } from '@/session/mobileTurnChanges';
import { projectMobileWorkActivities, projectRunningMobileToolActivities } from '@/session/workActivityProjection';
import { summarizeToolRowPresentation } from '@/session/messagePresentation';
import { resolveWorkStepState } from '@cindy/maker-shared/work-activity-projection';
import { buildAgentTaskCardModel, type AgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { findMobileRenderItemKeyByClientId } from '@/session/messageScroll';
import type { RemoteMessage, RemoteMessageRole } from '@/session/types';

function message(
  patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'id' | 'role' | 'content'>,
): RemoteMessage {
  return {
    clientId: patch.id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function at(seconds: number): string {
  return `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`;
}

function toolUse(id: string, toolName: string, input: unknown, seconds: number): RemoteMessage {
  return message({
    id,
    role: 'tool_use',
    toolUseId: id,
    content: { toolUseId: id, toolName, input },
    createdAt: at(seconds),
  });
}

function ask(id: string, seconds: number, content: Record<string, unknown> = {}): RemoteMessage {
  return message({ id, role: 'ask_user', createdAt: at(seconds), content: {
    status: 'answered', requestId: id, questions: [{ id: 'color', question: 'Which color?' }, { id: 'size', question: 'Which size?' }],
    answers: { color: 'Blue' }, ...content,
  } });
}

describe('my questions', () => {
  it('uses the relocated async card row as a jump target and selects it at the reading anchor', () => {
    const requestId = 'codex:thread:1';
    const items = buildMobileMessageRenderItems([
      ask('async', 1, { requestId }),
      message({ id: 'ordinary', role: 'user', content: 'Other request', createdAt: at(2) }),
      message({ id: `question-reply:answered:${requestId}:digest`, role: 'user', content: '> Which color?\n\nBlue', createdAt: at(3) }),
      message({ id: 'answer', role: 'assistant', content: 'Going with blue', createdAt: at(4) }),
      ask('sync', 5, { answers: { size: 'Large', color: 'Red' } }),
    ]);
    const questions = deriveMyQuestions(items);
    expect(questions).toMatchObject([
      { clientId: 'ordinary', preview: 'Other request' },
      { clientId: 'async', rowKey: 'message-async', isAnswer: true, preview: 'Blue', isOwn: true },
      { clientId: 'sync', rowKey: 'message-sync', isAnswer: true, preview: 'Red · Large', isOwn: true },
    ]);
    expect(items.findIndex(item => item.key === 'message-async')).toBeGreaterThan(items.findIndex(item => item.key === 'message-ordinary'));
    expect(findMobileRenderItemKeyByClientId(items, questions[1].clientId)).toBe(questions[1].rowKey);
    expect(currentMyQuestion(questions, items, { atEnd: false, anchor: { key: 'message-async', viewportOffset: -20 } })).toBe('async');
  });

  it.each(['visible queue', 'settled card plus visible queue', 'hidden queue', 'legacy steer', 'hidden steer'])(
    'keeps one answer for %s and retains independent follow-ups', (scenario) => {
      const requestId = 'codex:thread:1';
      const visible = scenario === 'visible queue' || scenario === 'settled card plus visible queue';
      const synthetic = scenario.startsWith('hidden');
      const replyId = `question-reply:${synthetic ? 'answered:' : ''}${requestId}:digest`;
      const followUpId = `question-reply:followup:${requestId}:digest`;
      const items = buildMobileMessageRenderItems([
        ask('card', 1, { requestId, ...(scenario === 'visible queue' && { status: 'cancelled', answers: {} }) }),
        message({ id: replyId, role: 'user', content: '> Which color?\n\nBlue', createdAt: at(2),
          ...(scenario.endsWith('steer') && { agentMeta: { delivery: 'steer' } }) }),
        message({ id: followUpId, role: 'user', content: 'Also use navy', createdAt: at(3) }),
      ]);
      const questions = deriveMyQuestions(items);
      expect(questions).toMatchObject([
        { clientId: visible ? replyId : 'card', preview: 'Blue', isAnswer: true, isOwn: true },
        { clientId: followUpId, preview: 'Also use navy', isOwn: true },
      ]);
      expect(questions[1].isAnswer).toBeUndefined();
    },
  );

  it('includes partial and image-only answers in Mine and excludes unsuitable cards', () => {
    const image = { originalName: 'image.png', url: 'https://example.com/image.png', mimeType: 'image/png' };
    const questions = deriveMyQuestions(buildMobileMessageRenderItems([
      ask('partial', 1),
      ask('image', 2, { answers: {}, images: [image] }),
      ask('member', 3, { answeredBy: { kind: 'shared_member', displayName: 'Lin' } }),
      ask('skipped', 4, { answers: {}, skippedKeys: ['color', 'size'] }),
      ask('withdrawn', 5, { status: 'cancelled', withdrawalReason: 'No longer needed' }),
      ask('expired', 6, { status: 'expired' }),
      ask('pending', 7, { status: 'pending', answers: {} }),
      ask('blank', 8, { answers: { color: ' ' } }),
      ask('invalid-image', 9, { answers: {}, images: [null, {}] }),
    ]));
    expect(questions).toMatchObject([
      { clientId: 'partial', preview: 'Blue', isOwn: true },
      { clientId: 'image', preview: '', attachmentsOnly: 1, attachmentKind: 'image', isOwn: true },
      { clientId: 'member', preview: 'Blue', responderName: 'Lin', isOwn: false },
    ]);
    expect(questions.filter(question => question.isOwn).map(question => question.clientId)).toEqual(['partial', 'image']);
  });

  it('includes only own questions and finds the previous own question at the reading anchor', () => {
    const user = (id: string, idx: number, agentMeta: RemoteMessage['agentMeta'] = null, content: unknown = id) =>
      message({ id, role: 'user', createdAt: at(idx), agentMeta, content });
    const items = buildMobileMessageRenderItems([
      user('first', 1, null, 'first\n> quoted\nsecond'),
      user('worker', 2, { origin: { kind: 'orca' } }, { orcaSource: 'worker', content: 'reply' }),
      user('task', 3, { origin: { kind: 'session', senderSessionId: 'other' } }),
      user('timer', 4, { origin: { kind: 'scheduler' } }),
      user('named-timer', 4, { origin: { kind: 'scheduler', scheduleId: 'nightly', scheduleName: 'Nightly' } }),
      user('plugin', 5, { sourcePlugin: { pluginId: 'plugin' } }),
      user('shared', 5, { sharedTaskAuthor: { displayName: 'Teammate' } }),
      user('guest', 6, { imSource: { im: 'feishu', userText: 'guest', origin: { sender: { isOwner: false } } } }),
      user('owner', 7, { imSource: { im: 'feishu', userText: '<p>Owner</p>', origin: { sender: { isOwner: true } } } }),
      user('legacy', 8, { hookSource: { im: 'feishu', userText: 'legacy' }, origin: { kind: 'scheduler', scheduleId: 'hook:feishu' } }),
      user('hook-only', 8, { origin: { kind: 'scheduler', scheduleId: 'hook:slack-1' } }),
      user('legacy-redacted', 8, { hookSource: { im: 'feishu', userText: 'legacy-redacted' }, origin: { kind: 'scheduler' } }),
      user('phone', 9, { sourceDevice: { deviceId: 'phone', platform: 'mobile' } }),
    ]);
    const all = deriveMyQuestions(items);
    const questions = all.filter(q => q.isOwn);
    expect(all.filter(q => !q.isOwn).map(q => q.clientId)).toEqual(['worker','task','plugin','shared','guest','hook-only','legacy-redacted']);
    expect(all.some(q => q.clientId === 'timer' || q.clientId === 'named-timer')).toBe(false);
    expect(currentMyQuestion(all, items, { atEnd: false, anchor: { key: 'message-timer', viewportOffset: -20 } })).toBe('task');
    expect(currentMyQuestion(all, items, { atEnd: false, anchor: { key: 'message-guest', viewportOffset: -20 } })).toBe('guest');
    expect(questions.map(q => [q.clientId, q.preview])).toEqual([
      ['first', 'first second'], ['owner', 'Owner'], ['legacy', 'legacy'], ['phone', 'phone'],
    ]);
    expect(currentMyQuestion(questions, items, { atEnd: false, anchor: { key: 'message-guest', viewportOffset: -20 } })).toBe('first');
    expect(currentMyQuestion(questions, items, { atEnd: true, anchor: null })).toBe('phone');
  });
  it('previews the delegated request from a session-origin envelope without exposing metadata', () => {
    const origin = { origin: { kind: 'session', senderSessionId: 'other' } };
    const envelope = [
      '[Source] Original words are context; the current request is in the Agent supplement.',
      'User’s original words:"Review the log"',
      'Agent supplement:"Check the failure\\nThen report back"',
    ].join('\n');
    const items = buildMobileMessageRenderItems([
      message({ id: 'forwarded', role: 'user', content: envelope, agentMeta: origin }),
      message({ id: 'structured', role: 'user', content: { text: envelope, images: [], files: [] }, agentMeta: origin }),
      message({ id: 'plain', role: 'user', content: 'Plain delegated question', agentMeta: origin }),
      message({ id: 'context', role: 'user', content: [
        '[来源] 原话', '用户原话："看看日志"', 'Agent补充：""',
      ].join('\n'), agentMeta: origin }),
    ]);
    expect(items[0]).toMatchObject({
      type: 'message',
      message: { body: [
        '[Source] Original words are context; the current request is in the Agent supplement.',
        '', 'User’s original words:', '', 'Review the log', '', 'Agent supplement:', '',
        'Check the failure', 'Then report back',
      ].join('\n') },
    });
    expect(deriveMyQuestions(items).map(q => [q.clientId, q.preview, q.isOwn])).toEqual([
      ['forwarded', 'Check the failure', false],
      ['structured', 'Check the failure', false],
      ['plain', 'Plain delegated question', false],
      ['context', '看看日志', false],
    ]);
  });
  it('distinguishes image-only and mixed attachment previews from text questions', () => {
    const image = { originalName: 'image.png', url: 'https://example.com/image.png', mimeType: 'image/png' };
    const file = { originalName: 'notes.md', path: '/tmp/notes.md', mimeType: 'text/markdown' };
    const items = buildMobileMessageRenderItems([
      message({ id: 'image', role: 'user', content: { text: '', images: [image], files: [] } }),
      message({ id: 'mixed', role: 'user', content: { text: '', images: [image], files: [file] } }),
      message({ id: 'text', role: 'user', content: { text: 'Look at this', images: [image], files: [file] } }),
    ]);
    expect(deriveMyQuestions(items).map(q => [q.clientId, q.attachmentKind])).toEqual([
      ['image', 'image'], ['mixed', 'file'], ['text', undefined],
    ]);
  });
});

describe('messageRenderModel', () => {
  it('places the read-only file summary after its own answer without exposing absolute paths', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'u1', role: 'user', content: 'Edit', createdAt: at(1) }),
      message({ id: 'steer', role: 'user', content: 'Also rename the heading', createdAt: at(2),
        agentMeta: { delivery: 'steer' } }),
      message({ id: 'a1', role: 'assistant', content: 'Done', createdAt: at(3) }),
      message({ id: 'u2', role: 'user', content: 'Continue', createdAt: at(4) }),
    ]);
    const wire = {
      id: 'summary', sessionId: 's1', anchorClientId: 'u1', fileCount: 2,
      additions: 4, deletions: 1, state: 'partial', cwd: '/private/repo',
      files: [{ path: 'subdir/file.ts', additions: 4, deletions: 1 }, { path: 'C:\\private\\other.ts' }],
      unknownField: { patch: 'omit' },
    };
    const summary = parseMobileTurnChanges(wire, 's1')!;
    const result = insertMobileTurnChanges(items, [summary]);
    const answer = result.findIndex((item) => item.key === 'message-a1');
    expect(result[answer + 1]).toEqual({
      type: 'turn_changes', key: 'turnchanges-summary', summary: {
        id: 'summary', anchorClientId: 'u1', fileCount: 2, additions: 4, deletions: 1,
        files: [{ name: 'file.ts', additions: 4, deletions: 1 }, { name: 'other.ts', additions: 0, deletions: 0 }],
        partial: true,
      },
    });
    expect(result[answer + 2]?.key).toBe('message-u2');
    expect(parseMobileTurnChanges({
      ...wire, fileCount: 4,
      files: ['README.md', 'music/README.md', 'src/../../outside/README.md', 'music/score.ts'].map((path) => ({ path })),
    }, 's1')!.files.map(({ name, folder }) => [name, folder])).toEqual([
      ['README.md', undefined], ['README.md', 'music'], ['README.md', undefined], ['score.ts', undefined],
    ]);
    expect(parseMobileTurnChanges(wire, 'other-session')).toBeNull();
    expect(parseMobileTurnChanges({ ...wire, fileCount: 0, files: [] }, 's1')).toBeNull();
    expect(parseMobileTurnChanges(undefined, 's1')).toBeNull();
    expect(insertMobileTurnChanges(items, [{ ...summary, anchorClientId: 'off-page' }])).toBe(items);
  });

  it('shows one ordered delivery after the final message even when the same document is generated and saved', () => {
    const receipt = (id: string, result: unknown, second: number) => message({
      id: 'r' + id, role: 'tool_result', toolUseId: id, content: JSON.stringify(result), createdAt: at(second),
    });
    const a = { url: 'xdt-file://open?path=%2Fwork%2Fa%281%29.pdf', size: 50 };
    const b = { url: 'xdt-file://open?path=%2Fwork%2Fb.xlsx', size: 100 };
    const items = buildMobileMessageRenderItems([
      message({ id: 'u', role: 'user', content: 'files', createdAt: at(1) }),
      toolUse('doc', 'mcp__cindy_docs__render_pdf', {}, 2),
      receipt('doc', { ok: true, path: '/work/a(1).pdf', bytes: 50 }, 3),
      toolUse('plugin', 'mcp:cindy:ghost_call', {}, 4),
      receipt('plugin', { ok: true, xdt_saved_files: [b, { url: 'xdt-file://open?path=%2Fwork%2Fc.zip' }] }, 5),
      toolUse('delivery', 'mcp__cindy__deliver_files', {}, 6),
      receipt('delivery', { ok: true, xdt_delivered_files: [{ ...b, title: '表格' }, a] }, 7),
      message({ id: 'answer', role: 'assistant', content: 'done', agentMeta: { turnCompleted: true }, createdAt: at(8) }),
    ], { isSessionStreaming: false });
    expect(items.map(item => item.type)).toEqual(['message', 'work_group', 'message', 'tool_media']);
    const media = expectType(items[3]!, 'tool_media');
    expect(media.tools.flatMap(t => t.files ?? []).map(file => file.title)).toEqual(['表格', 'a(1).pdf', 'c.zip']);
  });

  it('folds remote failed samples before success and retains their original records', () => {
    const messages = [
      message({ id: 'u', role: 'user', content: 'Start', createdAt: at(1) }),
      ...[1, 2].map((attempt) => message({
        id: `failed${attempt}`, role: 'assistant', content: '# Opening', createdAt: at(attempt + 1),
        agentMeta: { turnCompleted: true, turnCostUsd: 0.1, failedSamplingAttempt: {
          threadId: 'thread', turnId: 'turn', attempt, itemId: `item${attempt}`,
        } },
      })),
    ];
    for (const isSessionStreaming of [true, false]) {
      const items = buildMobileMessageRenderItems(messages, { isSessionStreaming });
      expect(items.map((item) => item.key)).toEqual(['message-u', 'work-failed1']);
      expect(items[1]).toMatchObject({ type: 'work_group', children: [
        { type: 'message', message: { source: messages[1], failedSamplingAttempt: true } },
        { type: 'message', message: { source: messages[2], failedSamplingAttempt: true } },
      ] });
    }
    const completed = buildMobileMessageRenderItems([...messages,
      message({ id: 'intro', role: 'assistant', content: 'Accepted intro', createdAt: at(4) }),
      message({ id: 'final', role: 'assistant', content: 'Accepted answer', createdAt: at(5),
        agentMeta: { turnCompleted: true } }),
    ], { isSessionStreaming: false });
    expect(completed.map((item) => item.key)).toEqual([
      'message-u', 'work-failed1', 'message-intro', 'message-final',
    ]);
  });

  it('keeps completed work folded when the next remote run starts before its user row arrives', () => {
    const messages = [
      message({ id: 'u1', role: 'user', content: 'start', createdAt: at(1) }),
      toolUse('read1', 'Read', { file_path: '/repo/a.ts' }, 2),
      message({ id: 'progress1', role: 'assistant', content: 'Checking the result.', createdAt: at(3) }),
      toolUse('read2', 'Read', { file_path: '/repo/b.ts' }, 4),
      message({ id: 'final1', role: 'assistant', content: 'Done.', agentMeta: { turnCompleted: true }, createdAt: at(5) }),
      message({ id: 'pwd', role: 'system', content: '', systemCardType: 'pwd', createdAt: at(6) }),
    ];
    const before = buildMobileMessageRenderItems(messages, { isSessionStreaming: false });
    expect(before.map((item) => item.key)).toEqual([
      'message-u1', 'work-summary-read1', 'message-final1', 'message-pwd',
    ]);
    const waitingForEcho = buildMobileMessageRenderItems(messages, { isSessionStreaming: true });
    expect(waitingForEcho).toEqual(before);
    const afterEcho = buildMobileMessageRenderItems([
      ...messages,
      message({ id: 'u2', role: 'user', content: 'Continue', createdAt: at(7) }),
    ], { isSessionStreaming: true });
    expect(afterEcho.slice(0, before.length)).toEqual(before);
  });

  it('does not mistake a pause between progress messages for a completed turn', () => {
    const messages = [
      message({ id: 'u1', role: 'user', content: 'start', createdAt: at(1) }),
      toolUse('read1', 'Read', { file_path: '/repo/a.ts' }, 2),
      message({ id: 'progress1', role: 'assistant', content: 'Checking more.', createdAt: at(3) }),
      toolUse('read2', 'Read', { file_path: '/repo/b.ts' }, 4),
      message({ id: 'progress2', role: 'assistant', content: 'Still checking.', createdAt: at(5) }),
    ];
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: true });
    expect(items.map((item) => item.key)).toEqual(['message-u1', 'work-summary-read1', 'message-progress2']);
    const fold = expectType(items[1], 'work_group');
    expect(fold.isStreaming).toBe(true);
    expect(fold.children.map((child) => child.key)).toEqual(['work-read1', 'message-progress1', 'work-read2']);
  });

  it('keeps a background subagent running after the parent reply is sealed', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'u1', role: 'user', content: 'start', createdAt: at(1) }),
      toolUse('agent1', 'Agent', { description: 'Background work' }, 2),
      message({ id: 'final', role: 'assistant', content: 'Main work done.', agentMeta: { turnCompleted: true }, createdAt: at(3) }),
      message({ id: 'child', role: 'assistant', content: 'Still working.', agentMeta: { parentUuid: 'agent1', isStreaming: true }, createdAt: at(4) }),
    ], { isSessionStreaming: true });
    const subagent = items.find((item) => item.type === 'subagent_group');
    expect(subagent?.status).toBe('running');
    expect(subagent?.childItems.some((item) => item.type === 'message' && item.message.isStreaming)).toBe(true);
  });

  it('appends live auto-resume state while folding an earlier retry from the same interruption', () => {
    const priorRetry = message({ id: 'retry-1', role: 'user', content: '', agentMeta: { autoResume: true } });
    const items = buildMobileMessageRenderItems([message({ id: 'a', role: 'assistant', content: 'partial', agentMeta: { isStreaming: true } }), priorRetry], {
      isSessionStreaming: true,
      autoResumePending: { error: 'socket hang up', attempt: 2, maxAttempts: 5, sessionTotal: 3 },
    });
    const interrupted = expectType(items[0], 'work_group');
    expect(interrupted.isStreaming).toBe(false);
    expect(interrupted.children).toHaveLength(1);
    expect(interrupted.children[0]).toMatchObject({ type: 'message', message: { body: 'partial' } });
    expect(expectType(items[1], 'message').message).toMatchObject({
      systemCardType: 'auto-resume',
      systemCardData: { error: 'socket hang up', attempt: 2, maxAttempts: 5, sessionTotal: 3, live: true },
      createdAt: '2026-01-01T00:00:00.001Z',
    });
  });
  it('reuses unchanged history rows and attachment view models during a streaming tail update', () => {
    const user = message({
      id: 'user-1',
      role: 'user',
      content: {
        text: '带附件的请求',
        images: [{ url: 'https://example.com/image.png', name: 'image.png' }],
        files: [],
      },
      createdAt: at(1),
    });
    const firstAssistant = message({
      id: 'assistant-1',
      role: 'assistant',
      content: '第一段',
      agentMeta: { isStreaming: true },
      createdAt: at(2),
    });
    const first = buildMobileMessageRenderItems([user, firstAssistant], { isSessionStreaming: true });

    const nextAssistant = { ...firstAssistant, content: '第一段继续' };
    const next = buildMobileMessageRenderItems([user, nextAssistant], { isSessionStreaming: true });
    const reconciled = reconcileMobileMessageRenderItems(first, next);

    expect(reconciled[0]).toBe(first[0]);
    expect(reconciled[1]).not.toBe(first[1]);
    const previousUser = expectType(first[0], 'message');
    const nextUser = expectType(reconciled[0], 'message');
    expect(nextUser.message).toBe(previousUser.message);
    expect(nextUser.message.attachments).toBe(previousUser.message.attachments);
  });

  it('reuses rows after an equivalent history refresh with newly deserialized messages', () => {
    const messages = [
      message({
        id: 'user-1',
        role: 'user',
        content: { text: '历史请求', images: [], files: [] },
        createdAt: at(1),
      }),
      message({ id: 'assistant-1', role: 'assistant', content: '历史回答', createdAt: at(2) }),
    ];
    const first = buildMobileMessageRenderItems(messages);
    const refreshed = buildMobileMessageRenderItems(
      JSON.parse(JSON.stringify(messages)) as RemoteMessage[],
    );
    const reconciled = reconcileMobileMessageRenderItems(first, refreshed);

    expect(reconciled).toBe(first);
    expect(reconciled[0]).toBe(first[0]);
    expect(reconciled[1]).toBe(first[1]);
  });

  describe('reconciles explicit tool result status independently of the result body', () => {
    const rows = (toolResultIsError: boolean | undefined, content: string) => [
      message({ id: 'user', role: 'user', content: 'synthetic fixture', createdAt: at(1) }),
      toolUse('tool', 'Read', { file_path: 'synthetic.txt' }, 2),
      message({
        id: 'receipt', role: 'tool_result', toolUseId: 'tool', content,
        createdAt: at(3),
        agentMeta: toolResultIsError === undefined ? null : { toolResultIsError },
      }),
      message({ id: 'assistant', role: 'assistant', content: 'done', createdAt: at(4) }),
    ];
    const groupFor = (items: readonly MobileMessageRenderItem[]) => expectType(items[1], 'work_group');
    const toolFor = (items: readonly MobileMessageRenderItem[]) => expectType(groupFor(items).children[0], 'tool_group').tools[0];
    const workState = (items: readonly MobileMessageRenderItem[]) => {
      const step = projectMobileWorkActivities(groupFor(items).children, false).activities.find(item => item.kind === 'tool');
      if (!step) throw new Error('Expected a projected tool activity');
      return resolveWorkStepState(step);
    };

    it.each([
      [undefined, true, 'ordinary payload', false, true],
      [true, false, 'ordinary payload', true, false],
      [undefined, false, '<tool_use_error>literal text</tool_use_error>', true, false],
      [false, undefined, '<tool_use_error>literal text</tool_use_error>', false, true],
      [true, undefined, 'ordinary payload', true, false],
      [false, true, 'ordinary payload', false, true],
    ] as const)('refreshes %s → %s for the same tool result body', (from, to, body, oldError, newError) => {
      const before = buildMobileMessageRenderItems(rows(from, body));
      const next = buildMobileMessageRenderItems(rows(to, body));
      const previousTool = toolFor(before);
      const nextTool = toolFor(next);
      const { toolResultIsError: previousFlag, ...previousFields } = previousTool;
      const { toolResultIsError: nextFlag, ...nextFields } = nextTool;
      expect(previousFlag).toBe(from);
      expect(nextFlag).toBe(to);
      expect(nextFields).toEqual(previousFields);
      expect(summarizeToolRowPresentation(previousTool).hasError).toBe(oldError);
      expect(workState(before)).toBe(oldError ? 'error' : 'completed');

      const reconciled = reconcileMobileMessageRenderItems(before, next);
      const reconciledTool = toolFor(reconciled);
      expect(reconciledTool).not.toBe(previousTool);
      expect(reconciledTool.toolResultIsError).toBe(to);
      expect(summarizeToolRowPresentation(reconciledTool).hasError).toBe(newError);
      expect(workState(reconciled)).toBe(newError ? 'error' : 'completed');
      expect(reconciled[0]).toBe(before[0]);
    });

    it.each([undefined, true, false])('reuses an equivalent tool result flag %s', flag => {
      const before = buildMobileMessageRenderItems(rows(flag, 'same'));
      const next = buildMobileMessageRenderItems(rows(flag, 'same'));
      expect(reconcileMobileMessageRenderItems(before, next)).toBe(before);
    });

    it('keeps existing result body refreshes working with an unchanged explicit status', () => {
      const before = buildMobileMessageRenderItems(rows(false, 'first'));
      const next = buildMobileMessageRenderItems(rows(false, 'second'));
      const reconciled = reconcileMobileMessageRenderItems(before, next);
      expect(toolFor(reconciled)).not.toBe(toolFor(before));
      expect(toolFor(reconciled).secondaryBody).toBe('second');
      expect(toolFor(reconciled).toolResultIsError).toBe(false);
      expect(summarizeToolRowPresentation(toolFor(reconciled)).hasError).toBe(false);
    });

    it('retains existing behavior when a tool result first becomes available', () => {
      const before = buildMobileMessageRenderItems(rows(undefined, '').filter(row => row.role !== 'tool_result'));
      const next = buildMobileMessageRenderItems(rows(false, 'new result'));
      const reconciled = reconcileMobileMessageRenderItems(before, next);
      expect(toolFor(reconciled)).not.toBe(toolFor(before));
      expect(toolFor(reconciled).secondaryBody).toBe('new result');
      expect(toolFor(reconciled).toolResultIsError).toBe(false);
      expect(workState(reconciled)).toBe('completed');
    });
  });

  it('groups consecutive tool calls and preserves matching tool_result previews', () => {
    const items = buildMobileMessageRenderItems([
      toolUse('read-1', 'Read', { file_path: '/repo/a.ts' }, 1),
      message({
        id: 'result-1',
        role: 'tool_result',
        toolUseId: 'read-1',
        content: 'file A',
        createdAt: at(2),
      }),
      toolUse('grep-1', 'Grep', { pattern: 'TODO' }, 3),
      message({
        id: 'answer',
        role: 'assistant',
        content: 'done',
        createdAt: at(10),
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['work_group', 'message']);
    const group = expectType(items[0], 'work_group');
    expect(group.children).toHaveLength(1);
    const tools = expectType(group.children[0], 'tool_group');
    expect(tools.key).toBe('tools-read-1');
    expect(tools.tools.map((tool) => [tool.label, tool.body, tool.secondaryBody])).toEqual([
      ['Read', 'Read(/repo/a.ts)', 'file A'],
      ['Grep', 'Grep(TODO)', undefined],
    ]);
  });

  it('extracts TodoWrite updates into one stable todo card instead of a tool row', () => {
    const todo1 = toolUse('todo-1', 'TodoWrite', {
      todos: [
        { content: 'Inspect desktop flow', status: 'in_progress' },
        { content: 'Patch mobile UI', status: 'pending' },
      ],
    }, 1);
    const todo2 = toolUse('todo-2', 'TodoWrite', {
      todos: [
        { content: 'Inspect desktop flow', status: 'completed' },
        { content: 'Patch mobile UI', status: 'in_progress' },
      ],
    }, 2);

    expect(extractTodosFromMessage(todo1)).toEqual([
      { content: 'Inspect desktop flow', status: 'in_progress', activeForm: undefined },
      { content: 'Patch mobile UI', status: 'pending', activeForm: undefined },
    ]);

    const items = buildMobileMessageRenderItems([
      todo1,
      todo2,
      message({ id: 'answer', role: 'assistant', content: 'patched', createdAt: at(5) }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['todo', 'message']);
    const todo = expectType(items[0], 'todo');
    expect(todo.key).toBe('todo-todo-1');
    expect(todo.todos).toEqual([
      { content: 'Inspect desktop flow', status: 'completed', activeForm: undefined },
      { content: 'Patch mobile UI', status: 'in_progress', activeForm: undefined },
    ]);
  });

  it('keeps interrupted historical plans frozen while the current plan is live', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'user-old', role: 'user', content: 'old turn', createdAt: at(1) }),
      toolUse('plan-old', 'update_plan', {
        plan: [{ step: 'Old task', status: 'in_progress' }],
      }, 2),
      message({ id: 'user-current', role: 'user', content: 'new turn', createdAt: at(3) }),
      toolUse('todo-current', 'TodoWrite', {
        todos: [{ content: 'Current task', status: 'in_progress' }],
      }, 4),
    ], { isSessionStreaming: true });

    const todos = items.filter((item) => item.type === 'todo');
    expect(todos).toHaveLength(2);
    expect(todos[0]).toMatchObject({ key: 'todo-plan-old', isStreaming: false });
    expect(todos[1]).toMatchObject({ key: 'todo-todo-current', isStreaming: true });
  });

  it('folds thinking, tools, todo, and intermediate assistant text before the final answer', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'start', createdAt: at(1) }),
      message({
        id: 'thinking',
        role: 'thinking',
        content: {
          kind: 'thinking',
          text: 'checking',
          durationMs: 1200,
          isRedacted: false,
          finishedAt: '2026-01-01T00:00:03.200Z',
        },
        createdAt: '2026-01-01T00:00:03.200Z',
      }),
      toolUse('read-1', 'Read', { file_path: '/repo/a.ts' }, 4),
      message({ id: 'mid', role: 'assistant', content: 'I found the file.', createdAt: at(5) }),
      toolUse('todo-1', 'TodoWrite', {
        todos: [{ content: 'Implement', status: 'completed' }],
      }, 6),
      message({ id: 'final', role: 'assistant', content: 'Final answer', createdAt: at(8) }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'todo', 'message']);
    const group = expectType(items[1], 'work_group');
    expect(group.key).toBe('work-summary-thinking');
    expect(group.children.map((child) => child.type)).toEqual([
      'work_group',
      'message',
    ]);
    const actions = expectType(group.children[0], 'work_group');
    expect(actions.key).toBe('work-thinking');
    expect(actions.children.map((child) => child.type)).toEqual(['thinking', 'tool_group']);
    const todo = expectType(items[2], 'todo');
    expect(todo.todos).toEqual([{ content: 'Implement', status: 'completed', activeForm: undefined }]);
  });

  it('anchors completed work duration to the user message like desktop', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'start', createdAt: at(1) }),
      message({
        id: 'thinking',
        role: 'thinking',
        content: { kind: 'thinking', text: 'checking', durationMs: 15_000, isRedacted: false },
        createdAt: at(17),
      }),
      message({ id: 'final', role: 'assistant', content: 'Final answer', createdAt: at(25) }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    const group = expectType(items[1], 'work_group');
    expect(group.durationMs).toBe(24_000);
  });

  it('keeps unfinished trailing work visible when no final assistant answer exists yet', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'user', role: 'user', content: 'start', createdAt: at(1) }),
      message({
        id: 'thinking',
        role: 'thinking',
        content: { kind: 'thinking', text: 'checking', durationMs: 0, isRedacted: false },
        createdAt: at(2),
      }),
      toolUse('bash-1', 'Bash', { command: 'pnpm test' }, 3),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group']);
    const group = expectType(items[1], 'work_group');
    expect(group.children.map((child) => child.type)).toEqual(['thinking', 'tool_group']);
    expect(group.isStreaming).toBe(false);
  });

  it('keeps active streaming turn work visible until the turn ends', () => {
    const messages = [
      message({ id: 'user', role: 'user', content: 'start', createdAt: at(1) }),
      message({
        id: 'thinking',
        role: 'thinking',
        content: { kind: 'thinking', text: 'checking', durationMs: 0, isRedacted: false },
        createdAt: at(2),
      }),
      toolUse('bash-1', 'Bash', { command: 'pnpm test' }, 3),
      message({
        id: 'answer',
        role: 'assistant',
        content: 'partial answer',
        agentMeta: { isStreaming: true },
        createdAt: at(4),
      }),
    ];

    const streamingItems = buildMobileMessageRenderItems(messages, { isSessionStreaming: true });
    expect(streamingItems.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    const activeGroup = expectType(streamingItems[1], 'work_group');
    expect(activeGroup.children.map((child) => child.type)).toEqual(['thinking', 'tool_group']);
    expect(activeGroup.isStreaming).toBe(false);

    const completedItems = buildMobileMessageRenderItems(
      messages.map((item) => item.id === 'answer'
        ? { ...item, agentMeta: { isStreaming: false } }
        : item),
      { isSessionStreaming: false },
    );
    expect(completedItems.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
  });

  it('keeps active remote turn visible when only session running state is known', () => {
    const messages = [
      message({ id: 'user', role: 'user', content: 'start', createdAt: at(1) }),
      message({
        id: 'thinking',
        role: 'thinking',
        content: { kind: 'thinking', text: 'checking', durationMs: 0, isRedacted: false },
        createdAt: at(2),
      }),
      toolUse('bash-1', 'Bash', { command: 'pnpm test' }, 3),
      message({
        id: 'answer',
        role: 'assistant',
        content: 'partial answer without message streaming metadata',
        createdAt: at(4),
      }),
    ];

    const runningItems = buildMobileMessageRenderItems(messages, { isSessionStreaming: true });
    expect(runningItems.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    expect(expectType(runningItems[1], 'work_group').isStreaming).toBe(false);

    const idleItems = buildMobileMessageRenderItems(messages, { isSessionStreaming: false });
    expect(idleItems.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
  });

  it('keeps answered ask_user, plan_review, and system messages as visible stream messages', () => {
    const systemRole = 'system' as RemoteMessageRole;
    const items = buildMobileMessageRenderItems([
      message({
        id: 'ask',
        role: 'ask_user',
        content: {
          status: 'answered',
          questions: [{ question: 'Deploy?' }],
          answers: { 'Deploy?': 'yes' },
        },
        createdAt: at(1),
      }),
      message({
        id: 'plan',
        role: 'plan_review',
        content: { status: 'approved', plan: '1. Do it' },
        createdAt: at(2),
      }),
      message({
        id: 'system',
        role: systemRole,
        content: 'Session restored',
        createdAt: at(3),
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'message', 'message']);
    expect(items.map((item) => expectType(item, 'message').message.kind)).toEqual([
      'ask_user',
      'plan_review',
      'system',
    ]);
  });

  it('renders a Task tool-call as an agent_task card linked to its live update by toolUseId', () => {
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['task-tool', {
        provider: 'claude-code',
        taskId: 'sub-1',
        parentToolUseId: 'task-tool',
        status: 'completed',
        summary: 'Audited 3 files',
        usage: { totalTokens: 800, toolUses: 4 },
      }],
    ]);

    const items = buildMobileMessageRenderItems(
      [
        toolUse('task-tool', 'Task', { description: 'Audit parity', prompt: 'go' }, 1),
        message({ id: 'answer', role: 'assistant', content: 'done', createdAt: at(10) }),
      ],
      {},
      taskUpdates,
    );

    expect(items.map((item) => item.type)).toEqual(['work_group', 'message']);
    const group = expectType(items[0], 'work_group');
    const task = expectType(group.children[0], 'agent_task');
    expect(task.toolCall?.label).toBe('Task');
    expect(task.update?.status).toBe('completed');
    expect(task.update?.summary).toBe('Audited 3 files');
  });

  it('reconstructs a completed sub-agent task from the persisted tool result on reconnect (no live update)', () => {
    const items = buildMobileMessageRenderItems(
      [
        toolUse('task-reconnect', 'Task', { description: 'Audit parity', prompt: 'go' }, 1),
        message({
          id: 'task-result',
          role: 'tool_result',
          toolUseId: 'task-reconnect',
          content: 'Audited 3 files, all good',
          createdAt: at(2),
        }),
      ],
      {},
      undefined,
    );

    expect(items.map((item) => item.type)).toEqual(['work_group']);
    const task = expectType(expectType(items[0], 'work_group').children[0], 'agent_task');
    expect(task.update).toBeUndefined();
    expect(task.toolCall?.secondaryBody).toBe('Audited 3 files, all good');

    const content = task.toolCall?.source.content;
    const toolInput = content && typeof content === 'object' && !Array.isArray(content)
      ? (content as Record<string, unknown>).input
      : undefined;
    const model = buildAgentTaskCardModel({
      toolName: task.toolCall?.label,
      toolInput,
      update: task.update,
      result: task.toolCall?.secondaryBody,
    });
    expect(model.status).toBe('completed');
    expect(model.summary).toBe('Audited 3 files, all good');
    expect(model.title).toBe('Audit parity');
  });

  it('formats work durations with the desktop convention', () => {
    expect(formatDuration(400)).toBe('1s');
    expect(formatDuration(65_000)).toBe('1m 5s');
    expect(formatDuration(120_000)).toBe('2m');
  });

  it('inserts the fork origin marker at the fork creation boundary', () => {
    const items = buildMobileMessageRenderItems([
      message({ id: 'u1', role: 'user', content: 'parent context', createdAt: at(1) }),
      message({ id: 'a1', role: 'assistant', content: 'copied answer', createdAt: at(2) }),
      message({ id: 'u2', role: 'user', content: 'fork branch starts', createdAt: at(8) }),
    ]);

    expect(insertMobileForkOriginItem(items, {
      parentSessionId: 'parent',
      forkedAtMessageId: 'u1',
      forkedSessionCreatedAt: at(5),
    }).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'fork-origin-parent-u1',
      'message-u2',
    ]);

    const tailOnly = items.slice(2);
    expect(insertMobileForkOriginItem(tailOnly, {
      parentSessionId: 'parent',
      forkedAtMessageId: 'u1',
      forkedSessionCreatedAt: at(5),
    })).toBe(tailOnly);
  });

  describe('turn-final assistant marking', () => {
    function turnFinalKeys(items: readonly MobileMessageRenderItem[]): string[] {
      const keys: string[] = [];
      const visit = (item: MobileMessageRenderItem) => {
        if (item.type === 'message' && item.message.isTurnFinalAssistant === true) {
          keys.push(item.message.key);
        }
        if (item.type === 'work_group') item.children.forEach(visit);
        if (item.type === 'subagent_group') item.childItems.forEach(visit);
      };
      items.forEach(visit);
      return keys;
    }

    it('marks only the last non-empty assistant body of each turn', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'q1' }, createdAt: at(1) }),
        message({ id: 'a1-mid', role: 'assistant', content: '先看看代码', createdAt: at(2) }),
        toolUse('read-1', 'Read', { file_path: '/repo/a.ts' }, 3),
        message({ id: 'a1-final', role: 'assistant', content: '第一轮结论', createdAt: at(4) }),
        message({ id: 'u2', role: 'user', content: { text: 'q2' }, createdAt: at(5) }),
        message({ id: 'a2-final', role: 'assistant', content: '第二轮结论', createdAt: at(6) }),
      ]);

      expect(turnFinalKeys(items)).toEqual(['a1-final', 'a2-final']);
    });

    function backgroundContinuation(mainSummary: string) {
      return buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        toolUse('main-work', 'Read', { file_path: '/repo/a.ts' }, 2),
        message({
          id: 'main-summary',
          role: 'assistant',
          content: mainSummary,
          agentMeta: { turnCompleted: true },
          createdAt: at(3),
        }),
        toolUse('gate', 'Bash', { command: 'check gate' }, 4),
        message({
          id: 'gate-followup',
          role: 'assistant',
          content: '后台门禁已通过',
          agentMeta: { turnCompleted: true },
          createdAt: at(5),
        }),
      ]);
    }

    it('folds an earlier short sealed reply when a background task auto-continues the user request', () => {
      const items = backgroundContinuation('还有一个后台任务在跑。');

      expect(turnFinalKeys(items)).toEqual(['main-summary', 'gate-followup']);
      expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    });

    it('keeps an earlier sealed reply with a markdown image visible across a background auto-continuation', () => {
      const items = backgroundContinuation('图表如下 ![chart](https://example.com/chart.png)');

      expect(items.map((item) => item.type)).toEqual([
        'message',
        'work_group',
        'message',
        'work_group',
        'message',
      ]);
    });

    it('keeps an earlier sealed delivery-prose summary visible across a background auto-continuation', () => {
      const items = backgroundContinuation('## 正式总结\n\n- 第一条\n- 第二条\n- 第三条');

      expect(turnFinalKeys(items)).toEqual(['main-summary', 'gate-followup']);
      expect(items.map((item) => item.type)).toEqual([
        'message',
        'work_group',
        'message',
        'work_group',
        'message',
      ]);
    });

    it.each([
      {
        label: 'continuing tool and thinking',
        continuationTail: [
          toolUse('gate', 'Bash', { command: 'python local_delivery.py' }, 6),
          message({
            id: 'thinking-live',
            role: 'thinking',
            content: { thinking: 'Checking branch refs', isStreaming: true },
            createdAt: at(7),
          }),
        ],
      },
      {
        label: 'settled continuation tool followed by unsealed progress text',
        continuationTail: [
          toolUse('gate', 'Bash', { command: 'python local_delivery.py' }, 6),
          message({
            id: 'gate-result',
            role: 'tool_result',
            toolUseId: 'gate',
            content: 'ok',
            createdAt: at(7),
          }),
          message({
            id: 'progress-mid',
            role: 'assistant',
            content: '再核对一下日志',
            createdAt: at(8),
          }),
        ],
      },
    ])('suppresses action bar on sealed earlier sub-turn replies while the active tail is still streaming ($label)', ({ continuationTail }) => {
      const messages = [
        message({ id: 'u0', role: 'user', content: { text: 'prev' }, createdAt: at(1) }),
        message({
          id: 'a0',
          role: 'assistant',
          content: '上一轮回答',
          agentMeta: { turnCompleted: true },
          createdAt: at(2),
        }),
        message({ id: 'u1', role: 'user', content: { text: 'current' }, createdAt: at(3) }),
        toolUse('main-work', 'Read', { file_path: '/repo/a.ts' }, 4),
        message({
          id: 'main-summary',
          role: 'assistant',
          content: '## 阶段汇报\n\n- 第一项\n- 第二项\n- 第三项',
          agentMeta: { turnCompleted: true, turnUsageDetails: { totalTokens: 21_300_000 } },
          createdAt: at(5),
        }),
        ...continuationTail,
      ];

      expect(turnFinalKeys(buildMobileMessageRenderItems(messages, { isSessionStreaming: true }))).toEqual(['a0']);
      expect(turnFinalKeys(buildMobileMessageRenderItems(messages, { isSessionStreaming: false }))).toEqual([
        'a0',
        'main-summary',
      ]);
    });

    it('does not treat steer user messages as turn boundaries when marking turn-final assistants', () => {
      const messages = [
        message({ id: 'u1', role: 'user', content: { text: 'q1' }, createdAt: at(1) }),
        message({
          id: 'a1',
          role: 'assistant',
          content: '先汇报当前进度',
          agentMeta: { turnCompleted: true },
          createdAt: at(2),
        }),
        message({
          id: 'steer1',
          role: 'user',
          content: { text: '顺便再看下测试' },
          agentMeta: { delivery: 'steer' },
          createdAt: at(3),
        }),
        toolUse('t2', 'Bash', { command: 'pnpm test' }, 4),
      ];

      expect(turnFinalKeys(buildMobileMessageRenderItems(messages, { isSessionStreaming: true }))).toEqual([]);

      const unsealed = [
        message({ id: 'u1', role: 'user', content: { text: 'q1' }, createdAt: at(1) }),
        message({ id: 'a1', role: 'assistant', content: '中间回复', createdAt: at(2) }),
        message({
          id: 'steer1',
          role: 'user',
          content: { text: '补充一下' },
          agentMeta: { delivery: 'steer' },
          createdAt: at(3),
        }),
        message({ id: 'a2', role: 'assistant', content: '最终回复', createdAt: at(4) }),
      ];

      expect(turnFinalKeys(buildMobileMessageRenderItems(unsealed, { isSessionStreaming: false }))).toEqual(['a2']);
    });

    it('does not mark the tail turn when the loaded tail is actively streaming', () => {
      const messages = [
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        message({
          id: 'a1',
          role: 'assistant',
          content: '执行中的中间句',
          agentMeta: { isStreaming: true },
          createdAt: at(2),
        }),
      ];

      expect(turnFinalKeys(buildMobileMessageRenderItems(messages, { isSessionStreaming: true }))).toEqual([]);
      expect(turnFinalKeys(buildMobileMessageRenderItems(messages, { isSessionStreaming: false }))).toEqual(['a1']);
    });

    it('keeps completed tail actions visible while the next send starts before new user row loads', () => {
      const messages = [
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        message({ id: 'a1', role: 'assistant', content: '上一轮已完成回答', createdAt: at(2) }),
      ];

      expect(turnFinalKeys(buildMobileMessageRenderItems(messages, { isSessionStreaming: true }))).toEqual(['a1']);
    });

    it('keeps completed tail actions visible when a local system card trails the answer (PR #495 review)', () => {
      const messages = [
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        message({ id: 'a1', role: 'assistant', content: '上一轮已完成回答', createdAt: at(2) }),
        message({ id: 'card-pwd', role: 'system', content: '', systemCardType: 'pwd', createdAt: at(3) }),
      ];

      expect(turnFinalKeys(buildMobileMessageRenderItems(messages, { isSessionStreaming: true }))).toEqual(['a1']);
    });

    it('keeps answered tail actions visible when a stale tool appears before the final assistant', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        toolUse('stale-tail-tool', 'Bash', { command: 'sleep 999' }, 2),
        message({
          id: 'a1',
          role: 'assistant',
          content: '上一轮已完成回答',
          agentMeta: { turnCompleted: true },
          createdAt: at(3),
        }),
      ], { isSessionStreaming: true });

      expect(turnFinalKeys(items)).toEqual(['a1']);
      const tools = expectType(expectType(items[1], 'work_group').children[0], 'tool_group');
      expect(tools.tools[0].toolSettled).toBe(true);
      expect(expectType(items[1], 'work_group').hasRunningTools).toBeUndefined();
    });

    it('keeps active-turn unsettled tools visible across idle-flushed answers and multi-phase folds on mobile', () => {
      const idleFlushed = [
        message({ id: 'u1', role: 'user', content: { text: 'check logs' }, createdAt: at(1) }),
        toolUse('bg-grep', 'Bash', { command: 'grep -rn timeout .' }, 2),
        message({ id: 'a1', role: 'assistant', content: '我已经查完结果。', createdAt: at(3) }),
      ];

      const liveItems = buildMobileMessageRenderItems(idleFlushed, { isSessionStreaming: true });
      const liveGroup = expectType(liveItems[1], 'work_group');
      expect(liveGroup.isStreaming).toBe(false);
      expect(liveGroup.hasRunningTools).toBe(true);
      expect(turnFinalKeys(liveItems)).toEqual([]);
      const liveToolGroup = expectType(liveGroup.children[0], 'tool_group');
      expect(liveToolGroup.tools[0].toolSettled).toBe(false);
      expect(projectRunningMobileToolActivities(liveGroup.children).map((step) => step.key)).toEqual(['bg-grep']);

      const settledItems = buildMobileMessageRenderItems([
        ...idleFlushed,
        message({ id: 'bg-grep-res', role: 'tool_result', toolUseId: 'bg-grep', content: 'done', createdAt: at(4) }),
      ], { isSessionStreaming: true });
      const settledGroup = expectType(settledItems[1], 'work_group');
      expect(settledGroup.hasRunningTools).toBeUndefined();
      expect(projectRunningMobileToolActivities(settledGroup.children)).toEqual([]);

      const reconciled = reconcileMobileMessageRenderItems(liveItems, settledItems);
      expect(reconciled[1]).not.toBe(liveItems[1]);
      expect(expectType(reconciled[1], 'work_group').hasRunningTools).toBeUndefined();

      const endedItems = buildMobileMessageRenderItems(idleFlushed, { isSessionStreaming: false });
      expect(expectType(endedItems[1], 'work_group').hasRunningTools).toBeUndefined();

      const multiPhaseItems = buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'inspect' }, createdAt: at(1) }),
        toolUse('bg-long', 'Bash', { command: 'grep -rn needle .' }, 2),
        message({ id: 'a-mid', role: 'assistant', content: '先看第一阶段。', createdAt: at(3) }),
        toolUse('t-next', 'Read', { file_path: '/repo/a.ts' }, 4),
        message({ id: 't-next-res', role: 'tool_result', toolUseId: 't-next', content: 'ok', createdAt: at(5) }),
        message({ id: 'a-late', role: 'assistant', content: '继续第二阶段。', createdAt: at(6) }),
      ], { isSessionStreaming: true });
      const summaryGroup = multiPhaseItems.find((item) => item.type === 'work_group');
      expect(summaryGroup?.type).toBe('work_group');
      if (summaryGroup?.type === 'work_group') {
        expect(summaryGroup.hasRunningTools).toBe(true);
        expect(projectRunningMobileToolActivities(summaryGroup.children).map((step) => step.key)).toEqual(['bg-long']);
      }
    });

    it('scopes unsettled tools to the active tail so historical turns never spin (PR #495 review)', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'q1' }, createdAt: at(1) }),
        toolUse('stale-tool', 'Bash', { command: 'sleep 999' }, 2),
        message({ id: 'a1', role: 'assistant', content: '第一轮结论', createdAt: at(3) }),
        message({ id: 'u2', role: 'user', content: { text: 'q2' }, createdAt: at(4) }),
        toolUse('live-tool', 'Bash', { command: 'pnpm test' }, 5),
      ], { isSessionStreaming: true });

      const tools = new Map<string, boolean | undefined>();
      const visit = (item: MobileMessageRenderItem) => {
        if (item.type === 'tool_group') {
          for (const tool of item.tools) tools.set(tool.key, tool.toolSettled);
        }
        if (item.type === 'work_group') item.children.forEach(visit);
      };
      items.forEach(visit);

      expect(tools.get('stale-tool')).toBe(true);
      expect(tools.get('live-tool')).toBe(false);
    });

    it('ignores orca worker reports as turn boundaries and skips subagent children', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        message({ id: 'a1', role: 'assistant', content: '汇报前的句子', createdAt: at(2) }),
        message({
          id: 'report',
          role: 'user',
          content: JSON.stringify({ orcaSource: 'worker', content: 'worker done' }),
          createdAt: at(3),
        }),
        message({ id: 'a2', role: 'assistant', content: '真正的收尾', createdAt: at(4) }),
      ]);

      expect(turnFinalKeys(items)).toEqual(['a2']);

      const subagentItems = buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        message({ id: 'outer-mid', role: 'assistant', content: '主线过程输出', createdAt: at(2) }),
        message({
          id: 'agent-1',
          role: 'tool_use',
          toolUseId: 'agent-1',
          content: { toolUseId: 'agent-1', toolName: 'Agent', input: { description: '子任务' } },
          createdAt: at(3),
        }),
        message({
          id: 'inner-u',
          role: 'user',
          content: { text: '子任务输入' },
          agentMeta: { parentUuid: 'agent-1' },
          createdAt: at(4),
        }),
        message({
          id: 'inner-a',
          role: 'assistant',
          content: '子 agent 内层输出',
          agentMeta: { parentUuid: 'agent-1' },
          createdAt: at(5),
        }),
        message({ id: 'outer-a', role: 'assistant', content: '主线收尾', createdAt: at(6) }),
      ]);

      expect(turnFinalKeys(subagentItems)).toEqual(['outer-a']);
    });

    it('keeps streaming subagent children from closing the outer active tail', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'u1', role: 'user', content: { text: 'q' }, createdAt: at(1) }),
        message({ id: 'outer-mid', role: 'assistant', content: '主线过程输出', createdAt: at(2) }),
        message({
          id: 'agent-1',
          role: 'tool_use',
          toolUseId: 'agent-1',
          content: { toolUseId: 'agent-1', toolName: 'Agent', input: { description: '子任务' } },
          createdAt: at(3),
        }),
        message({
          id: 'inner-u',
          role: 'user',
          content: { text: '子任务输入' },
          agentMeta: { parentUuid: 'agent-1' },
          createdAt: at(4),
        }),
        message({
          id: 'inner-a',
          role: 'assistant',
          content: '子 agent 内层输出',
          agentMeta: { parentUuid: 'agent-1' },
          createdAt: at(5),
        }),
      ], { isSessionStreaming: true });

      expect(turnFinalKeys(items)).toEqual([]);
      const subagent = expectType(items[2], 'subagent_group');
      expect(subagent.status).toBe('running');
    });

    it('treats a userless loaded window with active work as the active tail', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'mid', role: 'assistant', content: '加载窗口里的过程句', createdAt: at(2) }),
        toolUse('live-tool', 'Bash', { command: 'pnpm test' }, 3),
        message({ id: 'inner-progress', role: 'assistant', content: '还在继续', createdAt: at(4) }),
      ], { isSessionStreaming: true });

      expect(turnFinalKeys(items)).toEqual([]);
      const fold = expectType(items[0], 'work_group');
      expect(fold.isStreaming).toBe(true);
      const tools = expectType(expectType(fold.children[1], 'work_group').children[0], 'tool_group');
      expect(tools.tools[0].toolSettled).toBe(false);
    });
  });

  describe('合成续跑行(隐藏 UI 指令)', () => {
    it('drops synthetic trigger rows from render items while keeping them as turn boundaries', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'ask', role: 'user', content: { text: '帮我跑一下任务' }, createdAt: at(1) }),
        toolUse('stale-tool', 'Bash', { command: 'pnpm build' }, 2),
        message({
          id: 'synthetic-continue',
          role: 'user',
          content: { text: CONTINUE_AFTER_ERROR_PROMPT, images: [], files: [] },
          createdAt: at(3),
        }),
        toolUse('live-tool', 'Bash', { command: 'pnpm build --retry' }, 4),
      ], { isSessionStreaming: true });

      const messageBodies = items
        .filter((item): item is Extract<MobileMessageRenderItem, { type: 'message' }> => item.type === 'message')
        .map((item) => item.message.body);
      expect(messageBodies).toEqual(['帮我跑一下任务']);
      expect(JSON.stringify(items)).not.toContain('[UI_ACTION_TRIGGER]');

      const staleGroup = expectType(expectType(items[1], 'work_group').children[0], 'tool_group');
      expect(staleGroup.tools[0].toolSettled).toBe(true);
      const liveGroup = expectType(expectType(items[2], 'work_group').children[0], 'tool_group');
      expect(liveGroup.tools[0].toolSettled).toBe(false);
    });
  });

  describe('历史窗口空洞', () => {
    const minutes = (value: number): string =>
      new Date(Date.parse('2026-07-31T06:00:00.000Z') + value * 60_000).toISOString();

    it('跨空洞不折成一条工作组，时长不横跨空洞', () => {
      const items = buildMobileMessageRenderItems([
        message({ id: 'ask', role: 'user', content: { text: '帮我解决下这个问题', images: [], files: [] }, createdAt: minutes(0) }),
        message({ id: 'head-thinking', role: 'thinking', content: { thinking: '先看仓库规则', durationMs: 2_000 }, createdAt: minutes(0) }),
        message({ id: 'head-tool', role: 'tool_use', toolUseId: 'head-tool', content: { toolUseId: 'head-tool', toolName: 'Read', input: { file_path: '/repo/AGENTS.md' } }, createdAt: minutes(1) }),
        message({ id: 'tail-tool', role: 'tool_use', toolUseId: 'tail-tool', content: { toolUseId: 'tail-tool', toolName: 'Bash', input: { command: 'gh pr view 1194' } }, createdAt: minutes(140) }),
        message({ id: 'tail-answer', role: 'assistant', content: 'PR #1194 已合并', createdAt: minutes(142) }),
      ], { isSessionStreaming: false });

      expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'work_group', 'message']);
      for (const item of items) {
        if (item.type !== 'work_group') continue;
        expect(item.durationMs ?? 0).toBeLessThan(30 * 60_000);
      }
    });
  });
});

function expectType<TType extends MobileMessageRenderItem['type']>(
  item: MobileMessageRenderItem,
  type: TType,
): Extract<MobileMessageRenderItem, { type: TType }> {
  expect(item.type).toBe(type);
  return item as Extract<MobileMessageRenderItem, { type: TType }>;
}
