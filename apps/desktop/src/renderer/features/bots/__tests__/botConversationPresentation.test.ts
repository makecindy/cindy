import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, HistoryChatMessage } from '@/lib/makerChatStore';
import {
  HistoryViewHandoff,
  projectHistoryView,
  renderHistoryView,
  type HistoryViewSnapshot,
  type HistoryViewController,
} from '@cindy/maker-shared/message-window';
import { groupWorkRuns, type MessageRenderItem, type ToolSegmentRenderItem, type RenderItem } from '@/components/chat/messageWorkGroups';
import { readBotGroupProcessMessages, projectBotGroupProcess, type BotGroupProcessMessage } from '@cindy/maker-shared/botGroupChat';
import { buddyLetterReplyTargets, botProcessItems, botTimeGroupRows, botTurnContinuations, botUnreadBoundaryItemKey, isBuddyTaskLetterMessage, latestBotAvatarItemKey, latestSettledAssistantMs, simplifyBotRenderItems, tailReplyClientIds } from '../botConversationPresentation';
import { collectBotMessageTimeGroups, findFirstUnreadBotReplyClientId } from '../botConversationTimeline';
import { confirmRemoteUsers, projectRemoteUsers, reserveRemoteUser } from '../../../lib/remoteUserHandoff';
import { cloudTranscriptMessageToChatMessage } from '../useCompanionCloudScrollback';

const message = (id: string, role: ChatMessage['role'], content = id,
  extra: Partial<ChatMessage> = {}): MessageRenderItem => ({
  type: 'message', key: `msg-${id}`, message: { clientId: id, role, content, ...extra },
});
const tool = (id: string): ToolSegmentRenderItem => ({ type: 'tool_segment', key: `tools-${id}`,
  toolCalls: [{ clientId: id, role: 'tool_use', toolUseId: id, toolName: 'exec', content: '' }],
  resultMap: new Map([[id, 'error evidence']]), settledIds: new Set([id]), resultTsMap: new Map(),
});
const proseIds = (items: RenderItem[]) => items.flatMap((item) =>
  item.type === 'message' && item.message.role === 'assistant' ? [item.message.clientId] : []);
const allKeys = (items: readonly RenderItem[]): string[] => items.flatMap((item) =>
  item.type === 'work_group' ? allKeys(item.children) : [item.key]);
const shape = (items: readonly RenderItem[]): string => items.map((item) => item.type === 'work_group'
  ? `${item.key}${item.isStreaming ? '*' : ''}[${shape(item.children)}]` : item.key).join(', ');
const project = (items: RenderItem[], streaming: boolean) =>
  simplifyBotRenderItems(groupWorkRuns(items, streaming), streaming);

it('shows a historical scheduled final result so opening the chat can mark it read (#9835)', () => {
  const previous = message('previous', 'assistant', 'Earlier answer', {
    turnCompleted: true, createdAt: '2026-11-10T10:00:00.000Z',
  });
  const scheduled = message('schedule-result:run-1', 'assistant', 'Scheduled result', {
    createdAt: '2026-11-10T10:01:00.000Z',
  });
  const visible = botProcessItems(groupWorkRuns([previous, scheduled], false), false);
  expect(proseIds(visible)).toEqual(['previous', 'schedule-result:run-1']);
  expect(latestSettledAssistantMs(visible)).toBe(Date.parse('2026-11-10T10:01:00.000Z'));
  expect(proseIds(project([previous, { ...scheduled, message: {
    ...scheduled.message, turnCompleted: false,
  } }], false))).toEqual(['previous']);
});

it('keeps working prose through streaming metadata and tools, folding only after the answer', () => {
  const user = message('u', 'user');
  const progress = message('progress', 'assistant', 'Checking the refresh', { isStreaming: true });
  const marked = message('progress', 'assistant', 'Checking the refresh', { assistantPhase: 'commentary' });
  for (const source of [[user, progress], [user, marked], [user, marked, tool('read')]]) {
    expect(proseIds(project(source, true))).toContain('progress');
  }
  const completed = project([user, marked, tool('read'), message('final', 'assistant', 'Done', { turnCompleted: true })], false);
  expect(proseIds(completed)).toEqual(['final']);
  expect(allKeys(completed)).toContain('msg-progress');
  expect(completed.some(item => item.type === 'work_group' && !item.isStreaming)).toBe(true);
});

