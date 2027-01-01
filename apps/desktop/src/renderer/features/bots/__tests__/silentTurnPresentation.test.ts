import { describe, expect, it } from 'vitest';
import { createSilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import type { MessageRenderItem, RenderItem } from '@/components/chat/messageWorkGroups';
import { __test_internals as memory } from '@/hooks/useExpandedBlockMemory';
import { mapServerMessages, type ChatMessage } from '@/lib/makerChatStore';
import { isCompanionMainChat } from '../botChatPresentation';
import { botProcessItems } from '../botConversationPresentation';
import {
  projectSilentTurns, silentTurnIsOpened, silentTurnTasks, silentTurnTimeGroups, unfoldSilentTurns,
} from '../silentTurnPresentation';

const message = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): MessageRenderItem => ({
  type: 'message', key: `msg-${id}`, message: { clientId: id, role, content: id, ...extra },
});
const letter = (id: string, extra: Partial<ChatMessage> = {}) => message(id, 'user', {
  automationOrigin: { kind: 'session', senderSessionId: 'worker' }, turnSilenced: true, ...extra,
});
const reply = (id: string, extra: Partial<ChatMessage> = {}) => message(id, 'assistant', { turnCompleted: true, ...extra });
const process = (id: string, children: RenderItem[] = [], isStreaming = false): RenderItem => ({
  type: 'work_group', teammateJournal: true, key: `work-journal-${id}`, isStreaming, children: children as never,
});
const tasks = (id: string, extra = {}): RenderItem => ({
  type: 'bot_started_tasks', key: `started-${id}`, tasks: [{ sessionId: id, title: id, created: false }], ...extra,
});
const fold = (items: RenderItem[], gate = createSilentTurnGate(), hidden: string[] = []) =>
  projectSilentTurns(items, new Set(hidden), gate);
const shape = (items: readonly RenderItem[]) => items.map(item => item.type === 'silent_turns'
  ? item.turns.map(turn => turn.items.map(child => child.key)) : item.key);

