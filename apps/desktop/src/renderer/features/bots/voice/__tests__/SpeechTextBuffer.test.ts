import { expect, it } from 'vitest';
import { completeSpeechPrefix, streamingSpeechText } from '@/../shared/speechTextBuffer';

it('never reads an unfinished fenced code block, including nested Markdown blocks', () => {
  expect(streamingSpeechText('说明。\n```js\nsecret();\n', false)).toBe('说明。');
  expect(streamingSpeechText('说明。\n```js\nsecret();\n```\n结论。', true)).toBe('说明。 结论。');
  expect(streamingSpeechText('> ```js\n> secret();\n', false)).toBe('');
});

it.each(['[a sentence.', '[label](https://private.test', '`unfinished code.', '<unfinished'])(
  'holds unfinished inline syntax: %s',
  (tail) => {
    expect(streamingSpeechText(`First sentence. ${tail}`, false)).toBe('First sentence.');
  },
);

it('keeps readable link text, omits images and supports emphasis across snapshots', () => {
  expect(streamingSpeechText('**你好。', false)).toBe('你好。');
  expect(
    streamingSpeechText(
      '**你好。** [世界](https://example.test)。 ![图](https://private.test)',
      true,
    ),
  ).toBe('你好。 世界。');
});

it('finds CJK sentence ends, handles English decimals and holds an unfinished tail', () => {
  expect(completeSpeechPrefix('你好。再见！剩余')).toBe('你好。再见！');
  expect(completeSpeechPrefix('Version 3.14 is ready. Next')).toBe('Version 3.14 is ready.');
  expect(completeSpeechPrefix('Ask Dr. Smith')).toBe('');
  expect(completeSpeechPrefix('Incomplete')).toBe('');
});

it('bounds a long unfinished sentence at a word boundary', () => {
  const text = 'word '.repeat(150);
  const prefix = completeSpeechPrefix(text);
  expect(prefix.length).toBeLessThanOrEqual(500);
  expect(prefix.endsWith('word')).toBe(true);
  expect(text.startsWith(prefix)).toBe(true);
});

it.each([false, true])('keeps prose after bare links during speech (complete: %s)', complete => {
  expect(streamingSpeechText('请查看 https://example.org/test。然后点确定。', complete))
    .toBe('请查看 。然后点确定。');
  expect(streamingSpeechText('打开 https://example.org/教程，下一步。', complete)).toBe('打开 ，下一步。');
  expect(streamingSpeechText('[文档](https://example.org/教程)。继续。', complete)).toBe('文档。继续。');
  expect(streamingSpeechText('https://example.org/a_(b)?x=1&y=2。处理完成。', complete)).toBe('。处理完成。');
  expect(streamingSpeechText('https://a.test/一。https://b.test/二。完成。', complete)).toBe('。。完成。');
});

it('releases a bare URL terminator at whitespace or completion and keeps stable path boundaries', () => {
  expect(streamingSpeechText('打开 https://例子。', false)).toBe('打开');
  expect(streamingSpeechText('打开 https://例子。 ', false)).toBe('打开 。');
  expect(streamingSpeechText('打开 https://例子。', true)).toBe('打开 。');
  expect(streamingSpeechText('打开 https://a.test/path。', false)).toBe('打开 。');
  expect(streamingSpeechText('打开 https://a.test? 下一步。', false)).toBe('打开 ? 下一步。');
});