describe('teammate final-result presentation', () => {
  const unreadKey = (rows: RenderItem[], boundary = 5_000, streaming = false) => {
    const items = botProcessItems(groupWorkRuns(rows, streaming), streaming);
    const unread = findFirstUnreadBotReplyClientId(items.flatMap(item =>
      item.type === 'message' ? [item.message] : []), boundary);
    return { items, key: botUnreadBoundaryItemKey(items, unread, botTurnContinuations(items)) };
  };

  it.each([true, false])('places the reply clock above its visible process (streaming=%s)', streaming => {
    const start = Date.parse('2026-11-24T18:09:00Z');
    const end = start + 5 * 60_000;
    const rows = [
      message('ask', 'user', 'Ready?', { createdAt: new Date(start).toISOString() }),
      tool('read'),
      message('answer', 'assistant', 'Done', {
        createdAt: new Date(end).toISOString(), assistantPhase: 'final_answer',
        isStreaming: streaming, turnCompleted: !streaming,
      }),
    ];
    const items = botProcessItems(groupWorkRuns(rows, streaming), streaming);
    const groups = collectBotMessageTimeGroups(items.flatMap(item => item.type === 'message' ? [item.message] : []));
    const continuations = botTurnContinuations(items);
    expect(items[1]?.type).toBe('work_group');
    expect([...botTimeGroupRows(items, groups, continuations)]).toEqual([
      ['msg-ask', start], [items[1]!.key, end],
    ]);
    expect([...botTimeGroupRows(items.slice(2), groups, continuations)]).toEqual([['msg-answer', end]]);
  });

  it('puts NEW before the same-turn process, including intervening media', () => {
    const rows: RenderItem[] = [message('u', 'user'), tool('one'),
      { type: 'tool_media', key: 'media-one', items: [{ kind: 'image', url: 'xdt-image://fixture.png' }] },
      message('answer', 'assistant', 'Result', { createdAt: new Date(7_000).toISOString(), turnCompleted: true })];
    const { items, key } = unreadKey(rows);
    expect(key).toBe(items.find(item => item.type === 'work_group')?.key);
    expect(key).not.toBe('msg-answer');
  });

  it.each([true, false])('does not cross a completed reply into a previous turn (user boundary=%s)', userBoundary => {
    const { items, key } = unreadKey([message('u', 'user'), tool('one'),
      message('old', 'assistant', 'Read result', { createdAt: new Date(4_000).toISOString(), turnCompleted: true }),
      ...(userBoundary ? [message('u2', 'user')] : []), tool('two'),
      message('answer', 'assistant', 'New result', { createdAt: new Date(7_000).toISOString(), turnCompleted: true })]);
    const replyIndex = items.findIndex(item => item.key === 'msg-answer');
    expect(key).toBe(items[replyIndex - 1]?.key);
    expect(items[replyIndex - 1]?.type).toBe('work_group');
  });

  it('keeps NEW outside the process when live commentary folds on completion', () => {
    const prefix = [message('u', 'user'), tool('one'), message('progress', 'assistant', 'Working', {
      assistantPhase: 'commentary', createdAt: new Date(6_000).toISOString(),
    })];
    for (const streaming of [true, false]) {
      const { items, key } = unreadKey([...prefix, message('answer', 'assistant', 'Result', {
        assistantPhase: 'final_answer', createdAt: new Date(7_000).toISOString(),
        isStreaming: streaming, turnCompleted: !streaming,
      })], 5_000, streaming);
      expect(key).toBe(items.find(item => item.type === 'work_group')?.key);
    }
  });

  it('keeps a reply at its own boundary across an unloaded history gap or without a process', () => {
    const answer = message('answer', 'assistant', 'Result', { createdAt: new Date(4_000_000).toISOString(), turnCompleted: true });
    const oldTool = tool('old');
    oldTool.toolCalls[0].createdAt = new Date(1_000).toISOString();
    for (const rows of [[answer], [message('u', 'user'), oldTool, answer]]) {
      expect(unreadKey(rows).key).toBe('msg-answer');
    }
    expect(unreadKey([answer], 5_000_000).key).toBeNull();
  });

  it('keeps NEW visible if the process was cropped out of the render window', () => {
    const { items } = unreadKey([message('u', 'user'), tool('one'),
      message('answer', 'assistant', 'Result', { createdAt: new Date(7_000).toISOString(), turnCompleted: true })]);
    const reply = items.find(item => item.key === 'msg-answer')!;
    expect(botUnreadBoundaryItemKey([reply], 'answer', botTurnContinuations(items))).toBe('msg-answer');
    const first = message('first', 'assistant', 'First part', { createdAt: new Date(6_000).toISOString() });
    const continuation = [items[1]!, first, reply];
    expect(botUnreadBoundaryItemKey([first, reply], 'answer', botTurnContinuations(continuation))).toBe('msg-first');
  });

  it('does not pull an unread system-card result into the preceding process', () => {
    const { key } = unreadKey([message('u', 'user'), tool('one'),
      message('receipt', 'assistant', 'Delivered', { createdAt: new Date(7_000).toISOString(), systemCardType: 'bot-session-task-message' })]);
    expect(key).toBe('msg-receipt');
  });

  it.each([true, false])('keeps one portrait per turn, including proactive turns (user boundary=%s)', userBoundary => {
    const rows = [message('u', 'user'), tool('one'),
      message('answer-one', 'assistant', 'First result', { turnCompleted: true }),
      ...(userBoundary ? [message('u2', 'user')] : []), tool('two'),
      message('answer-two', 'assistant', 'Second result', { turnCompleted: true }),
      message('u3', 'user'), message('answer-only', 'assistant', 'Direct result', { turnCompleted: true })];
    const projected = botProcessItems(groupWorkRuns(rows, false), false);
    expect([...botTurnContinuations(projected)]).toEqual(['msg-answer-one', 'msg-answer-two']);
  });

  it.each([true, false])('keeps private prose out of the owner chat, including folded history (streaming=%s)', streaming => {
    const trace = message('trace', 'assistant', '', { systemCardType: 'bot-direct-message' });
    const internal = message('internal', 'assistant', 'Internal answer', {
      botPrivateReply: true, assistantPhase: 'final_answer', turnCompleted: true,
    });
    const rows = [trace, internal, tool('audit'), message('owner', 'assistant', 'Owner answer', {
      botPrivateReply: false, turnCompleted: true,
    }), message('error', 'error', 'Action required')];
    const result = botProcessItems(groupWorkRuns(rows, streaming), streaming);
    expect(allKeys(result)).not.toContain('msg-internal');
    expect(allKeys(result)).toEqual(expect.arrayContaining(['msg-trace', 'msg-owner', 'msg-error', 'tools-audit']));
    expect(internal.message.content).toBe('Internal answer');
  });
  it.each(['retrying', 'completed', 'exhausted', 'stopped'] as const)(
    'retains failed sampling output in work history when the retry is %s', (ending) => {
      const result = project([
        message('u', 'user'),
        message('failed', 'assistant', 'Opening from failed attempt', {
          assistantPhase: 'final_answer', failedSamplingAttempt: true, turnCostUsd: 0.1,
        }),
        message('failed-commentary', 'assistant', 'Preparing another opening', {
          assistantPhase: 'commentary', failedSamplingAttempt: true,
        }),
        ...(ending === 'completed'
          ? [message('intro', 'assistant', 'Accepted intro'),
            message('success', 'assistant', 'Successful opening', { assistantPhase: 'final_answer', turnCompleted: true })]
          : ending === 'retrying' ? [] : [message('error', 'error', 'Reply interrupted')]),
      ], ending === 'retrying');
      expect(proseIds(result)).toEqual(ending === 'completed' ? ['intro', 'success'] : []);
      expect(allKeys(result)).toContain('msg-failed');
      expect(allKeys(result)).toContain('msg-failed-commentary');
    });
  it('keeps coordination input hidden while process, explicit inputs, results and errors remain visible', () => {
    const rows = [message('coordination', 'user', '[UI_ACTION_TRIGGER]File agreement', { isSyntheticTrigger: true }),
      tool('audit'), message('visible-input', 'user', 'Requested status'),
      message('result', 'assistant', 'Final result', { turnCompleted: true }), message('error', 'error', 'Action required')];
    expect(shape(project(rows, false))).toBe('work-audit[tools-audit], msg-visible-input, msg-result, msg-error');
  });

  it('folds process rows into the normal work summary and keeps final answers without mutating history', () => {
    const input = [message('u', 'user'), message('a', 'assistant'), tool('t1'),
      message('b', 'assistant'), tool('t2'), message('final', 'assistant', 'Result', { turnCompleted: true })];
    const result = project(input, false);
    expect(proseIds(result)).toEqual(['final']);
    expect(shape(result)).toBe('msg-u, work-summary-t1[msg-a, work-t1[tools-t1], msg-b, work-t2[tools-t2]], msg-final');
    expect(input[1]).toEqual(message('a', 'assistant'));
  });

  it('keeps every unsealed segment visible from its first delta until the final answer', () => {
    const start = [message('u', 'user'), message('a', 'assistant', 'A', { isStreaming: true })];
    expect(proseIds(project(start, true))).toEqual(['a']);
    const work = [...start, tool('t1')];
    expect(proseIds(project(work, true))).toEqual(['a']);
    expect(shape(project(work, true))).toBe('msg-u, msg-a, work-t1*[tools-t1]');
    const continued = project([...work, message('b', 'assistant', 'B', { isStreaming: true })], true);
    expect(proseIds(continued)).toEqual(['a', 'b']);
    expect(shape(continued)).toBe('msg-u, msg-a, work-t1[tools-t1], msg-b');
    const done = project([...work, message('b', 'assistant', 'B', { turnCompleted: true })], false);
    expect(proseIds(done)).toEqual(['b']);
    expect(shape(done)).toBe('msg-u, work-summary-t1[msg-a, work-t1[tools-t1]], msg-b');
  });

  it.each(['stopped', 'failed', 'history'])('retains useful progress with no final: %s', () => {
    const input = [message('u', 'user'), message('a', 'assistant'), tool('t1'),
      message('last', 'assistant'), tool('t2'), message('err', 'error')];
    const result = project(input, false);
    expect(proseIds(result)).toEqual(['a', 'last']);
    expect(shape(result)).toBe('msg-u, msg-a, work-t1[tools-t1], msg-last, work-t2[tools-t2], msg-err');
  });

  it('keeps all blocks of sealed replies across continuation tools and history reloads', () => {
    const input = [message('u', 'user'), message('progress', 'assistant'), tool('t1'),
      message('first', 'assistant'), message('second', 'assistant', 'Second', { turnCompleted: true }),
      tool('t2'), message('third', 'assistant'),
      message('fourth', 'assistant', 'Fourth', { turnCompleted: true })];
    for (const streaming of [true, false]) {
      const result = project(input, streaming);
      expect(proseIds(result)).toEqual(['first', 'second', 'third', 'fourth']);
      expect(shape(result)).toBe('msg-u, work-summary-t1[msg-progress, work-t1[tools-t1]], msg-first, msg-second, work-t2[tools-t2], msg-third, msg-fourth');
    }
  });

  it('does not extend a seal across thinking removed from public execution', () => {
    const result = simplifyBotRenderItems([message('progress', 'assistant'),
      message('private', 'thinking'), message('first', 'assistant'),
      message('second', 'assistant', 'Second', { turnCompleted: true })], true);
    expect(proseIds(result)).toEqual(['progress', 'first', 'second']);
    expect(allKeys(result)).not.toContain('msg-private');
  });

  it.each<RenderItem>([
    message('file', 'assistant', '', { files: [{ name: 'report.pdf', path: '/report.pdf' }], turnCompleted: true }),
    message('image', 'assistant', '', {
      images: [{ url: '/picture.png', mimeType: 'image/png', originalName: 'picture.png' }], turnCompleted: true,
    }),
    { type: 'tool_media', key: 'media', items: [{ kind: 'image', url: '/picture.png' }] },
    { type: 'ghost_card', key: 'card', callId: 'call', ghostId: 'plugin', tool: 'render',
      toolCall: { clientId: 'call', role: 'tool_use', content: '' }, settled: true },
  ])('preserves progress history when an attachment or card arrives: $key', (delivery) => {
    const input = [message('u', 'user'), message('progress', 'assistant', '正在生成'), tool('t'), delivery];
    for (const streaming of [true, false]) {
      const result = project(input, streaming);
      expect(proseIds(result)).toContain('progress');
      expect(result.some((item) => item.key === delivery.key)).toBe(true);
      expect(allKeys(result)).toContain('msg-progress');
    }
  });

  it('keeps a persisted task result receipt visible next to the work fold', () => {
    const receipt = message('receipt', 'assistant', '', {
      systemCardType: 'bot-session-task-result',
      systemCardData: { botCollaboration: { role: 'delegation-result' } },
    });
    const input = [message('u', 'user'), message('progress', 'assistant'), tool('t'), receipt];
    expect(shape(project(input, true))).toBe('msg-u, msg-progress, work-t*[tools-t], msg-receipt');
    expect(shape(project(input, false))).toBe('msg-u, msg-progress, work-t[tools-t], msg-receipt');
  });

  it('retains a later explanation after partial delivery and ignores unverified file candidates', () => {
    const result = project([message('u', 'user'),
      message('file', 'assistant', '', { files: [{ name: 'partial.pdf', path: '/partial.pdf' }] }),
      message('explanation', 'assistant', 'Only part of the export completed'), tool('failed'),
      { type: 'generated_files', key: 'candidates', files: [
        { name: 'missing.pdf', path: '/missing.pdf', source: 'command' },
      ], turnStartMs: null, turnEndMs: null }, message('error', 'error')], false);
    expect(proseIds(result)).toEqual(['file', 'explanation']);
    expect(allKeys(result)).toContain('msg-error');
  });

  it('confirmed generated output preserves sealed answers and does not suppress a later turn fallback', () => {
    const input: RenderItem[] = [message('u', 'user'), message('progress', 'assistant'), tool('t'),
      message('final', 'assistant', 'Finished', { turnCompleted: true }),
      { type: 'generated_files', key: 'files', files: [{ name: 'report.pdf', path: '/report.pdf', source: 'tool' }],
        turnStartMs: 1000, turnEndMs: 5000 },
      message('u2', 'user'), message('explanation', 'assistant'), tool('failed')];
    const result = simplifyBotRenderItems(groupWorkRuns(input, false), false, new Set(['files']));
    expect(proseIds(result)).toEqual(['final', 'explanation']);
    expect(shape(result)).toBe('msg-u, work-summary-t[msg-progress, work-t[tools-t]], msg-final, files, msg-u2, msg-explanation, work-failed[tools-failed]');
  });

  it('does not extend a final seal or delivery fallback across a history gap without tools', () => {
    const first = message('legacy', 'assistant', 'Earlier answer', { createdAt: '2026-07-23T16:31:00Z' });
    const last = message('sealed', 'assistant', 'Latest answer', {
      createdAt: '2026-07-25T15:29:33Z', turnCompleted: true,
    });
    expect(proseIds(project([first, last], true))).toEqual(['legacy', 'sealed']);
    const file = message('file', 'assistant', '', {
      createdAt: '2026-07-25T15:29:33Z', files: [{ name: 'report.pdf', path: '/report.pdf' }],
    });
    expect(proseIds(project([first, file], false))).toEqual(['legacy', 'file']);
  });

  it('does not infer commentary from words, paragraph length or markdown shape', () => {
    const text = '# Report\n' + '先查市场 final result '.repeat(100);
    const input = [message('u', 'user'), message('long', 'assistant', text), tool('t'),
      message('answer', 'assistant', '先安装')];
    const result = project(input, false);
    expect(proseIds(result)).toEqual(['long', 'answer']);
    expect(allKeys(result)).toContain('msg-long');
  });

  it('keeps completed answers across continuation tools, synthetic triggers and real user turns', () => {
    const input = [message('u', 'user'), message('sealed', 'assistant', 'Done', { turnCompleted: true }),
      tool('t'), message('trigger', 'user', '', { isSyntheticTrigger: true }),
      message('continuing', 'assistant'), tool('t2'), message('u2', 'user'), message('new', 'assistant')];
    const result = project(input, true);
    expect(proseIds(result)).toEqual(['sealed', 'continuing', 'new']);
    expect(allKeys(result)).not.toContain('msg-trigger');
  });

  it('keeps authorization, questions, errors, attachments and tool deliveries while running', () => {
    const cards: RenderItem[] = [
      message('auth', 'assistant', '', { systemCardType: 'bot-authorization' }),
      message('ask', 'ask_user', 'Which?', { askUserStatus: 'answered' }),
      message('err', 'error'),
      message('file', 'assistant', '', { files: [{ name: 'report.pdf', path: '/report.pdf' }] }),
      message('picture', 'assistant', '![Image](/picture.png)'),
      { type: 'tool_media', key: 'media', items: [{ kind: 'image', url: '/generated.png' }] },
      { type: 'generated_files', key: 'files', files: [], turnStartMs: null, turnEndMs: null },
    ];
    const result = project([message('u', 'user'), ...cards, tool('later')], true);
    for (const card of cards) expect(result.some((item) => item.key === card.key)).toBe(true);
  });

  it('drops empty avatar rows but keeps thinking inside the work fold without changing stored content', () => {
    const thinking = message('private', 'thinking', 'Not public execution');
    const input: RenderItem[] = [message('u', 'user'), message('empty', 'assistant', '  '),
      { type: 'work_group', key: 'work-nested', isStreaming: false, children: [thinking, tool('t')] },
      message('answer', 'assistant')];
    expect(shape(project(input, false))).toBe('msg-u, work-nested[msg-private, tools-t], msg-answer');
    expect(thinking).toEqual(message('private', 'thinking', 'Not public execution'));
  });

  it('preserves a finished turn\'s lazy history without eagerly calling expansion or retry', () => {
    const deferred = { owner: {}, key: 'range', expanded: false, loading: false, failed: false,
      toggle: vi.fn(), retry: vi.fn(), setVisible: vi.fn() };
    const group: RenderItem = { type: 'work_group', key: 'work-history', isStreaming: false,
      children: [], deferred };
    const input = [message('u', 'user'), group, message('final', 'assistant')];
    const unloaded = simplifyBotRenderItems(input, false);
    expect(shape(unloaded)).toBe('msg-u, work-history[], msg-final');
    expect(unloaded).toContain(group);
    const loaded = { ...group, children: [message('thinking', 'thinking'), message('public', 'assistant'), tool('t')] };
    const result = simplifyBotRenderItems([input[0], loaded as RenderItem, input[2]], false);
    expect(shape(result)).toBe('msg-u, work-history[msg-thinking, msg-public, tools-t], msg-final');
    expect(deferred.toggle).not.toHaveBeenCalled();
    expect(deferred.retry).not.toHaveBeenCalled();
    expect(group.deferred).toBe(deferred);
  });

  it('keeps deferred history controls while the turn runs when lifting a reply after one nested work group', () => {
    const deferred = { owner: {}, key: 'range', expanded: false, loading: false, failed: true,
      previewComplete: false, toggle: vi.fn(), retry: vi.fn(), setVisible: vi.fn() };
    const nested: RenderItem = { type: 'work_group', key: 'work-inner', isStreaming: false, children: [tool('t')] };
    const reply = message('delivered', 'assistant', 'Here is the result', { explicitDelivery: true });
    const history: RenderItem = { type: 'work_group', key: 'work-history', isStreaming: false, children: [nested, reply], deferred };
    const result = simplifyBotRenderItems([history], true);
    expect(shape(result)).toBe('work-history[work-inner[tools-t]], msg-delivered');
    const retained = result[0];
    expect(retained.type === 'work_group' && retained.deferred).toBe(deferred);
    expect(result[1]).toBe(reply);
    expect(deferred.setVisible).not.toHaveBeenCalled();
    expect(deferred.retry).not.toHaveBeenCalled();
    expect(history.children).toEqual([nested, reply]);
    const complete = simplifyBotRenderItems([{ ...history, deferred: undefined }], true);
    expect(complete).toEqual([nested, reply]);
  });

  it('shows a running turn as a live work group and preserves its fold beside the finished answer', () => {
    const at = (offset: number) => new Date(Date.parse('2026-10-15T08:00:00Z') + offset).toISOString();
    const running = [message('u', 'user', 'Fix it', { createdAt: at(0) }),
      message('think', 'thinking', 'Looking at refresh', { createdAt: at(1000) }),
      { ...tool('read'), toolCalls: [{ ...tool('read').toolCalls[0], createdAt: at(2000) }] }];
    const live = project(running, true);
    expect(shape(live)).toBe('msg-u, work-think*[msg-think, tools-read]');
    const liveGroup = live[1];
    expect(liveGroup.type === 'work_group' && liveGroup.startedAtMs).toBe(Date.parse(at(0)));

    const finished = project([...running,
      message('answer', 'assistant', 'Done', { createdAt: at(9000), turnCompleted: true })], false);
    expect(shape(finished)).toBe('msg-u, work-think[msg-think, tools-read], msg-answer');
    expect(proseIds(finished)).toEqual(['answer']);
  });

  it('splits a folded summary around an explicitly delivered reply and keeps the original key first', () => {
    const at = (offset: number) => new Date(Date.parse('2026-10-15T08:00:00Z') + offset).toISOString();
    const summary: RenderItem = { type: 'work_group', key: 'work-summary-x', isStreaming: false,
      startedAtMs: Date.parse(at(0)), durationMs: 10_000, children: [
        message('note', 'assistant', 'Checking', { createdAt: at(1000) }),
        { type: 'work_group', key: 'work-a', isStreaming: false, children: [tool('a')] },
        message('told', 'assistant', 'Sent to the group', { createdAt: at(4000), explicitDelivery: true }),
        message('after', 'assistant', 'Continuing', { createdAt: at(6000) }),
        { type: 'work_group', key: 'work-b', isStreaming: false, children: [tool('b')] },
      ] };
    const result = simplifyBotRenderItems([message('u', 'user'), summary,
      message('final', 'assistant', 'Final', { turnCompleted: true })], true);
    expect(shape(result)).toBe('msg-u, work-summary-x[msg-note, work-a[tools-a]], msg-told, '
      + 'work-summary-x~msg-after[msg-after, work-b[tools-b]], msg-final');
    const [first, , second] = result.slice(1);
    expect(first.type === 'work_group' && [first.startedAtMs, first.durationMs]).toEqual([Date.parse(at(0)), 4000]);
    expect(second.type === 'work_group' && [second.startedAtMs, second.durationMs]).toEqual([Date.parse(at(4000)), 6000]);
  });
});

