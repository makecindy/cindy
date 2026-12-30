import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { createSilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import {
  describeCompanionRow,
  foldsCompanionSilentTurns,
  mobileRowIndexForItemKey,
  projectCompanionSilentTurns,
  reuseSilentTurns,
  silentTurnWasOpened,
  silentTurnTasks,
  silentTurnTimeGroups,
  unfoldSilentTurns,
} from '@/session/companionSilentTurns';
import { companionProcessItems, companionTurnContinuations } from '@/session/companionConversationPresentation';
import { companionReplyTime, companionUnreadMayPrecedeLoaded, findFirstUnreadCompanionReplyIndex } from '@/session/companionEntryPosition';
import { __test_internals as memory, setFoldableBlocksExpanded } from '@/session/expandedBlockMemory';
import { collectMobileMessageGalleryImages } from '@/session/messageGallery';
import { mobileMessageHistoryAnchorIdentity, mobileMessageHistoryRowKeyByIdentity } from '@/session/messageHistoryAnchorIdentity';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem, type MobileSilentTurnsItem } from '@/session/messageRenderModel';
import { findMobileLatestTurnReply, findMobileRenderItemKeyByClientId } from '@/session/messageScroll';
import { findMobileMessageSearchHits } from '@/session/messageSearch';
import type { RemoteMessage } from '@/session/types';

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

const BASE = Date.UTC(2026, 11, 1, 2);
let clock = 0;

function row(clientId: string, role: RemoteMessage['role'], content: unknown, agentMeta: Record<string, unknown> | null = null,
  patch: Partial<RemoteMessage> = {}): RemoteMessage {
  clock += 1000;
  return { id: clientId, clientId, sessionId: 'companion', role, content, toolUseId: null, agentMeta,
    createdAt: new Date(BASE + clock).toISOString(), ...patch };
}

const SESSION_ORIGIN = { kind: 'session', senderSessionId: 'peer' };

function letter(id: string, meta: Record<string, unknown> = {}): RemoteMessage {
  return row(id, 'user', `Letter ${id}`, { origin: SESSION_ORIGIN, turnSilenced: true, ...meta });
}

function reply(id: string, text = `Done ${id}`, meta: Record<string, unknown> = {}): RemoteMessage {
  return row(id, 'assistant', text, { turnCompleted: true, assistantPhase: 'final_answer', ...meta });
}

function silentTurn(id: string, text?: string): RemoteMessage[] {
  return [letter(id), row(`${id}-note`, 'assistant', `Checking ${id}`, { assistantPhase: 'commentary' }), reply(`${id}-reply`, text)];
}

function project(messages: RemoteMessage[], options: { gate?: ReturnType<typeof createSilentTurnGate>; streaming?: boolean;
  topics?: Record<string, string>; pendingQuestionIds?: ReadonlySet<string> } = {}) {
  const topics = new Map(Object.entries(options.topics ?? {}).map(([id, sessionId]) => [id, { sessionId }]));
  const hidden = new Set<string>();
  const items = companionProcessItems(
    buildMobileMessageRenderItems(messages, { isSessionStreaming: options.streaming === true, retainSyntheticTriggers: true, keepHiddenTurnBoundaries: true,
      pendingQuestionIds: options.pendingQuestionIds }),
    options.streaming === true, first => hidden.add(first.key));
  return { unfolded: items, ...projectCompanionSilentTurns(items, options.gate ?? createSilentTurnGate(), hidden, topics) };
}

const folds = (items: readonly MobileMessageRenderItem[]) =>
  items.filter((item): item is MobileSilentTurnsItem => item.type === 'silent_turns');
const foldedIds = (messages: RemoteMessage[], streaming = false) =>
  folds(project(messages, { streaming }).items).map(item => item.turns.map(turn => turn.turnId));

