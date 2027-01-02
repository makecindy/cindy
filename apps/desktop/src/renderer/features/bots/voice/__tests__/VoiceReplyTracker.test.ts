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
    ['https://例子.测试/hello(world!', ')'],
    ['https://example.org/a!(world!', ')'],
  ])('keeps speaking when a bare URL continues after %s', (start, tail) => {
    const take = startSentencePlayback();
    const prefix = '先看这里。打开 ' + start;
    expect(take(prefix)?.text).toBe('先看这里。');
    expect(take(prefix + tail)).toBeNull();
    expect(take(prefix + tail + ' 然后继续。')?.text).toBe('打开 然后继续。');
    expect(take(prefix + tail + ' 然后继续。完成', true)?.text).toBe('完成');
  });
  it.each([
    ['[r]: https://example.org/path', '?', 'page=2'],
    ['[r]:\n  https://example.org/path', '!', 'more'],
    ['> [r]: https://例子', '。', '测试/path'],
  ])('preserves spoken reference labels while the destination grows: %s', (definition, boundary, tail) => {
    const take = startSentencePlayback();
    const prefix = '[文档][r]。继续。\n\n' + definition;
    expect(take(prefix)?.text).toBe('文档。继续。');
    expect(take(prefix + boundary)).toBeNull();
    const extended = prefix + boundary + tail;
    expect(take(extended)).toBeNull();
    expect(take(extended + '\n\n下一句。')?.text).toBe('下一句。');
    expect(take(extended + '\n\n下一句。结束', true)).toEqual({ id: 'answer', text: '结束', complete: true });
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

it('keeps both sides of comparisons when stripping inline HTML for read-aloud', () => {
  expect(speechText('当 x < 10 且 y > 20 时，执行<b>下一步</b>。')).toBe('当 x < 10 且 y > 20 时，执行下一步。');
  expect(speechText('`x < 10 && y > 2`')).toBe('x < 10 && y > 2');
  expect(speechText('before <https://example.org> <me@example.org> after')).toBe('before after');
  expect(speechText('a<b && c>d')).toBe('a<b && c>d');
  expect(speechText('x<br />y<!-- hidden --><span title="a > b">z</span>')).toBe('xyz');
});

it('keeps angle brackets in code spans while stripping markup around them', () => {
  expect(speechText('<b>Check</b> `min<score>max` and `Set<Key>` <i>now</i>')).toBe(
    'Check min<score>max and Set<Key> now',
  );
  expect(speechText('``a`b<item>c`` <span>after</span>')).toBe('ab<item>c after');
  expect(speechText('unclosed ` <b>keep</b>')).toBe('unclosed keep');
  expect(speechText('\\`<b>keep</b>\\`')).toBe('\\keep\\');
});

it('keeps code spans within Markdown blocks when removing markup for speech', () => {
  expect(speechText('Alpha `note\n \t\n<!-- draft -->\n\nend` omega')).toBe('Alpha note end omega');
  expect(speechText('# `Title\n<b>Details</b>`')).toBe('Title Details');
  expect(speechText('- `Done\n- <i>Next</i>`')).toBe('Done Next');
  expect(speechText('See `left\nbox<Key>` here')).toBe('See left box<Key> here');
  expect(speechText('`alpha\n\n`box<Key>`')).toBe('alpha box<Key>');
});

it('protects only real Markdown code spans when identical text occurs in an HTML block', () => {
  const sample = '`<!-- example -->`';
  expect(speechText('<section>\n' + sample + '\n</section>')).toBe('');
  expect(speechText('<section>\n' + sample + '\n</section>\n\nRead ' + sample)).toBe('Read <!-- example -->');
  expect(speechText('> First `left\n> Box<Key>`')).toBe('First left Box<Key>');
});

it('uses the original block boundaries when a Markdown image or empty link disappears', () => {
  const marker = '`<!-- example -->`';
  for (const line of ['![chart](local)', '[](details)', '[ ](details)']) {
    const section = ['<section>', line, marker, '</section>'].join('\n');
    expect(speechText(section)).toBe('');
    expect(speechText(section + '\n\nVisible ' + marker)).toBe('Visible <!-- example -->');
  }
  expect(speechText('[see `Map<Key>`](details) ![chart](local)')).toBe('see Map<Key>');
});

it.each(['~~~', '```', '~~~~', '````'])('keeps prose between separate %s examples with incomplete HTML', fence => {
  const example = (body: string) => [fence + 'text', body, fence].join('\n');
  const opening = example('<!-- start');
  const closing = example('finish -->');
  expect(speechText([opening, 'Middle paragraph', closing].join('\n'))).toBe('Middle paragraph');
  expect(speechText([opening, 'Use `Set<Key>` here.', closing, '<!-- private -->'].join('\n'))).toBe('Use Set<Key> here.');
});

it('isolates link metadata while reading formatted labels and surrounding prose', () => {
  expect(speechText('[前言](intro "x<!--") 保留这一句。[结语](final "y-->")')).toBe('前言 保留这一句。结语');
  const left = "[**Index**](guide(one) 'note <!--')";
  const right = '[`Row<Id>` and <i>name</i>](index "end -->")';
  expect(speechText(left + ' through <!-- hidden --> to ' + right)).toBe('Index through to Row<Id> and name');
  expect(speechText(left + ' through to ' + right)).toBe('Index through to Row<Id> and name');
  expect(speechText('[![pin](icon) Find](help "x<!--") <b>here</b> [now](doc "y-->")')).toBe('Find here now');
});

it('does not pair fragments from image titles or link destinations across visible words', () => {
  expect(speechText('![first](one "x<!--") 继续阅读 ![last](two "y-->")')).toBe('继续阅读');
  expect(speechText('[north](map<!--) via [south](map-->)')).toBe('north via south');
  expect(speechText('[](page "x<!--") `Key<T>` [end](page "x-->")')).toBe('Key<T> end');
});

it('keeps reference labels without reading their definitions or image descriptions', () => {
  const source = [
    '[Read][doc] ![diagram][fig] <b>next</b>',
    '[doc]: notes "a<!--"',
    'Visible',
    '[fig]: chart "b-->"',
  ];
  expect(speechText(source.join('\n\n'))).toBe('Read next Visible');
});

it('reads prose and link labels without executing markup or speaking code/image URLs', () => {
  expect(speechText('Start ```omitted``` <b>end</b>')).toBe('Start end');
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