it('keeps appended result receipts visible while the teammate is busy, across hidden wakeups', () => {
  const input = [message('old-card', 'assistant', '', { systemCardType: 'bot-session-task' }),
    message('new-input', 'user'),
    message('result-1', 'assistant', '', { systemCardType: 'bot-session-task-result' }),
    message('wake', 'user', '', { isSyntheticTrigger: true }),
    message('result-2', 'assistant', '', { systemCardType: 'bot-session-task-result' }),
    message('working', 'assistant')];
  const result = project(input, true);
  expect(result.filter(item => item.type === 'message' && item.message.systemCardType === 'bot-session-task-result').map(item => item.key))
    .toEqual(['msg-result-1', 'msg-result-2']);
});

it('nests only explicitly bound results, preserving original anchor and human message order', () => {
  const card = { v: 1 as const, role: 'delegation-result' as const, delegationId: 'job', fromBotId: 'bot',
    fromBotName: 'Cindy', toBotId: null, toBotName: '', parentSessionId: 'chat', childSessionId: 'child', objective: 'Report',
    result: { runSequence: 1, status: 'completed' as const, text: 'Report contents', artifacts: [] } };
  const receipt = message('receipt', 'assistant', '', { systemCardType: 'bot-session-task-result', systemCardData: card });
  const anchor = message('anchor', 'assistant', '', { systemCardType: 'bot-session-task' });
  const final = message('final', 'assistant', 'Summary', { turnCompleted: true, botTaskResults: [card] });
  const input = [anchor, receipt, message('human', 'user'), message('progress', 'assistant'), tool('t'), final];
  expect(shape(project(input, false))).toBe('msg-anchor, msg-human, work-summary-t[msg-progress, work-t[tools-t]], msg-final');
  expect(final.message.botTaskResults).toEqual([card]);
  expect(allKeys(project(input.slice(0, -1), false))).toContain('msg-receipt');
  expect(allKeys(project([receipt, message('unrelated', 'assistant', 'Other', { turnCompleted: true })], false))).toContain('msg-receipt');
  expect(input[1]).toBe(receipt);
});

it('keeps explicitly delivered group private messages while the private model is working and after another reply', () => {
  const input = [message('u', 'user'), message('group', 'assistant', 'Group reply', { sourceGroup: { groupId: 'g-1' } }),
    message('progress', 'assistant', 'Working'), tool('running')];
  expect(proseIds(project(input, true))).toEqual(['group', 'progress']);
  expect(proseIds(project([...input, message('final', 'assistant', 'Result', { turnCompleted: true })], false))).toEqual(['group', 'final']);
});


describe('provider final streaming', () => {
  it('keeps incremental final text and its contiguous prose visible like ordinary tasks', () => {
    const prefix = [message('u', 'user'), message('process', 'assistant', 'Internal', { assistantPhase: 'commentary' })];
    for (const text of ['A', 'Answer', 'Answer with a reference']) {
      const final = message('answer', 'assistant', text, { assistantPhase: 'final_answer', isStreaming: true });
      expect(proseIds(project([...prefix, final], true))).toEqual(['process', 'answer']);
      expect(proseIds(project([...prefix, { ...final, message: { ...final.message, isStreaming: false } }], true))).toEqual(['process', 'answer']);
    }
    for (const streaming of [false, true]) {
      const completed = project([...prefix, message('answer', 'assistant', 'Answer', { assistantPhase: 'final_answer', turnCompleted: true })], streaming);
      expect(proseIds(completed)).toEqual(['answer']);
      expect(allKeys(completed)).toContain('msg-process');
      expect(completed.find(item => item.type === 'work_group')).toMatchObject({ isStreaming: false });
    }
  });
});

it('does not insert interleaved valid receipts ahead of live final prose and preserves exact host bindings', () => {
  const card = (id: string) => ({ v: 1 as const, role: 'delegation-result' as const, delegationId: id, fromBotId: 'bot',
    fromBotName: 'Cindy', toBotId: null, toBotName: '', parentSessionId: 'chat', childSessionId: id, objective: id,
    result: { runSequence: 1, status: 'completed' as const, text: 'Report', artifacts: [] } });
  const a = card('a'), b = card('b');
  const receipt = (id: string, data: ReturnType<typeof card>) => message(id, 'assistant', '', { systemCardType: 'bot-session-task-result', systemCardData: data });
  const streaming = message('answer', 'assistant', 'First words', { assistantPhase: 'final_answer', isStreaming: true });
  const input = [message('u', 'user'), streaming, receipt('b-result', b), receipt('a-result', a)];
  expect(allKeys(project(input, true))).toEqual(['msg-u', 'msg-answer']);
  const ended = { ...streaming, message: { ...streaming.message, isStreaming: false, turnCompleted: true, botTaskResults: [a] } };
  const visible = project([input[0], ended, ...input.slice(2)], false);
  expect(allKeys(visible)).toEqual(['msg-u', 'msg-answer', 'msg-b-result']);
  expect(ended.message.botTaskResults.map(value => value.childSessionId)).toEqual(['a']);
  expect(allKeys(project(input.slice(2), false))).toEqual(['msg-b-result', 'msg-a-result']);
});