describe('which companion rows fold', () => {
  it('folds a silenced letter with its process and closing text into one row', () => {
    const { items, unfolded } = project([row('u', 'user', 'Hi'), reply('a'), ...silentTurn('one', '**All** checked\nmore')]);
    const [fold] = folds(items);
    expect(fold).toMatchObject({ key: 'silent-turns-one', preview: 'All checked' });
    expect(fold!.turns[0]!.items.map(item => item.type)).toEqual(['message', 'work_group', 'message']);
    expect(items).toHaveLength(3);
    expect(unfoldSilentTurns(items)).toEqual(unfolded);
  });

  it('merges adjacent silent turns and splits them at a user turn', () => {
    expect(foldedIds([...silentTurn('one'), ...silentTurn('two'), row('u', 'user', 'Hi'), reply('a'), ...silentTurn('three')]))
      .toEqual([['one', 'two'], ['three']]);
  });

  it('keeps the latest available preview when the last turn has no closing text', () => {
    const [fold] = folds(project([...silentTurn('one', 'Ready'), letter('two'),
      row('two-note', 'assistant', 'Quiet', { assistantPhase: 'commentary' })]).items);
    expect(fold).toMatchObject({ preview: 'Ready', turns: [{ turnId: 'one' }, { turnId: 'two' }] });
  });

  it('keeps letters of one batch in the turn of the first letter', () => {
    expect(foldedIds([letter('one', { queuedBatchHeadClientId: 'one' }), letter('extra', { queuedBatchHeadClientId: 'one' }), reply('a')]))
      .toEqual([['one']]);
  });

  it('folds a turn whose report says the work is done', () => {
    expect(foldedIds([letter('one', { origin: { ...SESSION_ORIGIN, dispatchReceipt: { status: 'done' } } }), reply('a')])).toEqual([['one']]);
  });

  it('keeps an internal steer letter inside the fold and shows a turn the user steered', () => {
    expect(foldedIds([letter('one'), row('steer', 'user', 'More', { delivery: 'steer', origin: SESSION_ORIGIN }), reply('a')])).toEqual([['one']]);
    expect(foldedIds([letter('one'), row('steer', 'user', 'Wait', { delivery: 'steer' }), reply('a')])).toEqual([]);
  });

  it.each<[string, RemoteMessage[]]>([
    ['without the silenced mark', [letter('one', { turnSilenced: undefined }), reply('a')]],
    ['started by a person', [row('one', 'user', 'Hi', { turnSilenced: true }), reply('a')]],
    ['started from a group', [letter('one', { origin: { ...SESSION_ORIGIN, groupRequest: { groupId: 'g' } } }), reply('a')]],
    ['whose letter carries an image', [row('one', 'user', { text: 'See', images: [{ url: 'https://x.test/a.png' }], files: [] },
      { origin: SESSION_ORIGIN, turnSilenced: true }), reply('a')]],
    ['with an error row', [letter('one'), row('err', 'error', 'Failed'), reply('a')]],
    ['with two finished replies', [letter('one'), reply('a'), reply('b')]],
    ['with a rich answer', [letter('one'), reply('a', '```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"x","kind":"text"}\n```')]],
    ['with a picture in the reply', [letter('one'), reply('a', '![chart](https://x.test/a.png)')]],
    ['that reports failed work', [letter('one', { origin: { ...SESSION_ORIGIN, dispatchReceipt: { status: 'failed' } } }), reply('a')]],
    ['with a blocked report steered in', [letter('one'), letter('s', { delivery: 'steer',
      origin: { ...SESSION_ORIGIN, dispatchReceipt: { status: 'blocked' } } }), reply('a')]],
    ['with a blocked report in the batch', [letter('one'), letter('s', { queuedBatchHeadClientId: 'one',
      origin: { ...SESSION_ORIGIN, dispatchReceipt: { status: 'blocked' } } }), reply('a')]],
    ['with a picture inside the process', [letter('one'),
      row('note', 'assistant', '![chart](https://x.test/a.png)', { assistantPhase: 'commentary' }), reply('a')]],
    ['with a direct message card', [letter('one'), row('direct', 'assistant', '', { botDirectMessage: {
      v: 1, threadId: 'thread', viewerBotId: 'cindy-default', peerBotId: 'peer', peerBotName: 'Peer',
      direction: 'received', sequence: 1, preview: 'Hello' } }), reply('a')]],
  ])('shows a turn %s', (_name, messages) => {
    expect(foldedIds(messages)).toEqual([]);
  });

  it.each<[string, object]>([
    ['a card', { systemCardType: 'error' }],
    ['a collaboration card', { companion: { kind: 'direct', meta: {} } }],
    ['a group source', { sourceGroup: { groupId: 'g' } }],
    ['an explicit delivery', { explicitDelivery: true }],
    ['an image', { attachments: [{ kind: 'image' }] }],
    ['generated media', { media: [{ kind: 'image', url: 'x' }] }],
    ['a file', { files: [{ url: 'x' }] }],
    ['a failed attempt', { failedSamplingAttempt: true }],
    ['an error reason', { errorReason: 'quota' }],
    ['a required action', { actionRequired: { type: 'login' } }],
    ['a plugin card', { cardIds: ['card'] }],
    ['a closing plugin card', { turnEndCardIds: ['card'] }],
    ['a question', { askUserCard: { status: 'answered' } }],
    ['an authorization', { authorization: { kind: 'plugin_setup' } }],
    ['a voice call', { voiceCall: { v: 1 } }],
    ['a team card', { orcaCard: {} }],
    ['a model mismatch', { modelMismatch: { selected: 'a', actual: 'b' } }],
  ])('shows a reply with %s', (_name, patch) => {
    const item = project([reply('plain')]).items[0]!;
    if (item.type !== 'message') throw new Error('expected a reply');
    expect(describeCompanionRow(item)).toEqual({ kind: 'reply', text: 'Done plain', completed: true, tasks: [] });
    expect(describeCompanionRow({ ...item, message: { ...item.message, ...patch } as typeof item.message }).kind).toBe('visible');
  });

  it('shows a reply that carries task results and treats a streaming reply as running', () => {
    const item = project([reply('plain')]).items[0]!;
    if (item.type !== 'message') throw new Error('expected a reply');
    const { message } = item;
    expect(describeCompanionRow({ ...item, message: { ...message,
      source: { ...message.source, agentMeta: { botTaskResults: [{}] } } } }).kind).toBe('visible');
    expect(describeCompanionRow({ ...item, message: { ...message, isStreaming: true } })).toEqual({ kind: 'process', running: true });
  });

  it('shows a running turn until it finishes', () => {
    const running = [letter('one'), row('note', 'assistant', 'Working', { assistantPhase: 'commentary' })];
    expect(foldedIds(running, true)).toEqual([]);
    expect(foldedIds([...running, reply('a')])).toEqual([['one']]);
  });

  it('starts a new visible turn at a hidden trigger', () => {
    const items = project([...silentTurn('one'),
      row('wake', 'user', '[UI_ACTION_TRIGGER] continue', { synthetic: true, isSyntheticTrigger: true }), reply('after')]).items;
    expect(folds(items).map(item => item.turns.map(turn => turn.turnId))).toEqual([['one']]);
    expect(items.at(-1)).toMatchObject({ type: 'message', message: { source: { clientId: 'after' } } });
  });

  it('classifies every other row conservatively', () => {
    const base = { key: 'x' };
    expect(describeCompanionRow({ ...base, type: 'fork_origin', parentSessionId: 'p', forkedAtMessageId: 'm' }).kind).toBe('boundary');
    expect(describeCompanionRow({ ...base, type: 'history_gap', loading: false } as MobileMessageRenderItem).kind).toBe('boundary');
    expect(describeCompanionRow({ ...base, type: 'pending_send' } as MobileMessageRenderItem).kind).toBe('boundary');
    expect(describeCompanionRow({ ...base, type: 'bot_started_tasks', tasks: [] }).kind).toBe('handoff');
    expect(describeCompanionRow({ ...base, type: 'tool_media', tools: [] } as unknown as MobileMessageRenderItem).kind).toBe('visible');
    expect(describeCompanionRow({ ...base, type: 'todo', todos: [] } as unknown as MobileMessageRenderItem).kind).toBe('visible');
    expect(describeCompanionRow({ ...base, type: 'work_group', children: [] }).kind).toBe('visible');
    const journal = (children: unknown[], patch = {}) =>
      describeCompanionRow({ ...base, type: 'work_group', teammateJournal: true, children, ...patch } as MobileMessageRenderItem);
    expect(journal([{ key: 't', type: 'tool_group', tools: [] }])).toEqual({ kind: 'process', running: false });
    expect(journal([], { isStreaming: true })).toEqual({ kind: 'process', running: true });
    expect(journal([{ key: 't', type: 'agent_task', toolCall: { agentTaskStatus: 'completed', source: {} } }]).kind).toBe('process');
    expect(journal([{ key: 't', type: 'agent_task', toolCall: { agentTaskStatus: 'failed', source: {} } }]).kind).toBe('visible');
    expect(journal([{ key: 'todo', type: 'todo', todos: [] }]).kind).toBe('visible');
    const card = (systemCardType: string) => ({ key: 'c', type: 'message', message: { kind: 'system', systemCardType, source: {} } });
    expect(journal([card('context-rebuild')]).kind).toBe('process');
    expect(journal([card('auto-resume')]).kind).toBe('visible');
  });
});

