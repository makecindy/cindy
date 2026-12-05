import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { chunkDiscordFinalText, chunkDiscordText, MAX_MESSAGE_LEN, SPLIT_THRESHOLD } from '../chunk.js';

describe('chunkDiscordText', () => {
  it('exports Discord message size constants', () => {
    expect(MAX_MESSAGE_LEN).toBe(2000);
    expect(SPLIT_THRESHOLD).toBe(1900);
  });

  it('keeps text within the limit as a single chunk', () => {
    expect(chunkDiscordText('short text')).toEqual(['short text']);
  });

  it('prefers paragraph boundaries for long text', () => {
    const first = 'A'.repeat(30);
    const second = 'B'.repeat(30);
    const third = 'C'.repeat(30);
    const chunks = chunkDiscordText([first, '', second, '', third].join('\n'), 70);

    expect(chunks).toEqual([[first, '', second, '', ''].join('\n'), third]);
    expect(chunks.every((chunk) => chunk.length <= 70)).toBe(true);
  });

  it('closes and reopens code fences when splitting inside a code block', () => {
    const text = ['```ts', 'x'.repeat(3000), '```'].join('\n');
    const chunks = chunkDiscordText(text);

    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => chunk.length <= MAX_MESSAGE_LEN)).toBe(true);
    expect(chunks[0].startsWith('```ts\n')).toBe(true);
    expect(chunks[0].endsWith('\n```')).toBe(true);
    expect(chunks[1].startsWith('```ts\n')).toBe(true);
    expect(chunks[1].endsWith('\n```')).toBe(true);
  });

  it('closes an unterminated code fence in the final chunk', () => {
    const chunks = chunkDiscordText(`\`\`\`ts\n${'x'.repeat(25)}`, 20);

    // 源码末尾仍在代码块内时，出站的最后一段也必须闭合，不能把未闭合围栏交给客户端渲染。
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 20)).toBe(true);
    expect(chunks[0].startsWith('```ts\n')).toBe(true);
    expect(chunks.at(-1)?.endsWith('\n```')).toBe(true);
  });

  it('hard-splits a single line over the limit', () => {
    const chunks = chunkDiscordText('x'.repeat(25), 10);

    expect(chunks).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
    expect(chunks.every((chunk) => chunk.length <= 10)).toBe(true);
  });

  it('keeps words and emoji intact when a long line must be split', () => {
    const words = 'bottomPadding value '.repeat(20);
    const chunks = chunkDiscordText(words, 30);
    expect(chunks.join('')).toBe(words);
    expect(chunks.slice(0, -1).every((chunk) => /\s$/.test(chunk))).toBe(true);
    const emoji = chunkDiscordText('🙂'.repeat(30), 11);
    expect(emoji.join('')).toBe('🙂'.repeat(30));
    expect(
      emoji.every(
        (chunk) => chunk.length <= 11 && !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk),
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Properties from fix history
//
// 测试价值
// - 生产入口与可观察结果：chunkDiscordText / chunkDiscordFinalText（Discord 出站分条；Telegram 的
//   chunkTelegramSource 与企业微信 chunkWecomMarkdown 复用同一分条器）。用户看到的就是这些分条。
// - Bug／规则依据：598e36e2925（#5549 长行硬切把单词与 emoji 代理对切开）、9d5517de3d5（源码以未闭合
//   代码块结尾时最后一段没闭合围栏）、ad739e06c74（分条里有空白段时终稿被整条丢弃）。
// - 现有覆盖缺口：上面的样例各固定一个输入；这里对任意「段落 × 长单词行 × emoji × 代码块（可未闭合）
//   × 限长」断言：每段 ≤ limit、不切开代理对、内容不丢不改序、多段时每段围栏配平、可切在空白时
//   不切开单词、非空终稿至少送出一段且没有空白段。
// - 最小失败输入（revert 验证得到）：见各 it 上方注释。
// - tier：unit；纯函数，固定 seed。
// - 实测耗时：整文件定向运行 < 1s。
// ---------------------------------------------------------------------------

const FENCE_LINE = /^```[^`\n]*$/;
const chunkWord = fc.constantFrom('word', 'longerword', '代码', '🙂', 'x', 'é', 'ab🚀cd');
const chunkLine = fc.array(chunkWord, { minLength: 0, maxLength: 12 }).map((ws) => ws.join(' '));
const chunkDoc = fc
  .array(
    fc.oneof(
      chunkLine,
      fc.array(chunkLine, { minLength: 1, maxLength: 6 }).map((ls) => ['```ts', ...ls, '```'].join('\n')),
      fc.array(chunkLine, { minLength: 1, maxLength: 6 }).map((ls) => ['```', ...ls].join('\n')), // may stay open
    ),
    { minLength: 1, maxLength: 10 },
  )
  .map((parts) => parts.join('\n'));
/** What a reader sees, ignoring the fence lines the splitter adds/reopens and the line breaks it may add. */
const visible = (s: string) =>
  s
    .split('\n')
    .filter((l) => !FENCE_LINE.test(l))
    .join('');

describe('properties from fix history (chunkDiscordText)', () => {
  // Revert of 598e36e2925 → fails: emoji surrogate pair split at the hard cut ("🙂…" with limit 20).
  // Revert of 9d5517de3d5 → fails: last chunk of a doc ending inside "```" has an odd fence count.
  it('chunks fit, keep surrogate pairs and content, and close every fence they open', () => {
    fc.assert(
      fc.property(chunkDoc, fc.integer({ min: 20, max: 120 }), (text, limit) => {
        const chunks = chunkDiscordText(text, limit);
        for (const chunk of chunks) {
          expect(chunk.length).toBeLessThanOrEqual(limit);
          expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk)).toBe(false);
        }
        expect(visible(chunks.join('\n'))).toBe(visible(text));
        if (chunks.length > 1) {
          for (const chunk of chunks) {
            expect(chunk.split('\n').filter((l) => FENCE_LINE.test(l)).length % 2).toBe(0);
          }
        }
      }),
      { seed: 0x5549, numRuns: 400 },
    );
  });

  // Law: outside code, when a line must be split and has spaces, the cut lands after whitespace —
  // a word (made of non-space characters) is never broken across messages.
  // Revert of 598e36e2925 → fails ("longerword" split at the limit).
  it('never breaks a word when the overlong line has whitespace to cut at', () => {
    const shortWord = fc.constantFrom('word', 'longerword', '代码', '🙂', 'ab🚀cd');
    fc.assert(
      fc.property(fc.array(shortWord, { minLength: 1, maxLength: 60 }), fc.integer({ min: 24, max: 80 }), (words, limit) => {
        const text = words.join(' ');
        const chunks = chunkDiscordText(text, limit);
        expect(chunks.join('')).toBe(text);
        for (const chunk of chunks.slice(0, -1)) expect(/\s$/.test(chunk)).toBe(true);
      }),
      { seed: 0x2000, numRuns: 300 },
    );
  });

  // Law: a final answer with any visible text is delivered (≥ 1 message) and no message is blank.
  // Revert of ad739e06c74 → not runnable as-is (chunkDiscordFinalText did not exist; the old
  // caller sent chunkDiscordText output including blank chunks, which Discord rejects).
  it('chunkDiscordFinalText delivers non-blank answers in non-blank messages only', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(chunkLine, fc.constantFrom('', ' ', '\n', '   \n')), { minLength: 1, maxLength: 400 }).map((ls) => ls.join('\n')),
        (text) => {
          const chunks = chunkDiscordFinalText(text);
          expect(chunks.length > 0).toBe(text.trim().length > 0);
          for (const chunk of chunks) expect(chunk.trim().length).toBeGreaterThan(0);
        },
      ),
      { seed: 0x739e, numRuns: 200 },
    );
  });
});
