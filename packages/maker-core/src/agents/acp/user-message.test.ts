import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../types/events.js';
import { AcpUpdateTranslator } from './translator.js';

const sourcePlugin = { pluginId: 'sample-plugin', name: 'Sample Engine' };
const text = (value: string) => ({ type: 'text', text: value });
const user = (value: string, messageId?: string) =>
  ({ sessionUpdate: 'user_message_chunk', content: text(value), ...(messageId ? { messageId } : {}) });
const agent = (value: string) => ({ sessionUpdate: 'agent_message_chunk', content: text(value) });
const create = (now?: () => number) => new AcpUpdateTranslator({ blockIdPrefix: 'user', userMessageSource: sourcePlugin, ...(now ? { now } : {}) });
const userTexts = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === 'user_message' ? [(event.data as { text: string }).text] : []));

describe('ACP user messages from another client', () => {
  it('joins chunks, keeps the first receive time and places the message between the surrounding replies', () => {
    let clock = 0;
    const translator = create(() => ++clock);
    const events = [agent('before'), user('hel', 'u1'), user('lo', 'u1'), agent('after')]
      .flatMap((update) => translator.handleUpdate(update));
    expect(events).toEqual([
      { type: 'text', data: { text: 'before', isFinal: false } },
      { type: 'text', data: { text: 'before', isFinal: true, isFullText: true } },
      { type: 'user_message', data: { text: 'hello', receivedAt: 1, sourcePlugin } },
      { type: 'text', data: { text: 'after', isFinal: false } },
    ]);
  });

  it('separates messages by messageId and marks media that has no text', () => {
    const translator = create();
    const image = { sessionUpdate: 'user_message_chunk', messageId: 'u2', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } };
    const events = [user('first', 'u1'), image].flatMap((update) => translator.handleUpdate(update));
    expect(userTexts([...events, ...translator.flushPending()])).toEqual(['first', '[image]']);
  });

  it.each([
    { name: 'the whole prompt', echo: [user('briefing\n\nquestion')] },
    { name: 'only the typed text', echo: [user('quest', 'u1'), user('ion', 'u1')] },
    { name: 'one message per prompt block', echo: [user('briefing', 'u1'), user('question', 'u2')] },
  ])('hides an echo of $name', ({ echo }) => {
    const translator = create();
    translator.beginPrompt(null, [text('briefing'), text('question')]);
    const events = [...echo, agent('reply')].flatMap((update) => translator.handleUpdate(update));
    expect(events).toEqual([{ type: 'text', data: { text: 'reply', isFinal: false } }]);
  });

  it('hides one echo per sent prompt and shows the same text once the turn is over', () => {
    const translator = create();
    translator.beginPrompt(null, [text('continue')]);
    translator.handleUpdate(user('continue', 'u1'));
    expect(userTexts(translator.handleUpdate(user('continue', 'u2')))).toEqual([]);
    expect(userTexts(translator.flushPending())).toEqual(['continue']);

    translator.beginPrompt(null, [text('again')]);
    translator.finish({ stopReason: 'end_turn' });
    translator.handleUpdate(user('again'));
    expect(userTexts(translator.flushPending())).toEqual(['again']);
  });

  it.each([
    { name: 'text that only differs in spacing', prompt: 'foo bar', remote: [user('foobar')], shown: ['foobar'] },
    { name: 'text that only differs in indentation', prompt: '    npm test', remote: [user('npm test')], shown: ['npm test'] },
    { name: 'an identified message right after an echo without an id', prompt: 'one', remote: [user('one'), user('two', 'u2')], shown: ['two'] },
  ])('still shows $name', ({ prompt, remote, shown }) => {
    const translator = create();
    translator.beginPrompt(null, [text(prompt)]);
    const events = remote.flatMap((update) => translator.handleUpdate(update));
    expect(userTexts([...events, ...translator.flushPending()])).toEqual(shown);
  });

  it('shows matching text again once the steered message was refused', () => {
    const translator = create();
    translator.beginPrompt(null, [text('question')]);
    translator.noteSteer([text('also this')]).turnsLeft = 0;
    translator.handleUpdate(user('also this'));
    expect(userTexts(translator.flushPending())).toEqual(['also this']);
  });

  it('does not end a reply that keeps streaming around a hidden echo', () => {
    const translator = create();
    translator.beginPrompt(null, [text('question')]);
    translator.noteSteer([text('also this')]);
    const events = [agent('one '), user('also this')].flatMap((update) => translator.handleUpdate(update));
    events.push(...translator.flushPendingUserMessage(), ...translator.handleUpdate(agent('reply')));
    expect(events).toEqual([
      { type: 'text', data: { text: 'one ', isFinal: false } },
      { type: 'text', data: { text: 'reply', isFinal: false } },
    ]);
  });

  it('waits one more turn for the echo of a queued steer, then shows matching text again', () => {
    const translator = create();
    const echoAfterNextPrompt = () => {
      translator.beginPrompt(null, [text('question')]);
      translator.noteSteer([text('also this')]);
      translator.finish({ stopReason: 'end_turn' });
      translator.beginPrompt(null, [text('next')]);
    };
    echoAfterNextPrompt();
    translator.handleUpdate(user('also this'));
    expect(userTexts(translator.flushPending())).toEqual([]);
    translator.finish({ stopReason: 'end_turn' });

    echoAfterNextPrompt();
    translator.finish({ stopReason: 'end_turn' });
    translator.handleUpdate(user('also this'));
    expect(userTexts(translator.flushPending())).toEqual(['also this']);
  });

  it('ignores user chunks when no source plugin is known', () => {
    const translator = new AcpUpdateTranslator({ blockIdPrefix: 'child' });
    translator.handleUpdate(user('hidden'));
    expect(translator.flushPending()).toEqual([]);
  });
});