it('keeps an unanswered historical receipt visible while the next user turn streams', () => {
  const data = { v: 1, role: 'delegation-result', delegationId: 'd', fromBotId: 'b',
    fromBotName: 'Cindy', toBotId: null, toBotName: '', parentSessionId: 'chat', childSessionId: 'child', objective: 'Task',
    result: { runSequence: 1, status: 'completed', text: 'Report', artifacts: [] } };
  const receipt = message('receipt', 'assistant', '', { systemCardType: 'bot-session-task-result', systemCardData: data });
  const history = [message('old-user', 'user'), receipt];
  expect(allKeys(project(history, false))).toContain('msg-receipt');
  const next = [...history, message('next-user', 'user'),
    message('next-answer', 'assistant', 'First words', { assistantPhase: 'final_answer', isStreaming: true })];
  expect(allKeys(project(next, true))).toEqual(['msg-old-user', 'msg-receipt', 'msg-next-user', 'msg-next-answer']);
});

it('keeps streaming component answers visible through commentary and later tools', () => {
  const body = '```cindy-ui\n' + JSON.stringify({ seq: 1, op: 'create', id: 'heading', kind: 'heading', props: { text: 'Result' } }) + '\n';
  const rows = [message('u', 'user'), message('rich', 'assistant', body, { assistantPhase: 'commentary', isStreaming: true }), tool('later')];
  expect(proseIds(project(rows, true))).toContain('rich');
  expect(rows[1].type === 'message' && rows[1].message.content).toBe(body);
});

describe('continuous teammate process', () => {
  it('keeps the journal openable when an opaque history group loads before its user row', () => {
    const empty: Extract<RenderItem, { type: 'work_group' }> = { type: 'work_group', key: 'work-summary-older', children: [], isStreaming: false,
      deferred: { key: 'older', owner: 'lane', expanded: false, loading: false, failed: false, toggle() {}, retry() {} } as never };
    const loaded: RenderItem = { ...empty, children: [tool('older')] };
    expect(botProcessItems([empty], false)[0]?.key).toBe(botProcessItems([loaded], false)[0]?.key);
  });
  it('keeps the standard switch card visible between stable process disclosures', async () => {
    const user = message('journal-user', 'user');
    const first = tool('first');
    const note = message('note', 'assistant', 'Found the cause', { assistantPhase: 'commentary' });
    const switched = message('switch', 'assistant', '', { systemCardType: 'agent-switch' });
    const stages = [[user, first], [user, first, note], [user, first, note, switched, tool('verify')]];
    const keys = stages.map((rows, index) => {
      const result = botProcessItems(groupWorkRuns(rows, true), true);
      const groups = result.filter(item => item.type === 'work_group');
      expect(groups).toHaveLength(index === 2 ? 2 : 1);
      expect(groups[0]).toMatchObject({ teammateJournal: true, isStreaming: true });
      return groups[0]!.key;
    });
    const done = botProcessItems(groupWorkRuns([...stages[2]!, message('final', 'assistant', 'Fixed and verified', { turnCompleted: true })], false), false);
    expect(done[1]?.key).toBe(keys[0]);
    expect(new Set(keys).size).toBe(1);
    expect(proseIds(done)).toEqual(['switch', 'final']);
    expect(done).toContain(switched);
    expect(done.map(item => item.type)).toEqual(['message', 'work_group', 'message', 'work_group', 'message']);
    expect(allKeys(done)).toEqual(expect.arrayContaining(['tools-first', 'msg-note', 'msg-switch', 'tools-verify']));
  });
  it('does not swallow an addressed answer or merge two user turns', async () => {
    const rows = [message('u1', 'user'), tool('one'), message('intro', 'assistant', 'Introduction'),
      message('final1', 'assistant', 'Answer', { turnCompleted: true }), message('u2', 'user'), tool('two')];
    const result = botProcessItems(groupWorkRuns(rows, true), true);
    expect(proseIds(result)).toEqual(['intro', 'final1']);
    expect(result.filter(item => item.type === 'work_group')).toHaveLength(2);
  });
});

it.each(['answer-only', 'thinking-before-answer', 'thinking-after-answer', 'stage-note'] as const)(
  'matches private-chat completed process contents for %s', async scenario => {
    const ref = { groupId: 'group', executionId: 'execution', sessionId: 'lane', clientId: 'source' };
    const source: BotGroupProcessMessage = { clientId: 'source', role: 'user', content: 'Request' };
    const final: BotGroupProcessMessage = { clientId: 'final', role: 'assistant', content: 'Final answer', agentMeta: { turnCompleted: true } };
    const thought: BotGroupProcessMessage = { clientId: 'thought', role: 'thinking', content: 'Thinking' };
    const note: BotGroupProcessMessage = { clientId: 'note', role: 'assistant', content: 'Checking', agentMeta: { assistantPhase: 'commentary' } };
    const rows = scenario === 'answer-only' ? [source, final]
      : scenario === 'thinking-after-answer' ? [source, final, thought]
      : [source, scenario === 'stage-note' ? note : thought, final];
    const privateItems = botProcessItems(groupWorkRuns(rows.map(row => message(row.clientId, row.role as ChatMessage['role'], row.content as string, {
      turnCompleted: row.agentMeta?.turnCompleted === true,
      assistantPhase: row.agentMeta?.assistantPhase as ChatMessage['assistantPhase'],
    })), false), false);
    const privateProcessKeys = privateItems.flatMap(item => item.type === 'work_group' ? allKeys(item.children).map(key => key.replace(/^msg-/, '')) : []);
    const groupRows = rows.map(row => ({ ...row, agentMeta: { ...row.agentMeta, botPrivateReply: true, botGroupLane: true } }));
    const groupMessages = await readBotGroupProcessMessages(ref, async () => groupRows, () => false);
    const groupProcessKeys = projectBotGroupProcess(groupMessages, false).segments.flatMap(segment =>
      segment.kind === 'work' ? segment.items.map(item => item.key) : [segment.item.key]);
    expect(groupProcessKeys).toEqual(privateProcessKeys);
  },
);