describe('folding silenced companion turns on desktop', () => {
  it('merges neighbouring silenced turns and keeps every row, the preview and the handed-off tasks', () => {
    const rows = [
      message('ask', 'user'), reply('answer'),
      letter('one'), process('one'), reply('Filed the first report'),
      letter('two'), process('two'), tasks('follow-up'),
    ];
    const { items } = fold(rows);
    expect(shape(items)).toEqual(['msg-ask', 'msg-answer', [
      ['msg-one', 'work-journal-one', 'msg-Filed the first report'],
      ['msg-two', 'work-journal-two', 'started-follow-up'],
    ]]);
    const bar = items[2]!;
    if (bar.type !== 'silent_turns') throw new Error('expected a folded row');
    expect(bar.preview).toBe('Filed the first report');
    expect(silentTurnTasks(bar).map(task => task.sessionId)).toEqual(['follow-up']);
    expect(unfoldSilentTurns(items)).toEqual(rows);
  });

  it('folds successful top-level subagents and batches but keeps failures and live tasks visible', () => {
    const done = { type: 'agent_task', key: 'done', persistedStatus: 'completed' } as const;
    const batch = { type: 'subagent_batch', key: 'batch', items: [done] } as const;
    expect(shape(fold([letter('one'), done as never, batch as never]).items))
      .toEqual([[['msg-one', 'done', 'batch']]]);
    for (const outcome of [{ persistedStatus: 'failed' }, { update: { status: 'running' } }]) {
      const task = { type: 'agent_task', key: 'task', ...outcome };
      for (const row of [task, { ...batch, items: [done, task] }]) {
        const rows = [letter('one'), row as never];
        expect(fold(rows).items).toEqual(rows);
      }
    }
  });

  it('folds a process whose background task finished', () => {
    const rows = [letter('one'), process('one', [{ type: 'agent_task', key: 't', persistedStatus: 'completed' } as never])];
    expect(shape(fold(rows).items)).toEqual([[['msg-one', 'work-journal-one']]]);
  });

  it('folds a silenced turn that only has its trigger', () => {
    expect(shape(fold([letter('one')]).items)).toEqual([[['msg-one']]]);
  });

  it('counts a batch of letters as one turn', () => {
    const rows = [letter('one', { queuedBatchHeadClientId: 'one' }), letter('two', { queuedBatchHeadClientId: 'one' }), process('one')];
    expect(shape(fold(rows).items)).toEqual([[['msg-one', 'msg-two', 'work-journal-one']]]);
  });

  it.each<[string, RenderItem[]]>([
    ['an unmarked letter', [letter('a', { turnSilenced: undefined }), reply('b')]],
    ['a user message', [message('a', 'user', { turnSilenced: true }), reply('b')]],
    ['a letter that started a new task', [letter('a'), process('a'),
      tasks('b', { tasks: [{ sessionId: 'b', title: 'b', created: true }] })]],
    ['a reply that started a new task', [letter('a'),
      reply('b', { botStartedTasks: [{ sessionId: 'b', title: 'b', created: true }] })]],
    ['a scheduled run', [letter('a', { automationOrigin: { kind: 'scheduler', scheduleId: 's', scheduleName: 'S' } as never }), reply('b')]],
    ['a group request', [letter('a', { automationOrigin: { kind: 'session', groupRequest: {} } as never }), reply('b')]],
    ['a plugin message', [letter('a', { sourcePlugin: { pluginId: 'p', name: 'P' } as never }), reply('b')]],
    ['a letter with a picture', [letter('a', { images: [{}] as never }), reply('b')]],
    ['a letter with a file', [letter('a', { files: [{ name: 'f', path: '/f' }] as never }), reply('b')]],
    ['a question', [letter('a'), message('q', 'ask_user'), reply('b')]],
    ['a plan to approve', [letter('a'), message('q', 'plan_review'), reply('b')]],
    ['an error', [letter('a'), message('e', 'error')]],
    ['an error inside the process', [letter('a'), process('a', [message('e', 'error')]), reply('b')]],
    ['an interrupted attempt inside the process', [letter('a'), process('a', [message('e', 'user', { systemCardType: 'auto-resume' })]), reply('b')]],
    ['a running process', [letter('a'), process('a', [], true)]],
    ['a streaming reply', [letter('a'), reply('b', { isStreaming: true, turnCompleted: undefined })]],
    ['a plugin card', [letter('a'), { type: 'ghost_card', key: 'g' } as never, reply('b')]],
    ['generated files', [letter('a'), { type: 'generated_files', key: 'g', files: [] } as never, reply('b')]],
    ['generated media', [letter('a'), { type: 'tool_media', key: 'g', items: [] }, reply('b')]],
    ['a plan', [letter('a'), { type: 'agent_plan', key: 'g', sourceClientIds: [] } as never, reply('b')]],
    ['a reply with a picture', [letter('a'), reply('b', { images: [{}] as never })]],
    ['a reply with a file', [letter('a'), reply('b', { files: [{ name: 'f', path: '/f' }] as never })]],
    ['a reply that shows an image', [letter('a'), reply('b', { content: '![chart](chart.png)' })]],
    ['a reply asking for access', [letter('a'), reply('b', { replyAccess: [] })]],
    ['an access prompt', [letter('a'), tasks('b', { replyAccess: [] })]],
    ['a system card', [letter('a'), reply('b', { systemCardType: 'bot-task' as never })]],
    ['a report that work failed', [letter('a', { problemReport: true }), reply('b')]],
    ['a blocked report steered in', [letter('a'), letter('s', { delivery: 'steer', problemReport: true }), reply('b')]],
    ['a blocked report batched behind another letter', [letter('a'), letter('s', { queuedBatchHeadClientId: 'a', problemReport: true }), reply('b')]],
    ['a picture inside the process', [letter('a'), process('a', [message('n', 'assistant', { content: '![chart](chart.png)' })]), reply('b')]],
    ['a failed background task inside the process', [letter('a'),
      process('a', [{ type: 'agent_task', key: 't', persistedStatus: 'failed' } as never]), reply('b')]],
    ['a user message steered in', [letter('a'), message('s', 'user', { delivery: 'steer' }), reply('b')]],
  ])('shows %s in full', (_name, rows) => {
    expect(fold(rows).items).toBe(rows);
  });

  it('does not swallow the turn that a hidden trigger started', () => {
    const trigger = message('hidden', 'user', { isSyntheticTrigger: true });
    const starts: string[] = [];
    const rows = botProcessItems([letter('one'), reply('b'), trigger, reply('c')], false, undefined,
      first => starts.push(first.key));
    expect(starts).toEqual(['msg-c']);
    expect(shape(fold(rows, undefined, starts).items)).toEqual([[['msg-one', 'msg-b']], 'msg-c']);
  });

  it('holds a turn that is already on screen until it is released', () => {
    const gate = createSilentTurnGate();
    const live = [letter('one', { turnSilenced: undefined }), reply('b')];
    gate.noteShown(fold(live, gate).shownTurnIds);
    const done = [letter('one'), reply('b')];
    const held = fold(done, gate);
    expect(held.items).toBe(done);
    expect(held.heldTurns).toEqual([{ turnId: 'one', items: done }]);
    gate.release(['one'], true);
    expect(shape(fold(done, gate).items)).toEqual([[['msg-one', 'msg-b']]]);
    expect(gate.isEntering('one')).toBe(true);
  });

  it('keeps the clock on the folded row and on the message after hours of folded turns', () => {
    const at = (hour: number) => ({ createdAt: new Date(Date.UTC(2026, 11, 1, hour)).toISOString() });
    const rows = [letter('one', at(9)), letter('two', at(12)), message('ask', 'user', at(12))];
    const groups = new Map([['msg-one', 9], ['msg-two', 12]]);
    expect([...silentTurnTimeGroups(fold(rows).items, groups)]).toEqual([
      ['msg-two', 12], ['silent-turns-one', 9], ['msg-ask', Date.UTC(2026, 11, 1, 12)],
    ]);
  });
});

