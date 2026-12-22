import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/lib/makerChatStore';
import { speechChunks, speechText, voiceTaskFailure, VoiceReplyTracker } from '../VoiceReplyTracker';
import { Pcm16Decoder } from '../PcmSpeechPlayer';

const message = (clientId: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}) =>
  ({ clientId, role, content: 'Hello', ...extra }) as ChatMessage;

it('projects only terminal foreground failures with their input owner', () => {
  type State = Parameters<typeof voiceTaskFailure>[0];
  const state: State = {
    messages: [message('mine', 'user'), message('other', 'user')],
    agentStatus: { isRunning: false } as State['agentStatus'],
    isStreaming: false,
    error: 'failed',
    inputRecovery: {
      kind: 'active-turn',
      item: { clientId: 'mine' } as Extract<NonNullable<State['inputRecovery']>, { kind: 'active-turn' }>['item'],
    },
    usageLimitWait: null,
    turnStoppedByUser: false,
    lastStopWasSideTask: false,
  };
  expect(voiceTaskFailure(state)).toEqual({ clientId: 'mine', reason: 'error' });
  expect(voiceTaskFailure({ ...state, error: null })).toBeNull();
  expect(voiceTaskFailure({ ...state, inputRecovery: { kind: 'queue-head', clientId: 'queued' } })).toBeNull();
  expect(voiceTaskFailure({ ...state, agentStatus: { ...state.agentStatus, isRunning: true } })).toBeNull();
  expect(voiceTaskFailure({ ...state, isStreaming: true })).toBeNull();
  expect(voiceTaskFailure({ ...state, usageLimitWait: { resumeAt: 123 } })).toBeNull();
  expect(voiceTaskFailure({ ...state, lastStopWasSideTask: true })).toBeNull();
  expect(voiceTaskFailure({ ...state, error: null, inputRecovery: null, turnStoppedByUser: true }))
    .toEqual({ clientId: 'other', reason: 'cancelled' });
});

describe('voice reply correlation', () => {
  it('excludes history, commentary, tool/subagent/group replies and failed turns', () => {
    const tracker = new VoiceReplyTracker();
    expect(tracker.take([message('old', 'assistant', { turnCompleted: true })])).toBeNull();
    tracker.expect('mine');
    const messages = [
      message('mine', 'user'),
      message('progress', 'assistant', { assistantPhase: 'commentary', turnCompleted: true }),
      message('child', 'assistant', { parentToolUseId: 'tool', turnCompleted: true }),
      message('group', 'assistant', { explicitDelivery: true, turnCompleted: true }),
      message('failed', 'assistant', { turnCompleted: false }),
    ];
    expect(tracker.take(messages)).toBeNull();
    messages.push(message('answer', 'assistant', { content: '**Done**', turnCompleted: true }));
    expect(tracker.take(messages)).toEqual({ id: 'answer', text: 'Done', complete: true });
    expect(tracker.take(messages)).toBeNull();
  });
  it.each([false, true])('keeps completed ranges with sentence playback %s', (bySentence) => {
    const tracker = new VoiceReplyTracker();
    tracker.expect('mine');
    const content = [
      '~~原计划~~ **3~5 天**，[9:00~11:30](https://example.test)。',
      '~删除~ 1~2~3，5~结束，~6。',
      '```\n99~100\n```',
    ].join('\n');
    const messages = [
      message('mine', 'user'),
      message('answer', 'assistant', { content, turnCompleted: true }),
    ];
    expect(tracker.take(messages, bySentence)?.text).toBe(
      '原计划 3~5 天，9:00~11:30。 删除 1~2~3，5结束，6。',
    );
  });
  function startSentencePlayback() {
    const tracker = new VoiceReplyTracker();
    tracker.expect('mine');
    return (content: string, complete = false) =>
      tracker.take(
        [
          message('mine', 'user'),
          message('answer', 'assistant', {
            content,
            assistantPhase: 'final_answer',
            isStreaming: !complete,
            turnCompleted: complete,
          }),
        ],
        true,
      );
  }

  it.each([
    ['https://例子。', '测试/path'],
    ['https://example.org。', '测试/path'],
    ['https://例子。很长的域名', '/path'],
    ['https://example.org?', 'page=2'],
    ['https://example.org/a!', 'b'],
  ])('keeps speaking when a bare URL continues after %s', (start, tail) => {
    const take = startSentencePlayback();
    const prefix = '先看这里。打开 ' + start;
    expect(take(prefix)?.text).toBe('先看这里。');
    expect(take(prefix + tail)).toBeNull();
    expect(take(prefix + tail + ' 然后继续。')?.text).toBe('打开 然后继续。');
    expect(take(prefix + tail + ' 然后继续。完成', true)?.text).toBe('完成');
  });
  it('keeps a split numeric range when emitting a sentence and the final tail', () => {
    const take = startSentencePlayback();
    expect(take('9:00~')).toBeNull();
    expect(take('9:00~11:30 开会。14:00~')?.text).toBe('9:00~11:30 开会。');
    expect(take('9:00~11:30 开会。14:00~16:00 培训', true)?.text).toBe('14:00~16:00 培训');
  });
  it('waits for a queued input and abandons speech ownership when another input takes over', () => {
    const tracker = new VoiceReplyTracker();
    tracker.expect('queued');
    expect(tracker.take([message('old', 'assistant', { turnCompleted: true })])).toBeNull();
    expect(
      tracker.take([
        message('queued', 'user'),
        message('other', 'user'),
        message('answer', 'assistant', { turnCompleted: true }),
      ]),
    ).toBeNull();
  });
  it('waits for an outgoing reply hook to finish before reading its final text', () => {
    const tracker = new VoiceReplyTracker();
    tracker.expect('mine');
    const messages = [
      message('mine', 'user'),
      message('reply', 'assistant', { turnCompleted: true, ghostReplyPending: true }),
    ];
    expect(tracker.take(messages)).toBeNull();
    messages[1].ghostReplyPending = false;
    expect(tracker.take(messages)?.id).toBe('reply');
  });
});

it('reads prose and link labels without executing markup or speaking code/image URLs', () => {
  expect(
    speechText(
      '## **Hello**\n[world](https://example.test) ![image](https://image.test)\n```js\nsecretCode()\n```',
    ),
  ).toBe('Hello world');
});

it('chunks the whole reply without splitting surrogate pairs or silently truncating it', () => {
  const text = '🙂'.repeat(4000);
  const chunks = speechChunks(text);
  expect(chunks.join('')).toBe(text);
  expect(chunks.every((part) => part.length <= 3500 && !/^[\uDC00-\uDFFF]/.test(part))).toBe(true);
});

it('decodes signed PCM across odd byte boundaries and refuses a truncated last sample', () => {
  const decoder = new Pcm16Decoder();
  expect([...decoder.decode(new Uint8Array([0]).buffer)]).toEqual([]);
  expect([...decoder.decode(new Uint8Array([128, 255, 127, 0]).buffer)]).toEqual([
    -1,
    32767 / 32768,
  ]);
  expect(() => decoder.finish()).toThrow('Incomplete');
  expect([...decoder.decode(new Uint8Array([0]).buffer)]).toEqual([0]);
  expect(() => decoder.finish()).not.toThrow();
});

it('keeps adjacent Chinese instructions when suppressing bare URLs in a full reply', () => {
  expect(speechText('请查看 https://example.org/test。然后点确定。')).toBe('请查看 。然后点确定。');
  expect(speechText('打开 https://example.org/教程，下一步。')).toBe('打开 ，下一步。');
  expect(speechText('https://a.test/一。https://b.test/二。完成。')).toBe('。。完成。');
});