describe('companion closing reply and read position', () => {
  const toolUse = (id: string, toolName = 'exec'): ChatMessage =>
    ({ clientId: id, role: 'tool_use', content: '', toolUseId: `tu-${id}`, toolName });
  const toolResult = (id: string, toolUseId: string): ChatMessage =>
    ({ clientId: `${id}-result`, role: 'tool_result', content: 'ok', toolUseId });
  const toolMessages = (id: string): ChatMessage[] => [toolUse(id), toolResult(id, `tu-${id}`)];
  const messagesOfItems = (items: readonly RenderItem[]): ChatMessage[] => items.flatMap((item) => {
    if (item.type === 'work_group') return messagesOfItems(item.children);
    if (item.type === 'message') return [item.message];
    if (item.type === 'tool_segment') return item.toolCalls.flatMap(call => [call, toolResult(call.clientId, call.toolUseId ?? '')]);
    return [];
  });
  const projectBot = (items: RenderItem[], messages: ChatMessage[]) =>
    botProcessItems(groupWorkRuns(items, false), false, tailReplyClientIds(messages));

  const at = (minute: number) => new Date(Date.UTC(2026, 10, 3, 9, minute)).toISOString();

  it('promotes an unsealed closing reply instead of hiding it in the collapsed fold', () => {
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      tool('scan'),
      message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(18) }),
      tool('follow-up'),
      message('closing', 'assistant', 'Two PRs need your review', { createdAt: at(41) }),
    ];
    const messages = [message('u', 'user').message, ...toolMessages('scan'),
      message('wake', 'assistant').message, ...toolMessages('follow-up'), rows[4].type === 'message' ? rows[4].message : null]
      .filter((value): value is ChatMessage => value !== null);
    const projected = projectBot(rows, messages);
    expect(proseIds(projected)).toEqual(['wake', 'closing']);
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(41)));
  });

  it('keeps mid-turn narration folded and out of the read position', () => {
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      tool('scan'),
      message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(18) }),
      message('narration', 'assistant', 'Opening the second mailbox', { createdAt: at(31) }),
      tool('second-scan'),
    ];
    const messages = [message('u', 'user').message, ...toolMessages('scan'), message('wake', 'assistant').message,
      message('narration', 'assistant').message, ...toolMessages('second-scan')];
    const projected = projectBot(rows, messages);
    expect(proseIds(projected)).toEqual(['wake']);
    expect(allKeys(projected)).toContain('msg-narration');
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(18)));
  });

  it('does not promote a reply that may be followed by unloaded history', () => {
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(18) }),
      message('narration', 'assistant', 'Opening the second mailbox', { createdAt: at(25) }),
      { type: 'work_group', key: 'work-unloaded', isStreaming: false, children: [],
        deferred: { expanded: false, loading: false, failed: false, toggle: () => undefined, retry: () => undefined } } as RenderItem,
    ];
    const projected = projectBot(rows, [message('u', 'user').message, message('wake', 'assistant').message,
      message('narration', 'assistant').message]);
    expect(proseIds(projected)).toEqual(['wake']);
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(18)));
  });

  it('does not treat a steer row or a resume row as a new turn', () => {
    const interjections: ChatMessage[] = [
      { clientId: 'steer', role: 'user', content: 'Also check spam', delivery: 'steer' },
      { clientId: 'resume', role: 'user', content: 'Continue', isContinuationTrigger: true } as ChatMessage,
    ];
    for (const interjection of interjections) {
      const rows: RenderItem[] = [
        message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
        message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(18) }),
        message('narration', 'assistant', 'Opening the second mailbox', { createdAt: at(20) }),
        { type: 'message', key: `msg-${interjection.clientId}`, message: interjection } as RenderItem,
        tool('after'),
      ];
      const messages = [message('u', 'user').message, message('wake', 'assistant').message,
        message('narration', 'assistant').message, interjection, ...toolMessages('after')];
      const projected = projectBot(rows, messages);
      expect(proseIds(projected)).toEqual(['wake']);
      expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(18)));
    }
  });

  it('keeps tools that the display layer removes as an activity boundary', () => {
    const dropped: Array<[string, ChatMessage[]]> = [
      ['single-step TodoWrite', [toolUse('todo', 'TodoWrite'), toolResult('todo', 'tu-todo')]],
      ['AskUserQuestion', [toolUse('ask', 'AskUserQuestion'), toolResult('ask', 'tu-ask')]],
      ['ExitPlanMode', [toolUse('exit', 'ExitPlanMode'), toolResult('exit', 'tu-exit')]],
    ];
    for (const [label, toolRows] of dropped) {
      const rows: RenderItem[] = [
        message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
        message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(18) }),
        message('narration', 'assistant', 'Opening the second mailbox', { createdAt: at(25) }),
      ];
      const messages = [message('u', 'user').message, message('wake', 'assistant').message,
        message('narration', 'assistant').message, ...toolRows];
      const projected = projectBot(rows, messages);
      expect(`${label}:${proseIds(projected).join(',')}`).toBe(`${label}:wake`);
      const itemOnly = botProcessItems(groupWorkRuns(rows, false), false,
        tailReplyClientIds(messagesOfItems(rows)));
      expect(proseIds(itemOnly)).toEqual(['wake', 'narration']);
    }
  });

  it('does not treat a history-gap window tail as the turn closing', () => {
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(18) }),
      message('narration', 'assistant', 'Opening the second mailbox', { createdAt: at(20) }),
      tool('late'),
    ];
    const messages = [message('u', 'user').message, message('wake', 'assistant').message,
      message('narration', 'assistant').message,
      { ...toolUse('late'), createdAt: new Date(Date.parse(at(20)) + 40 * 60_000).toISOString() },
      { ...toolResult('late', 'tu-late'), createdAt: new Date(Date.parse(at(20)) + 41 * 60_000).toISOString() }];
    const projected = projectBot(rows, messages);
    expect(proseIds(projected)).toEqual(['wake']);
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(18)));
    const firstWindow = rows.slice(0, 3);
    const windowLocal = botProcessItems(groupWorkRuns(firstWindow, false), false,
      tailReplyClientIds(messagesOfItems(firstWindow)));
    expect(proseIds(windowLocal)).toEqual(['wake', 'narration']);
  });

  it('keeps prose before a dropped thinking placeholder folded', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 5, 0, minute)).toISOString();
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(1) }),
      { type: 'work_group', key: 'work-progress', isStreaming: false,
        children: [message('prose', 'assistant', 'Opening the second mailbox', { createdAt: at(2) })] } as RenderItem,
    ];
    const messages: ChatMessage[] = [
      message('u', 'user').message,
      message('wake', 'assistant').message,
      message('prose', 'assistant').message,
      { clientId: 'error', role: 'error', content: 'Usage limit reached', hiddenThinkingBefore: true } as ChatMessage,
    ];
    const projected = projectBot(rows, messages);
    expect(proseIds(projected)).toEqual(['wake']);
    expect(allKeys(projected)).toContain('msg-prose');
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(1)));
    const withoutBoundary = messages.filter(m => m.clientId !== 'error');
    expect(proseIds(projectBot(rows, withoutBoundary))).toEqual(['wake', 'prose']);
  });


  it('keeps unconfirmed sampling output out of the tail replies', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 5, 1, minute)).toISOString();
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(1) }),
      { type: 'work_group', key: 'work-unconfirmed', isStreaming: false,
        children: [message('unconfirmed', 'assistant', 'Drafting the summary', { createdAt: at(2) })] } as RenderItem,
    ];
    const messages: ChatMessage[] = [
      message('u', 'user').message,
      message('wake', 'assistant').message,
      { clientId: 'unconfirmed', role: 'assistant', content: 'Drafting the summary', samplingAttemptPending: true } as ChatMessage,
    ];
    const projected = projectBot(rows, messages);
    expect(proseIds(projected)).toEqual(['wake']);
    expect(allKeys(projected)).toContain('msg-unconfirmed');
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(1)));
    const settled = messages.map(m => m.clientId === 'unconfirmed'
      ? { ...m, samplingAttemptPending: undefined } : m);
    expect(proseIds(projectBot(rows, settled))).toEqual(['wake', 'unconfirmed']);
    const accepted = messages.map(m => m.clientId === 'unconfirmed'
      ? { ...m, samplingAttemptPending: false } : m);
    expect(proseIds(projectBot(rows, accepted))).toEqual(['wake', 'unconfirmed']);
  });

  it('keeps the previous turn closing reply when the next turn ends in hidden thinking', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 9, 2, minute)).toISOString();
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      message('wake', 'assistant', 'Woke up: inbox empty', { turnCompleted: true, createdAt: at(1) }),
      message('closing', 'assistant', 'Two PRs need your review', { createdAt: at(2) }),
      message('u2', 'user', 'And the calendar?', { createdAt: at(3) }),
    ];
    const messages: ChatMessage[] = [
      message('u', 'user').message,
      message('wake', 'assistant').message,
      message('closing', 'assistant').message,
      { clientId: 'u2', role: 'user', content: 'And the calendar?', hiddenThinkingAfter: true } as ChatMessage,
    ];
    const projected = projectBot(rows, messages);
    expect(proseIds(projected)).toEqual(['wake', 'closing']);
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(2)));
  });

  it('keeps a superseded attempt folded when the recovery answers directly', () => {
    const rows: RenderItem[] = [
      message('u', 'user', 'Check the inbox', { createdAt: at(0) }),
      message('progress', 'assistant', 'Opening the first mailbox', { createdAt: at(2) }),
      { type: 'message', key: 'msg-resume', message:
        { clientId: 'resume', role: 'user', content: 'Continue after the error',
          isContinuationTrigger: true } as ChatMessage } as RenderItem,
      message('final', 'assistant', 'Inbox is clear', { turnCompleted: true, createdAt: at(4) }),
    ];
    const messages = [message('u', 'user').message, message('progress', 'assistant').message,
      { clientId: 'resume', role: 'user', content: 'Continue after the error',
        isContinuationTrigger: true } as ChatMessage, message('final', 'assistant').message];
    const projected = projectBot(rows, messages);
    expect(proseIds(projected)).toEqual(['final']);
    expect(allKeys(projected)).toContain('msg-progress');
    expect(latestSettledAssistantMs(projected)).toBe(Date.parse(at(4)));
    const withoutResume = rows.filter(item => item.key !== 'msg-resume');
    expect(proseIds(projectBot(withoutResume, messages.filter(m => m.clientId !== 'resume'))))
      .toEqual(['progress', 'final']);
  });
});

describe('latestBotAvatarItemKey', () => {
  it('picks the newest reply head and skips continuation rows', () => {
    const items = [message('ask', 'user'), message('first', 'assistant'), message('more', 'assistant')];
    expect(latestBotAvatarItemKey(items, new Set(['msg-more']))).toBe('msg-first');
    expect(latestBotAvatarItemKey(items, new Set())).toBe('msg-more');
  });

  it('has no live row while the user message is still the latest turn', () => {
    expect(latestBotAvatarItemKey([message('first', 'assistant'), message('ask', 'user')], new Set())).toBeNull();
  });

  it('ignores system cards when looking for the reply head', () => {
    const card = message('card', 'assistant', 'card', { systemCardType: 'bot-session-task' });
    expect(latestBotAvatarItemKey([message('ask', 'user'), message('reply', 'assistant'), card], new Set())).toBe('msg-reply');
  });
});

describe('botProcessItems duration', () => {
  const at = (offsetMs: number) => new Date(Date.parse('2026-10-15T08:00:00Z') + offsetMs).toISOString();

  it('preserves full turn duration across a single fast tool call instead of collapsing to child span', () => {
    const fastTool: RenderItem = {
      type: 'tool_segment',
      key: 'tools-handoff',
      toolCalls: [{ clientId: 'handoff', role: 'tool_use', content: '', createdAt: at(8_000) } as ChatMessage],
      resultMap: new Map([['handoff', 'ok']]),
      settledIds: new Set(['handoff']),
      resultTsMap: new Map([['handoff', Date.parse(at(8_050))]]),
    };
    const rows: RenderItem[] = [
      message('wake', 'user', 'Delegated task completed', { createdAt: at(0), isSyntheticTrigger: true }),
      fastTool,
      message('answer', 'assistant', 'Done and verified', { createdAt: at(25_000), turnCompleted: true }),
    ];
    const items = botProcessItems(groupWorkRuns(rows, false), false);
    const journal = items.find(item => item.type === 'work_group');
    expect(journal?.type === 'work_group' && [journal.startedAtMs, journal.durationMs]).toEqual([Date.parse(at(0)), 25_000]);
  });

  it('preserves deferred history work group duration alone and when merged with commentary before final reply', () => {
    const deferred = {
      owner: {}, key: 'range', expanded: false, loading: false, failed: false,
      previewComplete: false, toggle: vi.fn(), retry: vi.fn(), setVisible: vi.fn(),
    };
    const collapsed: RenderItem = {
      type: 'work_group',
      key: 'work-deferred',
      children: [],
      deferred,
      startedAtMs: Date.parse(at(0)),
      durationMs: 40_000,
      isStreaming: false,
    };
    const alone = botProcessItems([collapsed, message('final', 'assistant', 'Summary', { createdAt: at(40_000), turnCompleted: true })], false);
    expect(alone[0]?.type === 'work_group' && [alone[0].startedAtMs, alone[0].durationMs]).toEqual([Date.parse(at(0)), 40_000]);

    const withCommentary = botProcessItems([
      collapsed,
      message('note', 'assistant', 'Wrapping up', { createdAt: at(40_000), assistantPhase: 'commentary' }),
      message('final', 'assistant', 'Summary', { createdAt: at(52_000), turnCompleted: true }),
    ], false);
    expect(withCommentary[0]?.type === 'work_group' && [withCommentary[0].startedAtMs, withCommentary[0].durationMs]).toEqual([Date.parse(at(0)), 52_000]);
  });

  it('keeps split summary durations intact through botProcessItems', () => {
    const summary: RenderItem = {
      type: 'work_group',
      key: 'work-summary-x',
      isStreaming: false,
      startedAtMs: Date.parse(at(0)),
      durationMs: 10_000,
      children: [
        message('note', 'assistant', 'Checking', { createdAt: at(1_000) }),
        { type: 'work_group', key: 'work-a', isStreaming: false, children: [tool('a')] },
        message('told', 'assistant', 'Sent update', { createdAt: at(4_000), explicitDelivery: true }),
        message('after', 'assistant', 'Continuing', { createdAt: at(6_000) }),
        { type: 'work_group', key: 'work-b', isStreaming: false, children: [tool('b')] },
      ],
    };
    const result = botProcessItems([
      message('u', 'user', 'Check'),
      summary,
      message('final', 'assistant', 'Final', { createdAt: at(10_000), turnCompleted: true }),
    ], false);
    const journals = result.filter((item): item is Extract<RenderItem, { type: 'work_group' }> => item.type === 'work_group');
    expect(journals.map(journal => [journal.startedAtMs, journal.durationMs])).toEqual([
      [Date.parse(at(0)), 4_000],
      [Date.parse(at(4_000)), 6_000],
    ]);
  });

  it('ends commentary at a hidden wake-up and times the new turn separately', () => {
    const rows = [
      message('u', 'user', 'Start check', { createdAt: at(0) }),
      message('old-note', 'assistant', 'Checking', { createdAt: at(5_000), assistantPhase: 'commentary' }),
      message('wake', 'user', '[UI_ACTION_TRIGGER] Wake up', { createdAt: at(300_000), isSyntheticTrigger: true }),
      message('new-note', 'assistant', 'Checking again', { createdAt: at(305_000), assistantPhase: 'commentary' }),
      message('final', 'assistant', 'Done', { createdAt: at(310_000), turnCompleted: true }),
    ];
    const items = botProcessItems(groupWorkRuns(rows, false), false);

    expect(items.map(item => item.type === 'work_group'
      ? [item.startedAtMs, item.durationMs, allKeys(item.children)] : item.key)).toEqual([
      'msg-u',
      [Date.parse(at(0)), 5_000, ['msg-old-note']],
      [Date.parse(at(300_000)), 10_000, ['msg-new-note']],
      'msg-final',
    ]);
  });

  it('spans standalone commentary from user boundary to reply without stretching across later turns or gaps', () => {
    const standalone = botProcessItems([
      message('u', 'user', 'Check status', { createdAt: at(0) }),
      message('note', 'assistant', 'Looking into it', { createdAt: at(5_000), assistantPhase: 'commentary' }),
      message('final', 'assistant', 'All green', { createdAt: at(22_000), turnCompleted: true }),
    ], false);
    expect(standalone[1]?.type === 'work_group' && [standalone[1].startedAtMs, standalone[1].durationMs]).toEqual([Date.parse(at(0)), 22_000]);

    const aborted = botProcessItems([
      message('u1', 'user', 'Run check', { createdAt: at(0) }),
      { type: 'work_group', key: 'work-aborted', isStreaming: false, startedAtMs: Date.parse(at(0)), durationMs: 10_000, children: [tool('t1')] },
      message('u2', 'user', 'Never mind', { createdAt: at(300_000) }),
    ], false);
    expect(aborted[1]?.type === 'work_group' && [aborted[1].startedAtMs, aborted[1].durationMs]).toEqual([Date.parse(at(0)), 10_000]);

    const syntheticAfterUser = botProcessItems([
      message('u1', 'user', 'Keep watching', { createdAt: at(0) }),
      { type: 'work_group', key: 'work-woke', isStreaming: false, startedAtMs: Date.parse(at(300_000)), durationMs: 15_000, children: [tool('t2')] },
      message('reply', 'assistant', 'Update ready', { createdAt: at(315_000), turnCompleted: true }),
    ], false);
    expect(syntheticAfterUser[1]?.type === 'work_group' && [syntheticAfterUser[1].startedAtMs, syntheticAfterUser[1].durationMs]).toEqual([Date.parse(at(300_000)), 15_000]);

    const unknownDuration = botProcessItems([
      { type: 'work_group', key: 'work-opaque', isStreaming: false, startedAtMs: Date.parse(at(0)), children: [],
        deferred: { owner: {}, key: 'k', expanded: false, loading: false, failed: false, previewComplete: false, toggle: vi.fn(), retry: vi.fn() } },
    ], false);
    expect(unknownDuration[0]?.type === 'work_group' && unknownDuration[0].durationMs).toBeUndefined();
  });
});