it('treats a process as being read only while it is open', () => {
  const turn = { turnId: 'one', items: [letter('one'), process('one')] };
  expect(silentTurnIsOpened(turn)).toBe(false);
  memory.setExpanded('work:journal-one', true);
  memory.setExpanded('work:journal-one:manual', true);
  expect(silentTurnIsOpened(turn)).toBe(true);
  memory.setExpanded('work:journal-one', false);
  expect(silentTurnIsOpened(turn)).toBe(false);
  memory.reset();
});

it.each([
  ['done', { turnSilenced: true }],
  ['failed', { turnSilenced: true, problemReport: true }],
  ['blocked', { turnSilenced: true, problemReport: true }],
])('reads a stored silenced letter whose report is %s', (status, expected) => {
  const [mapped] = mapServerMessages([{ id: 'a', clientId: 'a', sessionId: 's', role: 'user', content: 'Report', toolUseId: null,
    createdAt: '2026-12-01T09:00:00.000Z', agentMeta: { delivery: 'turn', turnSilenced: true,
      origin: { kind: 'session', senderSessionId: 'worker', dispatchReceipt: { status } } } } as never]);
  expect({ turnSilenced: mapped!.turnSilenced, problemReport: mapped!.problemReport }).toEqual({ problemReport: undefined, ...expected });
});

it.each([
  [{ canonicalChat: true }, true],
  [{ canonicalChat: true, dmThread: true }, false],
  [{ canonicalChat: false }, false],
  [{}, false],
  [null, false],
])('treats %j as the companion main chat: %s', (identity, expected) => {
  expect(isCompanionMainChat(identity && { id: 'bot', name: 'Bot', ...identity })).toBe(expected);
});
