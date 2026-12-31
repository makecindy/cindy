// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

import { companionProcessItems } from '@/session/companionConversationPresentation';
import { letterBlockId } from '@/session/companionSilentTurns';
import { __test_internals as memory, setFoldableBlocksExpanded } from '@/session/expandedBlockMemory';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '@/session/messageRenderModel';
import type { RemoteMessage } from '@/session/types';
import { useCompanionSilentTurns } from '@/session/useCompanionSilentTurns';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const BASE = Date.UTC(2026, 11, 1, 2);
const NO_STARTS = new Set<string>();

function turn(id: string, index: number, silenced: boolean): RemoteMessage[] {
  const row = (clientId: string, role: RemoteMessage['role'], content: string, agentMeta: RemoteMessage['agentMeta'], offset: number): RemoteMessage => ({
    id: clientId, clientId, sessionId: 'companion', role, content, toolUseId: null, agentMeta,
    createdAt: new Date(BASE + index * 60_000 + offset).toISOString(),
  });
  return [
    row(id, 'user', `Letter ${id}`, { origin: { kind: 'session', senderSessionId: 'peer' }, ...(silenced ? { turnSilenced: true } : {}) }, 0),
    row(`${id}-reply`, 'assistant', `Done ${id}`, { turnCompleted: true, assistantPhase: 'final_answer' }, 1000),
  ];
}
const items = (...turns: Array<[string, boolean]>) => companionProcessItems(
  buildMobileMessageRenderItems(turns.flatMap(([id, silenced], index) => turn(id, index, silenced))), false);

type Input = Parameters<typeof useCompanionSilentTurns>[0];
let root: Root;
let result: ReturnType<typeof useCompanionSilentTurns>;
let input: Input;
function Probe(props: Input) {
  result = useCompanionSilentTurns(props);
  return null;
}
let revealed: boolean;
let chats = 0;
const render = (patch: Partial<Input>) => {
  input = { ...input, ...patch };
  act(() => root.render(<Probe {...input} />));
  act(() => result.control?.setRevealedAt(revealed ? Date.now() : Number.POSITIVE_INFINITY));
};
const folded = () => result.items.flatMap((item: MobileMessageRenderItem) =>
  item.type === 'silent_turns' ? [item.turns.map(entry => entry.turnId)] : []);