describe('buddy letter reply capsule targets', () => {
  const raw = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): ChatMessage =>
    ({ clientId: id, role, content: id, ...extra }) as ChatMessage;
  const letter = (id: string, extra: Partial<ChatMessage> = {}) => raw(id, 'user', {
    automationOrigin: {
      kind: 'session', senderSessionId: 'sender-1', senderSessionTitle: 'Sender task',
    },
    ...extra,
  });
  const reply = (id: string, replyToClientId: string, extra: Partial<ChatMessage> = {}) =>
    raw(id, 'assistant', { replyToClientId, ...extra });

  it('marks only replies whose target is a buddy or task letter', () => {
    const messages = [
      letter('letter-1'),
      reply('reply-1', 'letter-1'),
      raw('owner-1', 'user'),
      reply('reply-owner', 'owner-1'),
      reply('reply-missing', 'nope'),
      raw('reply-unattributed', 'assistant'),
    ];
    const targets = buddyLetterReplyTargets(messages);
    expect([...targets.keys()]).toEqual(['reply-1']);
    expect(targets.get('reply-1')).toEqual({ senderSessionId: 'sender-1', senderTitle: 'Sender task' });
  });

  it('falls back to the sender bot name when the letter has no session title', () => {
    const messages = [
      raw('letter-1', 'user', {
        automationOrigin: { kind: 'session', senderSessionId: 'sender-1', senderBotName: 'Buddy A' },
      }),
      reply('reply-1', 'letter-1'),
    ];
    expect(buddyLetterReplyTargets(messages).get('reply-1')).toEqual({
      senderSessionId: 'sender-1', senderTitle: 'Buddy A',
    });
  });

  it.each([
    ['orca origin', { automationOrigin: { kind: 'session' as const, orca: true as const, senderSessionId: 's1' } }],
    ['group request origin', { automationOrigin: { kind: 'session' as const, groupRequest: { roomId: 'r1' } as never } }],
    ['group thread origin', { automationOrigin: { kind: 'session' as const, groupThread: { roomId: 'r1', threadId: 't1' } as never } }],
    ['scheduler origin', { automationOrigin: { kind: 'scheduler' as const, scheduleId: 'sch-1' } }],
    ['hook source', { hookSource: { scheduleId: 'hook:1' } as never }],
    ['plugin source', { sourcePlugin: { pluginId: 'plugin-1' } }],
    ['plugin return origin', { automationOrigin: {
      kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task',
      pluginReply: { pluginId: 'plugin-1', name: 'IM Bridge' },
    } }],
  ])('does not treat a %s message as a buddy letter', (_label, extra) => {
    const target = letter('letter-1', extra as Partial<ChatMessage>);
    expect(isBuddyTaskLetterMessage(target)).toBe(false);
    expect(buddyLetterReplyTargets([target, reply('reply-1', 'letter-1')]).size).toBe(0);
  });

  it('does not mark system card replies', () => {
    const messages = [letter('letter-1'), reply('reply-1', 'letter-1', { systemCardType: 'mcp-app' })];
    expect(buddyLetterReplyTargets(messages).size).toBe(0);
  });

  it('does not mark the owner answer when a buddy letter is steered into the owner turn', () => {
    const messages = [
      raw('owner-1', 'user'),
      letter('letter-1', { delivery: 'steer' }),
      reply('reply-1', 'letter-1'),
    ];
    expect(buddyLetterReplyTargets(messages).size).toBe(0);
  });

  it('marks a reply to a second buddy letter in a letter-opened turn', () => {
    const messages = [
      letter('letter-1'),
      letter('letter-2'),
      reply('reply-1', 'letter-2'),
    ];
    expect(buddyLetterReplyTargets(messages).has('reply-1')).toBe(true);
  });

  it('does not collapse a reply whose turn opener is outside the loaded window', () => {
    const messages = [
      letter('letter-1', { delivery: 'steer' }),
      reply('reply-1', 'letter-1'),
    ];
    expect(buddyLetterReplyTargets(messages).size).toBe(0);
  });

  it('resolves the turn opener and target from history rows outside the loaded window', () => {
    const history = [
      letter('letter-1'),
      reply('reply-1', 'letter-1'),
      raw('owner-1', 'user'),
      reply('reply-owner', 'owner-1'),
    ];
    const live = [
      letter('letter-2'),
      reply('reply-2', 'letter-2'),
    ];
    const targets = buddyLetterReplyTargets(live, history);
    expect([...targets.keys()]).toEqual(['reply-1', 'reply-2']);
    expect(targets.get('reply-1')).toEqual({ senderSessionId: 'sender-1', senderTitle: 'Sender task' });
    expect(targets.has('reply-owner')).toBe(false);
  });

  it('keeps an older tail letter before the snapshot so it cannot replace the turn opener', () => {
    const tail = [
      letter('old-letter', { createdAt: '2026-12-25T10:00:01.000Z' }),
      raw('prompt', 'user', { createdAt: '2026-12-25T10:00:02.000Z' }),
      letter('steered-letter', { delivery: 'steer', createdAt: '2026-12-25T10:00:03.000Z' }),
      reply('answer', 'steered-letter', { createdAt: '2026-12-25T10:00:04.000Z' }),
    ];
    const history = [tail[1]!];
    const displayed = projectRemoteUsers(tail, new Set(history.map((message) => message.clientId)));
    expect(buddyLetterReplyTargets(tail, history).size).toBe(0);
    expect(buddyLetterReplyTargets(displayed, history).size).toBe(0);
  });

  it('merges chronological tail and snapshot rows without timestamps before classifying replies', () => {
    const tail = [
      letter('old-letter'),
      raw('prompt', 'user'),
      letter('steered-letter', { delivery: 'steer' }),
      reply('answer', 'steered-letter'),
    ];
    expect(buddyLetterReplyTargets(tail, [tail[1]!]).size).toBe(0);
    const collapsed = [letter('letter-1'), reply('reply-1', 'letter-1')];
    expect(buddyLetterReplyTargets(collapsed, [collapsed[0]!]).has('reply-1')).toBe(true);
  });

  it('keeps a live user-directed reply when the history snapshot still targets the buddy letter', () => {
    const letterRow = letter('letter-1', { createdAt: '2026-12-25T10:00:00.000Z' });
    const steered = raw('steer-1', 'user', { delivery: 'steer', createdAt: '2026-12-25T10:00:01.000Z' });
    const snapshotReply = reply('reply-1', 'letter-1', { createdAt: '2026-12-25T10:00:02.000Z', isStreaming: true });
    const liveReply = reply('reply-1', 'steer-1', { createdAt: '2026-12-25T10:00:02.000Z', turnCompleted: true });
    expect(buddyLetterReplyTargets([letterRow, steered, liveReply], [letterRow, snapshotReply], undefined,
      { tail: new Set(['reply-1']) }).has('reply-1')).toBe(false);
    expect(buddyLetterReplyTargets(
      [letterRow, steered, { ...liveReply, isStreaming: true, turnCompleted: false }],
      [letterRow, snapshotReply],
      undefined,
      { pending: new Set(['reply-1']) },
    ).has('reply-1')).toBe(false);
  });

  it('keeps live user-directed attribution without timestamps when the snapshot lags', () => {
    const letterRow = letter('letter-1');
    const steered = raw('steer-1', 'user', { delivery: 'steer' });
    const snapshotReply = reply('reply-1', 'letter-1');
    const liveReply = reply('reply-1', 'steer-1', { turnCompleted: true });
    expect(buddyLetterReplyTargets([letterRow, steered, liveReply], [letterRow, snapshotReply], undefined,
      { tail: new Set(['reply-1']) }).has('reply-1')).toBe(false);
  });

  it('keeps snapshot attribution when a fresh snapshot supersedes a settled cached tail row', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const snapshotRows = [
      historyRow('letter-1', 'user', {
        createdAt: '2026-12-25T10:00:00.000Z',
        automationOrigin: { kind: 'session', senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' },
      }),
      historyRow('steer-1', 'user', { createdAt: '2026-12-25T10:00:01.000Z', delivery: 'steer' }),
      historyRow('reply-1', 'assistant', {
        createdAt: '2026-12-25T10:00:02.000Z', replyToClientId: 'steer-1', turnCompleted: true,
      }),
    ];
    const cachedRows = snapshotRows.map((row) => row.clientId === 'reply-1'
      ? { ...row, replyToClientId: 'letter-1' } : row);
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView(snapshotRows, false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    const state = handoff.reconcile(snapshot, cachedRows);
    expect(state.pending.size).toBe(0);
    expect(state.tail.size).toBe(0);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: cachedRows,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.find((row) => row.clientId === 'reply-1')?.replyToClientId).toBe('steer-1');
    expect(buddyLetterReplyTargets(cachedRows, snapshotRows, undefined,
      { pending: state.pending, tail: state.tail }).has('reply-1')).toBe(false);
  });

  it('keeps history ordering timestamps when overlaying live rows during handoff', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const snapshotRows = [
      historyRow('letter-1', 'user', {
        createdAt: '2026-12-25T10:00:10.000Z',
        automationOrigin: { kind: 'session', senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' },
      }),
      historyRow('user-1', 'user', { createdAt: '2026-12-25T10:00:20.000Z' }),
      historyRow('steer-1', 'user', {
        createdAt: '2026-12-25T10:00:30.000Z', delivery: 'steer',
        automationOrigin: { kind: 'session', senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' },
      }),
      historyRow('answer', 'assistant', {
        createdAt: '2026-12-25T10:00:40.000Z', replyToClientId: 'steer-1', turnCompleted: true,
      }),
    ];
    const cachedRows = snapshotRows.map((row) => row.clientId === 'user-1'
      ? { ...row, createdAt: '2026-12-25T10:00:05.000Z', cacheReceipt: { run: 'live', order: 1 } }
      : row);
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView(snapshotRows, false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    const state = handoff.reconcile(snapshot, cachedRows);
    expect([...state.tail]).toEqual(['user-1']);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: cachedRows,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual(['letter-1', 'user-1', 'steer-1', 'answer']);
    expect(rendered.find((row) => row.clientId === 'user-1')?.createdAt).toBe('2026-12-25T10:00:20.000Z');
    expect(buddyLetterReplyTargets(cachedRows, snapshotRows, undefined,
      { pending: state.pending, tail: state.tail }).has('answer')).toBe(false);
  });

  it('keeps authoritative snapshot order for equal timestamps when cached tail order disagrees', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const createdAt = '2026-12-25T10:00:00.000Z';
    const oldLetter = historyRow('old-letter', 'user', { createdAt, rowid: 11, automationOrigin: sender });
    const prompt = historyRow('prompt', 'user', { createdAt, rowid: 12 });
    const steeredLetter = historyRow('steered-letter', 'user', {
      createdAt, rowid: 13, delivery: 'steer', automationOrigin: sender,
    });
    const answer = historyRow('answer', 'assistant', {
      createdAt, rowid: 14, replyToClientId: 'steered-letter', turnCompleted: true,
    });
    const snapshotRows = [oldLetter, prompt, steeredLetter, answer];
    const cachedRows = [oldLetter, steeredLetter, answer, prompt];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView(snapshotRows, false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    const state = handoff.reconcile(snapshot, cachedRows);
    expect(state.pending.size).toBe(0);
    expect(state.tail.size).toBe(0);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: cachedRows,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual(['old-letter', 'prompt', 'steered-letter', 'answer']);
    const displayed = projectRemoteUsers(cachedRows, new Set(snapshotRows.map((row) => row.clientId)));
    const overlay = { pending: state.pending, tail: state.tail };
    expect(buddyLetterReplyTargets(displayed, snapshotRows, undefined, overlay).size).toBe(0);
  });

  it('restores pending-handoff slot order before attributing replies', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const letter = historyRow('letter', 'user', {
      createdAt: '2026-12-25T10:00:00.000Z', automationOrigin: sender,
    });
    const userPrompt = historyRow('user-prompt', 'user', {
      createdAt: '2026-12-25T10:00:02.000Z', isPendingPersist: true,
    });
    const steeredLetter = historyRow('steered-letter', 'user', {
      createdAt: '2026-12-25T10:00:03.000Z', delivery: 'steer', automationOrigin: sender,
    });
    const firstReply = historyRow('first-reply', 'assistant', {
      createdAt: '2026-12-25T10:00:04.000Z', replyToClientId: 'letter', turnCompleted: true,
    });
    const secondReply = historyRow('second-reply', 'assistant', {
      createdAt: '2026-12-25T10:00:01.000Z', replyToClientId: 'steered-letter', turnCompleted: true,
    });
    const cachedRows = [letter, secondReply, userPrompt, steeredLetter, firstReply];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView([letter], false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
      stale: true,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    handoff.reconcile(snapshot, [
      letter,
      { ...firstReply, isStreaming: true },
      { ...secondReply, isStreaming: true },
    ]);
    const state = handoff.reconcile(snapshot, cachedRows);
    expect([...state.pending]).toEqual(['first-reply', 'second-reply']);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: cachedRows,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      isLocalUser: (row) =>
        row.role === 'user'
        && (row.isPendingPersist === true || !!row.blockedByGhost || !!row.localSendPrecedingClientIds),
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual([
      'letter', 'first-reply', 'user-prompt', 'steered-letter', 'second-reply',
    ]);
    const overlay = { pending: state.pending, tail: state.tail };
    expect([...buddyLetterReplyTargets(cachedRows, [letter], undefined, overlay).keys()]).toEqual(['first-reply']);
  });

  it('restores pending-handoff slot order for empty history snapshots', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const letter = historyRow('letter', 'user', {
      createdAt: '2026-12-25T10:00:00.000Z', automationOrigin: sender,
    });
    const userPrompt = historyRow('user-prompt', 'user', {
      createdAt: '2026-12-25T10:00:02.000Z', isPendingPersist: true,
    });
    const steeredLetter = historyRow('steered-letter', 'user', {
      createdAt: '2026-12-25T10:00:03.000Z', delivery: 'steer', automationOrigin: sender,
    });
    const firstReply = historyRow('first-reply', 'assistant', {
      createdAt: '2026-12-25T10:00:04.000Z', replyToClientId: 'letter', turnCompleted: true,
    });
    const secondReply = historyRow('second-reply', 'assistant', {
      createdAt: '2026-12-25T10:00:01.000Z', replyToClientId: 'steered-letter', turnCompleted: true,
    });
    const cachedRows = [letter, secondReply, userPrompt, steeredLetter, firstReply];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView([], false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
      stale: true,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    handoff.reconcile(snapshot, [
      letter,
      { ...firstReply, isStreaming: true },
      { ...secondReply, isStreaming: true },
    ]);
    const state = handoff.reconcile(snapshot, cachedRows);
    expect([...state.pending]).toEqual(['first-reply', 'second-reply']);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: cachedRows,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      isLocalUser: (row) =>
        row.role === 'user'
        && (row.isPendingPersist === true || !!row.blockedByGhost || !!row.localSendPrecedingClientIds),
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual([
      'letter', 'first-reply', 'user-prompt', 'steered-letter', 'second-reply',
    ]);
    const overlay = { pending: state.pending, tail: state.tail };
    expect([...buddyLetterReplyTargets(cachedRows, [], undefined, overlay).keys()]).toEqual(['first-reply']);
  });

  it('keeps live-only pending replies after snapshot rows before attributing replies', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const letter = historyRow('letter', 'user', {
      createdAt: '2026-12-25T10:00:10.000Z', automationOrigin: sender,
    });
    const userPrompt = historyRow('user', 'user', {
      createdAt: '2026-12-25T10:00:20.000Z',
    });
    const steeredLetter = historyRow('steered-letter', 'user', {
      createdAt: '2026-12-25T10:00:30.000Z', delivery: 'steer', automationOrigin: sender,
    });
    const answer = historyRow('answer', 'assistant', {
      createdAt: '2026-12-25T10:00:15.000Z', replyToClientId: 'steered-letter', turnCompleted: true,
    });
    const snapshotRows = [letter, userPrompt, steeredLetter];
    const live = [letter, userPrompt, steeredLetter, answer];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView(snapshotRows, false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
      stale: true,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    handoff.reconcile(snapshot, [...snapshotRows, { ...answer, isStreaming: true }]);
    const state = handoff.reconcile(snapshot, live);
    expect([...state.pending]).toEqual(['answer']);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: live,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual(['letter', 'user', 'steered-letter', 'answer']);
    const overlay = { pending: state.pending, tail: state.tail };
    expect(buddyLetterReplyTargets(live, snapshotRows, undefined, overlay).size).toBe(0);
  });

  it('keeps live-only pending replies after snapshot rows without timestamps', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const letter = historyRow('letter', 'user', { automationOrigin: sender });
    const userPrompt = historyRow('user', 'user');
    const steeredLetter = historyRow('steered-letter', 'user', {
      delivery: 'steer', automationOrigin: sender,
    });
    const answer = historyRow('answer', 'assistant', {
      replyToClientId: 'steered-letter', turnCompleted: true,
    });
    const snapshotRows = [letter, userPrompt, steeredLetter];
    const live = [letter, answer, userPrompt, steeredLetter];
    const overlay = { pending: new Set(['answer']) };
    expect(buddyLetterReplyTargets(live, snapshotRows, undefined, overlay).size).toBe(0);
  });

  it('keeps local-send anchors when ordering live rows against an awaited history snapshot', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const letterRow = historyRow('letter', 'user', {
      createdAt: '2026-12-25T10:00:10.000Z', automationOrigin: sender,
    });
    const steeredLetter = historyRow('steered-letter', 'user', {
      createdAt: '2026-12-25T10:00:30.000Z', delivery: 'steer', automationOrigin: sender,
    });
    const answer = historyRow('answer', 'assistant', {
      createdAt: '2026-12-25T10:00:40.000Z', replyToClientId: 'steered-letter', turnCompleted: true,
    });
    const localUser = reserveRemoteUser(historyRow('user', 'user', {
      createdAt: '2026-12-25T10:00:05.000Z',
    }), [letterRow]);
    const live = [localUser, steeredLetter, answer];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView([letterRow], false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
      stale: true,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    const state = handoff.reconcile(snapshot, live);
    expect([...state.tail]).toEqual(['steered-letter', 'answer']);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: live,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      precedingAssistantIds: (row) => row.awaitingPrecedingAssistantIds ?? row.localSendPrecedingClientIds,
      isLocalUser: (row) =>
        row.role === 'user'
        && (row.isPendingPersist === true || !!row.blockedByGhost || !!row.localSendPrecedingClientIds),
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual(['letter', 'user', 'steered-letter', 'answer']);
    expect(buddyLetterReplyTargets(live, [letterRow], undefined,
      { pending: state.pending, tail: state.tail }).size).toBe(0);
  });

  it('honors confirmed-send predecessor anchors when ordering live rows against history', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const letterRow = historyRow('letter', 'user', {
      createdAt: '2026-12-25T10:00:00.000Z', automationOrigin: sender,
    });
    const hostUser = historyRow('user', 'user', { createdAt: '2026-12-25T10:00:05.000Z' });
    const answer = historyRow('answer', 'assistant', {
      createdAt: '2026-12-25T10:00:10.000Z', replyToClientId: 'letter', turnCompleted: true,
    });
    const reservedUser = reserveRemoteUser(hostUser, [letterRow, answer]);
    const historyIds = new Set(['letter', 'user']);
    const confirmed = confirmRemoteUsers(
      [letterRow, answer, reservedUser],
      new Set(['letter', 'user']),
      historyIds,
    );
    const confirmedUser = confirmed.find((row) => row.clientId === 'user');
    expect(confirmedUser?.awaitingPrecedingAssistantIds).toEqual(['letter', 'answer']);
    expect(confirmedUser?.localSendPrecedingClientIds).toBeUndefined();
    const snapshotRows = [letterRow, hostUser];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView(snapshotRows, false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
      stale: true,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    const state = handoff.reconcile(snapshot, confirmed);
    expect([...state.tail]).toEqual(['answer']);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: confirmed,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      precedingAssistantIds: (row) => row.awaitingPrecedingAssistantIds ?? row.localSendPrecedingClientIds,
      isLocalUser: (row) =>
        row.role === 'user'
        && (row.isPendingPersist === true || !!row.blockedByGhost || !!row.localSendPrecedingClientIds),
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual(['letter', 'answer', 'user']);
    const overlay = { pending: state.pending, tail: state.tail };
    expect([...buddyLetterReplyTargets(confirmed, snapshotRows, undefined, overlay).keys()]).toEqual(['answer']);
  });

  it('ignores a tail-only buddy letter rejected by the history overlay', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const user = historyRow('user', 'user', { createdAt: '2026-12-25T10:00:20.000Z' });
    const steeredLetter = historyRow('steered-letter', 'user', {
      createdAt: '2026-12-25T10:00:30.000Z', delivery: 'steer', automationOrigin: sender,
    });
    const answer = historyRow('answer', 'assistant', {
      createdAt: '2026-12-25T10:00:40.000Z', replyToClientId: 'steered-letter', turnCompleted: true,
    });
    const staleLetter = historyRow('stale-letter', 'user', {
      createdAt: '2026-12-25T10:00:25.000Z', automationOrigin: sender,
    });
    const snapshotRows = [user, steeredLetter, answer];
    const live = [user, staleLetter, steeredLetter, answer];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView(snapshotRows, false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    const state = handoff.reconcile(snapshot, live);
    expect(state.pending.size).toBe(0);
    expect(state.tail.size).toBe(0);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: live,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual(['user', 'steered-letter', 'answer']);
    const displayed = projectRemoteUsers(live, new Set(snapshotRows.map((row) => row.clientId)));
    const overlay = { pending: state.pending, tail: state.tail };
    expect(buddyLetterReplyTargets(displayed, snapshotRows, undefined, overlay).has('answer')).toBe(false);
    expect(buddyLetterReplyTargets(live, snapshotRows, undefined, overlay).size).toBe(0);
  });

  it('reuses unchanged reply target objects across streaming deltas', () => {
    const messages = [
      letter('letter-1'),
      reply('reply-1', 'letter-1'),
      reply('streaming', 'letter-1', { isStreaming: true, content: 'half' }),
    ];
    const before = buddyLetterReplyTargets(messages);
    const after = buddyLetterReplyTargets([
      messages[0]!,
      messages[1]!,
      { ...messages[2]!, content: 'half plus more' },
    ], [], before);
    expect(after.get('reply-1')).toBe(before.get('reply-1'));
    expect(after.size).toBe(before.size);

    const changedLetter = letter('letter-1', {
      automationOrigin: { kind: 'session', senderSessionId: 'sender-1', senderSessionTitle: 'Renamed task' },
    });
    const renamed = buddyLetterReplyTargets([changedLetter, reply('reply-1', 'letter-1')], [], before);
    expect(renamed.get('reply-1')).not.toBe(before.get('reply-1'));
    expect(renamed.get('reply-1')).toEqual({ senderSessionId: 'sender-1', senderTitle: 'Renamed task' });
  });

  it('ignores subagent inputs when tracking the top-level letter turn opener', () => {
    const messages = [
      letter('letter-1'),
      raw('subagent-input', 'user', { parentToolUseId: 'toolu_01J00000000000000000000000' }),
      reply('subagent-answer', 'letter-1', { parentToolUseId: 'toolu_01J00000000000000000000000' }),
      reply('answer', 'letter-1'),
    ];
    const targets = buddyLetterReplyTargets(messages);
    expect([...targets.keys()]).toEqual(['answer']);
    expect(targets.get('answer')).toEqual({ senderSessionId: 'sender-1', senderTitle: 'Sender task' });
  });

  it('keeps an existing capsule when loaded subagent details add a subagent input', () => {
    const messages = [
      letter('letter-1'),
      reply('answer', 'letter-1'),
    ];
    const previous = buddyLetterReplyTargets(messages);
    expect(previous.has('answer')).toBe(true);
    const details = [
      letter('letter-1'),
      raw('subagent-input', 'user', { parentToolUseId: 'toolu_01J00000000000000000000000' }),
    ];
    const targets = buddyLetterReplyTargets(messages, details, previous);
    expect([...targets.keys()]).toEqual(['answer']);
    expect(targets.get('answer')).toBe(previous.get('answer'));
  });

  it('ignores subagent internal rows when marking tail replies', () => {
    const messages: ChatMessage[] = [
      reply('early', 'letter-1'),
      raw('subagent-input', 'user', { parentToolUseId: 'toolu_01J00000000000000000000000' }),
      raw('late-tool', 'tool_use', { toolUseId: 'toolu_01J00000000000000000000000' }),
    ];
    expect(tailReplyClientIds(messages).size).toBe(0);
  });

  it('ignores rejected cached letters when the history snapshot is empty', () => {
    const historyRow = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): HistoryChatMessage =>
      ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;
    const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
    const pendingUser = historyRow('user', 'user', {
      createdAt: '2026-12-25T10:00:20.000Z', isPendingPersist: true,
    });
    const staleLetter = historyRow('stale-letter', 'user', {
      createdAt: '2026-12-25T10:00:25.000Z', automationOrigin: sender,
    });
    const steeredLetter = historyRow('steered-letter', 'user', {
      createdAt: '2026-12-25T10:00:30.000Z', delivery: 'steer', automationOrigin: sender,
      cacheReceipt: { run: 'live', order: 1 },
    });
    const answer = historyRow('answer', 'assistant', {
      createdAt: '2026-12-25T10:00:40.000Z', replyToClientId: 'steered-letter', turnCompleted: true,
      cacheReceipt: { run: 'live', order: 2 },
    });
    const live = [pendingUser, staleLetter, steeredLetter, answer];
    const snapshotRows: HistoryChatMessage[] = [];
    const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
      items: projectHistoryView(snapshotRows, false),
      details: new Map(),
      expanded: new Set(),
      nextCursor: null,
      hasMore: false,
      loading: false,
      ready: true,
      error: null,
    };
    const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
    const state = handoff.reconcile(snapshot, live);
    expect([...state.tail]).toEqual(['steered-letter', 'answer']);
    const rendered = renderHistoryView<HistoryChatMessage, HistoryChatMessage>({
      view: {} as HistoryViewController<HistoryChatMessage>,
      snapshot,
      liveMessages: live,
      streaming: false,
      isLive: (row) => row.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      isLocalUser: (row) =>
        row.role === 'user'
        && (row.isPendingPersist === true || !!row.blockedByGhost || !!row.localSendPrecedingClientIds),
      build: (rows) => [...rows],
      structure: {
        placeholder: () => { throw new Error('prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    expect(rendered.map((row) => row.clientId)).toEqual(['user', 'steered-letter', 'answer']);
    const displayed = projectRemoteUsers(live, new Set(snapshotRows.map((row) => row.clientId)));
    const overlay = { pending: state.pending, tail: state.tail };
    expect(buddyLetterReplyTargets(displayed, snapshotRows, undefined, overlay).has('answer')).toBe(false);
    expect(buddyLetterReplyTargets(live, snapshotRows, undefined, overlay).size).toBe(0);
  });

  it('keeps a cloud-only prompt as the turn opener after local hot-window pruning', () => {
    const oldLetter = letter('old-letter', {
      createdAt: '2026-12-25T10:00:00.000Z',
      files: [{ name: 'old.pdf', path: '/old.pdf' }],
    });
    const cloudPrompt = cloudTranscriptMessageToChatMessage({
      id: 'prompt',
      seq: '1',
      role: 'user',
      text: 'Please stop',
      createdAt: Date.parse('2026-12-25T10:00:01.000Z'),
    });
    const steeredLetter = letter('steered-letter', {
      createdAt: '2026-12-25T10:00:02.000Z',
      delivery: 'steer',
      files: [{ name: 'steer.pdf', path: '/steer.pdf' }],
    });
    const answer = reply('answer', 'steered-letter', {
      createdAt: '2026-12-25T10:00:03.000Z',
      turnCompleted: true,
      files: [{ name: 'answer.pdf', path: '/answer.pdf' }],
    });
    const history = [oldLetter, steeredLetter, answer];
    const displayed = [oldLetter, cloudPrompt, steeredLetter, answer];
    const overlay = { pending: new Set<string>(), tail: new Set<string>() };
    expect(buddyLetterReplyTargets(displayed, history, undefined, overlay).size).toBe(0);
  });

  it('does not mark replies that still need reply access from the owner', () => {
    const messages = [
      letter('letter-1'),
      reply('reply-1', 'letter-1', {
        replyAccess: [{ block: 'remote-control', deviceId: null, delivered: false }],
      }),
    ];
    expect(buddyLetterReplyTargets(messages).size).toBe(0);
  });
});