const call = (id: string, name: string, result: unknown): RemoteMessage[] => [
  row(id, 'tool_use', { toolName: name, toolUseId: id, input: {} }),
  row(`${id}-result`, 'tool_result', result, null, { toolUseId: id }),
];
const sentTo = (target: string, wake = 'resumed') =>
  call(`send-${target}`, 'send_to_session', { ok: true, target_session_id: target, target_title: target, wake_kind: wake });
const person = (meta: Record<string, unknown> = { turnSilenced: true }) => row('person', 'user', 'Sort the demo notes', meta);
const silence = () => call('silence', 'silence_current_turn', { ok: true });
const REFUSED = { ok: false, errorCode: 'NOT_FOUND', data: { hint: 'Not delivered' } };
const ANCHOR = 'bot-topic-anchor:demo';
const names = (items: readonly MobileMessageRenderItem[]) => items.map(item => item.type === 'message' ? item.message.source.clientId : item.type);

describe('a turn the user started and the companion answered in a topic', () => {
  it('leaves the user message on screen and folds the empty process and the task card', () => {
    const { items, unfolded } = project([row('u', 'user', 'Hi'), reply('a'), person(), ...sentTo('topic'), ...silence()], { topics: { person: 'topic' } });
    expect(names(items)).toEqual(['u', 'a', 'person', 'silent_turns']);
    expect(folds(items)[0]!.turns[0]!.items.map(item => item.type)).toEqual(['work_group', 'bot_started_tasks']);
    expect(unfoldSilentTurns(items)).toEqual(unfolded);
  });

  it('keeps the entry the companion posted, without the duplicate task link', () => {
    const { items } = project([person(), row(ANCHOR, 'assistant', 'Demo notes', { turnCompleted: true }), ...sentTo('topic'), ...silence()], { topics: { [ANCHOR]: 'topic' } });
    expect(names(items)).toEqual(['person', ANCHOR, 'silent_turns']);
    const entry = items[1]!;
    if (entry.type !== 'message') throw new Error('expected the topic entry');
    expect(entry.message.body).toBe('Demo notes');
    expect(entry.message.botStartedTasks).toBeUndefined();
  });

  it.each<[string, () => RemoteMessage[], Record<string, string>]>([
    ['without the silenced mark', () => [person({}), ...sentTo('topic')], { person: 'topic' }],
    ['with an answer before the silence', () => [person(), ...sentTo('topic'), row('text', 'assistant', 'It is on Friday.'), ...silence()], { person: 'topic' }],
    ['with a finished answer', () => [person(), ...sentTo('topic'), ...silence(), reply('text')], { person: 'topic' }],
    ['that also handed off a real task', () => [person(), ...sentTo('topic'), ...sentTo('other', 'created')], { person: 'topic' }],
    ['whose topic entry is not shown', () => [person(), ...sentTo('topic')], {}],
    ['whose topic belongs to another message', () => [person(), ...sentTo('topic')], { earlier: 'topic' }],
    ['with one dispatch that did not arrive', () => [person(), ...sentTo('topic'), ...call('lost', 'send_to_session', REFUSED), ...silence()], { person: 'topic' }],
    ['that failed', () => [person(), ...sentTo('topic'), row('err', 'error', 'Failed')], { person: 'topic' }],
    ['the user steered', () => [person(), ...sentTo('topic'), row('steer', 'user', 'Wait', { delivery: 'steer' })], { person: 'topic' }],
    ['with no task at all', () => [person(), ...silence()], { person: 'topic' }],
  ])('shows a turn %s in full', (_name, messages, topics) => {
    const { items, unfolded } = project(messages(), { topics });
    expect(items).toBe(unfolded);
  });

  it('holds what is on screen until it is released and never holds a folded turn again', () => {
    const gate = createSilentTurnGate();
    const topics = { person: 'topic' };
    const rows = (meta?: Record<string, unknown>) => [person(meta), ...sentTo('topic')];
    gate.noteShown(project(rows({}), { gate, topics }).shownTurnIds);
    expect(project(rows(), { gate, topics }).heldTurns.map(turn => turn.turnId)).toEqual(['person']);
    gate.release(['person'], true);
    const released = project(rows(), { gate, topics });
    expect(names(released.items)).toEqual(['person', 'silent_turns']);
    expect(released.shownTurnIds).toEqual([]);
  });
});