beforeEach(() => {
  vi.useFakeTimers();
  memory.reset();
  revealed = true;
  root = createRoot(document.createElement('div'));
  input = { items: [], hiddenTurnStarts: NO_STARTS, enabled: true, scope: `companion-${chats += 1}`, onScreen: true, detached: false,
    accountGeneration: 1, deviceId: 'mac' };
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe('turns that are already marked when the chat opens', () => {
  it('are folded from the first frame', () => {
    render({ items: items(['one', true], ['two', true]) });
    expect(folded()).toEqual([['one', 'two']]);
    expect(result.control!.held).toBe(false);
  });

  it('stay unfolded and without a control where folding is off', () => {
    const list = items(['one', true]);
    render({ items: list, enabled: false });
    expect(result.items).toBe(list);
    expect(result.control).toBeUndefined();
  });
});

describe('a turn whose mark arrives while it is being read', () => {
  it('stays open until released, then folds with its entry animation once', () => {
    render({ items: items(['one', true], ['two', false]) });
    render({ items: items(['one', true], ['two', true]) });
    expect(folded()).toEqual([['one']]);
    expect(result.control!.held).toBe(true);
    act(() => result.control!.release());
    expect(folded()).toEqual([['one', 'two']]);
    expect(result.control!.held).toBe(false);
    expect(result.control!.gate.isEntering('two')).toBe(true);
    expect(result.control!.gate.isEntering('one')).toBe(false);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(result.control!.gate.isEntering('two')).toBe(false);
  });

  it('stays open after release when something inside it was opened', () => {
    const open = items(['one', false]);
    render({ items: open });
    render({ items: items(['one', true]) });
    setFoldableBlocksExpanded([letterBlockId(open[0]!.key)], true);
    act(() => result.control!.release());
    expect(folded()).toEqual([]);
    expect(result.control!.held).toBe(true);
    setFoldableBlocksExpanded([letterBlockId(open[0]!.key)], false);
    act(() => result.control!.release());
    expect(folded()).toEqual([['one']]);
  });

  it('is remembered as held across a trip to the background', () => {
    render({ items: items(['one', false]) });
    render({ items: items(['one', true]) });
    render({ onScreen: false });
    render({ onScreen: true });
    expect(folded()).toEqual([]);
    expect(result.control!.held).toBe(true);
  });
});

describe('a turn that finishes in the background', () => {
  it('is already folded on return, without animating', () => {
    render({ items: items(['one', false]) });
    render({ onScreen: false });
    render({ items: items(['one', true]) });
    expect(folded()).toEqual([['one']]);
    render({ onScreen: true });
    expect(folded()).toEqual([['one']]);
    expect(result.control!.gate.isEntering('one')).toBe(false);
  });

  it('folds at once when the list was still covered and never showed it', () => {
    revealed = false;
    render({ items: items(['one', false]) });
    render({ items: items(['one', true]) });
    expect(folded()).toEqual([['one']]);
  });
});

const topicHandoff = (silenced = true) => {
  const at = (second: number) => new Date(BASE + second * 1000).toISOString();
  const base = { sessionId: 'companion', agentMeta: null, createdAt: at(0) };
  return companionProcessItems(buildMobileMessageRenderItems([
    { ...base, id: 'person', clientId: 'person', role: 'user', content: 'Sort the notes', toolUseId: null, agentMeta: silenced ? { turnSilenced: true } : null },
    { ...base, id: 'send', clientId: 'send', role: 'tool_use', content: { toolName: 'send_to_session', input: {} }, toolUseId: 'send', createdAt: at(1) },
    { ...base, id: 'sent', clientId: 'sent', role: 'tool_result', toolUseId: 'send', createdAt: at(2),
      content: { ok: true, target_session_id: 'topic', target_title: 'Notes', wake_kind: 'resumed' } },
  ]), false);
};
const TOPICS = new Map([['person', { sessionId: 'topic' }]]);

it('folds a turn of the user once the list of topics confirms its entry, and keeps it through a refresh', () => {
  render({ items: topicHandoff(), onScreen: false });
  expect(folded()).toEqual([]);
  act(() => result.noteTopics(new Map([['person', { sessionId: 'topic' }]])));
  expect(folded()).toEqual([['person']]);
  const before = result.items;
  act(() => result.noteTopics(new Map([['person', { sessionId: 'topic' }]])));
  expect(result.items).toBe(before);
  act(() => result.noteTopics(undefined));
  expect(folded()).toEqual([]);
});

it('leaves a finished turn as it was first shown when the topics arrive later, and folds it once the reader leaves', () => {
  render({ items: topicHandoff() });
  act(() => result.noteTopics(TOPICS));
  act(() => result.control!.release());
  expect(folded()).toEqual([]);
  render({ onScreen: false });
  act(() => { result.control!.leave(); });
  expect(folded()).toEqual([['person']]);
  render({ onScreen: true });
  expect(folded()).toEqual([['person']]);
  expect(result.control!.gate.isEntering('person')).toBe(false);
});

it('leaves a finished turn as it was first shown across a trip to the background', () => {
  render({ items: topicHandoff() });
  act(() => result.noteTopics(TOPICS));
  render({ onScreen: false });
  expect(folded()).toEqual([]);
  render({ onScreen: true });
  act(() => result.control!.release());
  expect(folded()).toEqual([]);
});

describe('leaving the conversation', () => {
  const finishInFrontOfReader = () => {
    const open = items(['one', false]);
    render({ items: open });
    render({ items: items(['one', true]) });
    expect(folded()).toEqual([]);
    return open;
  };

  it('folds a turn that finished in front of the reader without animating', () => {
    finishInFrontOfReader();
    act(() => { result.control!.leave(); });
    expect(folded()).toEqual([['one']]);
    expect(result.control!.gate.isEntering('one')).toBe(false);
    expect(result.control!.held).toBe(false);
  });

  it('keeps a turn open when something inside it was opened by hand', () => {
    const open = finishInFrontOfReader();
    setFoldableBlocksExpanded([letterBlockId(open[0]!.key)], true);
    act(() => { result.control!.leave(); });
    expect(folded()).toEqual([]);
  });

  it('hands the rows the next page will show to the list that outlives this page', () => {
    render({ items: topicHandoff() });
    act(() => result.noteTopics(TOPICS));
    expect(folded()).toEqual([]);
    const { leave } = result.control!;
    act(() => root.unmount());
    const left = leave();
    root = createRoot(document.createElement('div'));
    render({});
    expect(folded()).toEqual([['person']]);
    expect(left).toEqual(result.items);
  });
});

it('folds a turn at once when the topics arrive before the list is uncovered', () => {
  revealed = false;
  render({ items: topicHandoff() });
  act(() => result.noteTopics(TOPICS));
  expect(folded()).toEqual([['person']]);
  revealed = true;
  render({});
  expect(folded()).toEqual([['person']]);
});

describe('a new page that takes over a list which is already uncovered', () => {
  const reopen = (patch: Partial<Input> = {}) => {
    act(() => root.unmount());
    root = createRoot(document.createElement('div'));
    render(patch);
  };

  it('starts with the topics the last page knew, so their turns stay folded', () => {
    render({ items: topicHandoff(), onScreen: false });
    act(() => result.noteTopics(TOPICS));
    reopen({ onScreen: true });
    expect(folded()).toEqual([['person']]);
    act(() => result.noteTopics(new Map(TOPICS)));
    expect(folded()).toEqual([['person']]);
  });

  it('shows the turn in full as soon as the list says the topic is gone, and on every later visit', () => {
    render({ items: topicHandoff(), onScreen: false });
    act(() => result.noteTopics(TOPICS));
    reopen({ onScreen: true });
    act(() => result.noteTopics(undefined));
    expect(folded()).toEqual([]);
    reopen();
    expect(folded()).toEqual([]);
  });

  it('never borrows the topics of another chat', () => {
    render({ items: topicHandoff(), onScreen: false });
    act(() => result.noteTopics(TOPICS));
    reopen({ scope: `${input.scope}-of-another-account`, onScreen: true });
    expect(folded()).toEqual([]);
  });
});

it('leaves a turn alone when the cover is already gone by the time the topics arrive', () => {
  revealed = false;
  render({ items: topicHandoff() });
  act(() => result.control!.setRevealedAt(Date.now() + 300));
  vi.setSystemTime(Date.now() + 320);
  act(() => result.noteTopics(TOPICS));
  expect(folded()).toEqual([]);
});

it('announces each newly finished turn, but not one that was already open on arrival', () => {
  const history = topicHandoff();
  render({ items: [...history, ...items(['one', false])] });
  act(() => result.noteTopics(TOPICS));
  expect(result.control!.held).toBe(false);
  const quiet = result.control;
  render({ items: [...history, ...items(['one', true])] });
  expect(result.control!.held).toBe(true);
  expect(result.control).not.toBe(quiet);
  const waitingForOne = result.control;
  render({ items: [...history, ...items(['one', true], ['two', false])] });
  render({ items: [...history, ...items(['one', true], ['two', true])] });
  expect(result.control).not.toBe(waitingForOne);
  act(() => result.control!.release());
  expect(folded()).toEqual([['one', 'two']]);
});

it('folds a turn that finished in front of the reader even when its topic is confirmed later', () => {
  render({ items: topicHandoff(false) });
  render({ items: topicHandoff() });
  act(() => result.noteTopics(TOPICS));
  expect(folded()).toEqual([]);
  act(() => result.control!.release());
  expect(folded()).toEqual([['person']]);
  expect(result.control!.gate.isEntering('person')).toBe(true);
});

it('starts over for another conversation', () => {
  render({ items: items(['one', false]) });
  render({ scope: 'other', items: items(['one', true]) });
  expect(folded()).toEqual([['one']]);
});

it('keeps the folded row object while a later turn streams', () => {
  render({ items: items(['one', true], ['two', false]) });
  const before = result.items[0];
  render({ items: items(['one', true], ['two', false]) });
  expect(result.items[0]).toBe(before);
});