describe('what a silenced background turn never hides', () => {
  it.each([['not listed yet', undefined], ['still waiting', new Set(['r'])], ['known to be over', new Set<string>()]])(
    'keeps a turn open around its unanswered question when the question is %s', (_state, pendingQuestionIds) => {
      const messages = [letter('one'),
        row('q', 'ask_user', { requestId: 'r', delivery: 'async', status: 'pending', questions: [{ question: 'Continue?' }] }),
        reply('one-reply'), ...silentTurn('two')];
      const { items } = project(messages, { pendingQuestionIds });
      expect(folds(items).map(item => item.turns.map(turn => turn.turnId))).toEqual([['two']]);
      expect(items[0]).toMatchObject({ type: 'message', message: { source: { clientId: 'one' } } });
    });

  it('keeps topic entries and shows a turn that started a new task', () => {
    expect(names(project([letter('l'), row(ANCHOR, 'assistant', 'Demo notes', { turnCompleted: true }), ...sentTo('topic')], { topics: { [ANCHOR]: 'topic' } }).items))
      .toEqual(['silent_turns', ANCHOR]);
    expect(foldedIds([letter('l'), ...sentTo('existing'), ...silence()])).toEqual([['l']]);
    expect(foldedIds([letter('l'), ...sentTo('fresh', 'created'), ...silence()])).toEqual([]);
  });

  it('shows a turn whose message to a task was refused or lost its way back', () => {
    expect(foldedIds([letter('l'), ...call('lost', 'send_to_session', REFUSED), ...silence()])).toEqual([]);
    expect(foldedIds([letter('l'), ...call('send', 'send_to_session', { ok: true, target_session_id: 'existing', target_title: 'Task',
      wake_kind: 'resumed', reply_access: 'remote_control_off', reply_access_prompt: true }), ...silence()])).toEqual([]);
  });

  it('keeps the time and the first unread reply in the order they were sent around a topic entry', () => {
    const messages = [letter('l'), ...call('look', 'memory_read', { ok: true }), row(ANCHOR, 'assistant', 'Demo notes', { turnCompleted: true }), ...sentTo('topic'), reply('closing')];
    const { items, unfolded } = project(messages, { topics: { [ANCHOR]: 'topic' } });
    expect(names(items)).toEqual(['silent_turns', ANCHOR]);
    expect(unfoldSilentTurns(items)).toEqual(unfolded);
    const before = Date.parse(messages[0]!.createdAt);
    expect(findFirstUnreadCompanionReplyIndex(items, before)).toBe(1);
    expect(findFirstUnreadCompanionReplyIndex(items, Date.parse(messages[3]!.createdAt))).toBe(0);
    const groups = new Map([[unfolded[0]!.key, 1], [items[1]!.key, 2]]);
    expect([...silentTurnTimeGroups(items, groups)]).toEqual([[items[1]!.key, 2], [items[0]!.key, 1]]);
  });
});

it('treats a process as being read only while it is open', () => {
  const [fold] = folds(project(silentTurn('one')).items);
  const turn = fold!.turns[0]!;
  const { key } = turn.items.find(item => item.type === 'work_group')!;
  expect(silentTurnWasOpened(turn, 0)).toBe(false);
  setFoldableBlocksExpanded([key, `${key}:manual`], true);
  expect(silentTurnWasOpened(turn, 0)).toBe(true);
  setFoldableBlocksExpanded([key], false);
  expect(silentTurnWasOpened(turn, 0)).toBe(false);
  memory.reset();
});

describe('where folding is enabled', () => {
  const main = { companionChat: true, thread: false, shareSelectionActive: false, deviceId: 'mac' };
  it('is limited to the companion main conversation', () => {
    expect(foldsCompanionSilentTurns(main)).toBe(true);
    expect(foldsCompanionSilentTurns({ ...main, companionChat: false })).toBe(false);
    expect(foldsCompanionSilentTurns({ ...main, thread: true })).toBe(false);
    expect(foldsCompanionSilentTurns({ ...main, shareSelectionActive: true })).toBe(false);
    expect(foldsCompanionSilentTurns({ ...main, deviceId: sharedTaskHostPeer('shared-1', 'mac') })).toBe(false);
  });
});

describe('what still sees folded messages', () => {
  const messages = () => [row('u', 'user', 'Hi'), reply('a'), ...silentTurn('one', 'Invoice filed'), ...silentTurn('two')];

  it('finds the message itself in search and jumps, not the folded row', () => {
    const { items, unfolded } = project(messages());
    const target = unfolded.find(item => item.type === 'message' && item.message.source.clientId === 'one-reply')!;
    expect(findMobileMessageSearchHits(items, 'Invoice')).toEqual(findMobileMessageSearchHits(unfolded, 'Invoice'));
    expect(findMobileRenderItemKeyByClientId(items, 'one-reply')).toBe(target.key);
    expect(mobileRowIndexForItemKey(items, target.key)).toBe(2);
    expect(mobileRowIndexForItemKey(items, 'missing')).toBe(-1);
  });

  it('positions the first unread message on the row that contains it', () => {
    const { items, unfolded } = project(messages());
    const read = companionReplyTime(unfolded[1]!)!;
    expect(findFirstUnreadCompanionReplyIndex(items, read)).toBe(2);
    const last = unfolded.findLast(item => companionReplyTime(item) !== undefined)!;
    expect(companionReplyTime(items[2]!)).toBe(companionReplyTime(last));
    expect(companionUnreadMayPrecedeLoaded(items, read)).toBe(companionUnreadMayPrecedeLoaded(unfolded, read));
  });

  it('keeps the gallery and history anchor of the unfolded rows', () => {
    const { items, unfolded } = project(messages());
    expect(collectMobileMessageGalleryImages(items)).toEqual(collectMobileMessageGalleryImages(unfolded));
    const inner = unfolded.at(-1)!;
    expect(mobileMessageHistoryAnchorIdentity(items[2]!)).toBe(mobileMessageHistoryAnchorIdentity(unfolded[2]!));
    expect(mobileMessageHistoryRowKeyByIdentity(items, inner.key)).toBe('silent-turns-one');
  });

  it('never anchors the viewport to a reply above the fold', () => {
    expect(findMobileLatestTurnReply(project([row('u', 'user', 'Hi'), reply('a')]).items)).not.toBeNull();
    expect(findMobileLatestTurnReply(project(messages()).items)).toBeNull();
  });

  it('moves the first hidden time stamp to the row and dates the next message after a hidden one', () => {
    const { items } = project([...messages(), row('u2', 'user', 'Next')]);
    const [fold] = folds(items);
    const inner = fold!.turns.flatMap(turn => turn.items);
    const groups = new Map([[inner[0]!.key, 10], [inner[3]!.key, 20]]);
    const result = silentTurnTimeGroups(items, groups);
    expect(result.get(fold!.key)).toBe(10);
    expect(result.has(inner[0]!.key)).toBe(false);
    expect(result.get(inner[3]!.key)).toBe(20);
    expect(result.has(items.at(-1)!.key)).toBe(true);
    expect(silentTurnTimeGroups(unfoldSilentTurns(items), groups)).toBe(groups);
  });

  it('computes avatar continuation from the unfolded rows', () => {
    const { items, unfolded } = project(messages());
    expect(companionTurnContinuations(unfoldSilentTurns(items))).toEqual(companionTurnContinuations(unfolded));
  });

  it('collects handoffs for the status dot without team dispatches', () => {
    const [fold] = folds(project(messages()).items);
    const turn = fold!.turns[0]!;
    const task = (sessionId: string, orcaDispatch?: true) => ({ sessionId, title: null, created: true, ...(orcaDispatch ? { orcaDispatch } : {}) });
    const item: MobileSilentTurnsItem = { ...fold!, turns: [{ ...turn, items: [...turn.items,
      { type: 'bot_started_tasks', key: 'tasks', tasks: [task('s1'), task('s2', true)] }] }] };
    expect(silentTurnTasks(item).map(entry => entry.sessionId)).toEqual(['s1']);
  });
});

describe('stable references', () => {
  it('reuses an unchanged fold while a later turn streams, and only the unchanged turns after a merge', () => {
    clock = 0;
    const history = [...silentTurn('one'), ...silentTurn('two')];
    const first = project([...history, letter('three', { turnSilenced: undefined }), row('live', 'assistant', 'A', { assistantPhase: 'commentary' })], { streaming: true }).items;
    const next = project([...history, letter('three', { turnSilenced: undefined }), row('live', 'assistant', 'AB', { assistantPhase: 'commentary' })], { streaming: true }).items;
    expect(folds(next)[0]).not.toBe(folds(first)[0]);
    const reused = reuseSilentTurns(first, next);
    expect(folds(reused)[0]).toBe(folds(first)[0]);
    const merged = folds(reuseSilentTurns(reused, project([...history, ...silentTurn('three')]).items))[0]!;
    expect(merged.key).toBe(folds(first)[0]!.key);
    expect(merged.turns[0]).toBe(folds(first)[0]!.turns[0]);
    expect(merged.turns).toHaveLength(3);
  });

  it('returns the input when nothing folds', () => {
    const { items, unfolded } = project([row('u', 'user', 'Hi'), reply('a')]);
    expect(items).toBe(unfolded);
    expect(unfoldSilentTurns(items)).toBe(items);
  });
});

describe('holding a turn that was read open', () => {
  it('keeps it open when the mark arrives and folds it on release', () => {
    const gate = createSilentTurnGate();
    const open = project([letter('one', { turnSilenced: undefined }), reply('a')], { gate });
    expect(open.shownTurnIds).toEqual(['one']);
    gate.noteShown(open.shownTurnIds);
    const marked = [...silentTurn('one')];
    const held = project(marked, { gate });
    expect(folds(held.items)).toEqual([]);
    expect(held.heldTurns).toMatchObject([{ turnId: 'one' }]);
    gate.release(['one'], true);
    expect(gate.isEntering('one')).toBe(true);
    expect(folds(project(marked, { gate }).items)).toHaveLength(1);
  });
});
