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

  it('keeps a top-level fence intact when its code contains paired indented fences', () => {
    const markdown = [
      '```python',
      'def demo():',
      '    """',
      '    ```bash',
      '    echo "**hi**"',
      '    ```',
      '    """',
      ...Array.from({ length: 130 }, (_, i) => `    value_${i} = "text"`),
      '```',
      '',
      '尾段正文。',
    ].join('\n');
    const chunks = chunkDiscordText(markdown);
    expectFencedChunks(chunks, 'python', 'value_', '尾段正文。');
    expect(chunks[0]!.startsWith('```python\n')).toBe(true);
  });

  it('keeps a top-level fence intact when its code contains a single indented fence line', () => {
    const markdown = [
      '```ts',
      'const sample = `',
      '    ```json',
      ...Array.from({ length: 130 }, (_, i) => `const v${i} = "**v${i}**";`),
      '```',
      '',
      '尾段正文。',
    ].join('\n');
    const chunks = chunkDiscordText(markdown);
    expectFencedChunks(chunks, 'ts', 'const v', '尾段正文。');
    expect(chunks[0]!.startsWith('```ts\n')).toBe(true);
  });

  it('reopens a fence indented four spaces at the top level in continuation chunks', () => {
    const markdown = [
      '10. 运行下面的脚本：',
      '',
      '    ```ts',
      ...Array.from({ length: 150 }, (_, i) => `    const **value${i}** = "text";`),
      '    ```',
      '',
      '11. 完成后查看输出。',
    ].join('\n');
    const chunks = chunkDiscordText(markdown);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]!.startsWith('10. 运行下面的脚本：\n\n    ```ts\n')).toBe(true);
    expect(chunks[0]!.endsWith('\n    ```')).toBe(true);
    expectFencedChunks(chunks.slice(1), 'ts', 'const **value', '11. 完成后查看输出。');
    for (const chunk of chunks.slice(1)) expect(chunk.startsWith('```ts\n')).toBe(true);
  });

  it('closes fences when opening and closing indentation differ within CommonMark limits', () => {
    for (const [openIndent, closeIndent] of [['', '  '], ['  ', '   '], ['\t', '  ']] as const) {
      const markdown = [
        `${openIndent}\`\`\`ts`,
        'const x = 1;',
        `${closeIndent}\`\`\``,
        '',
        ...Array.from({ length: 120 }, (_, i) => `普通正文段落第 ${i} 行`),
      ].join('\n');
      const chunks = chunkDiscordText(markdown, 800);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks.slice(1)) {
        expect(chunk.startsWith('```')).toBe(false);
      }
    }
  });

  it('does not treat a nested fence indented four spaces inside a list code block as a closing fence', () => {
    const markdown = [
      '1. 示例：',
      '    ```md',
      '       ```',
      ...Array.from({ length: 40 }, (_, i) => `    const line${i} = "still inside fence";`),
      '    ```',
    ].join('\n');
    const chunks = chunkDiscordText(markdown, 800);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(1)) {
      expect(chunk.startsWith('```md\n')).toBe(true);
    }
  });

  it('closes a list code block when the closer is deeper than the opener within CommonMark container limits', () => {
    const markdown = [
      '10. 示例：',
      '',
      '    ```ts',
      '    const x = 1;',
      '       ```',
      '',
      ...Array.from({ length: 120 }, (_, i) => `普通正文段落第 ${i} 行`),
    ].join('\n');
    const chunks = chunkDiscordText(markdown, 800);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(1)) {
      expect(chunk.startsWith('```')).toBe(false);
    }
  });

  it('follows CommonMark container rules across thematic breaks, non-1 ordered lines, and lazy list continuations', () => {
    const afterThematicBreak = [
      '* * *',
      '  ```ts',
      '    ```',
      ...Array.from({ length: 40 }, (_, i) => `  const line${i} = "still inside fence";`),
      '  ```',
    ].join('\n');
    const thematicChunks = chunkDiscordText(afterThematicBreak, 800);
    expect(thematicChunks.length).toBeGreaterThan(1);
    for (const chunk of thematicChunks.slice(1)) {
      expect(chunk.startsWith('  ```ts\n')).toBe(true);
    }

    const afterOrderedInPara = [
      'intro paragraph',
      '2. not a list',
      '  ```ts',
      '    ```',
      ...Array.from({ length: 40 }, (_, i) => `  const item${i} = "still inside fence";`),
      '  ```',
    ].join('\n');
    const orderedChunks = chunkDiscordText(afterOrderedInPara, 800);
    expect(orderedChunks.length).toBeGreaterThan(1);
    for (const chunk of orderedChunks.slice(1)) {
      expect(chunk.startsWith('  ```ts\n')).toBe(true);
    }

    const lazyContinuation = [
      '1. first line',
      'lazy continuation',
      '    ```ts',
      '    const x = 1;',
      '      ```',
      '',
      ...Array.from({ length: 120 }, (_, i) => `普通正文段落第 ${i} 行`),
    ].join('\n');
    const lazyChunks = chunkDiscordText(lazyContinuation, 800);
    expect(lazyChunks.length).toBeGreaterThan(1);
    for (const chunk of lazyChunks.slice(1)) {
      expect(chunk.startsWith('```')).toBe(false);
    }
  });

  it('tracks deeply indented root fences and closes implicitly ended list fences', () => {
    const fourSpaceAtRoot = [
      '    ```ts',
      ...Array.from({ length: 40 }, (_, i) => `    const **value${i}** = "root-indented-code";`),
      '    ```',
      '',
      '尾段正文。',
    ].join('\n');
    const rootChunks = chunkDiscordText(fourSpaceAtRoot, 800);
    expect(rootChunks.length).toBeGreaterThan(1);
    expectFencedChunks(rootChunks.slice(1), 'ts', 'const **value', '尾段正文。');

    const implicitEndedByProse = [
      '- item',
      '  ```ts',
      ...Array.from({ length: 30 }, (_, i) => `  const item${i} = "unclosed-in-list";`),
      'plain prose after list ends',
      ...Array.from({ length: 40 }, (_, i) => `普通正文段落第 ${i} 行，应该在代码块外`),
    ].join('\n');
    const implicitChunks = chunkDiscordText(implicitEndedByProse, 800);
    expect(implicitChunks.length).toBeGreaterThan(2);
    expect(implicitChunks[1]!.startsWith('  ```ts\n')).toBe(true);
    expect(implicitChunks[1]!).toContain('  ```\nplain prose after list ends');
    expect(implicitChunks[implicitChunks.length - 1]!.startsWith('```')).toBe(false);
    expect(implicitChunks[implicitChunks.length - 1]!.startsWith('  ```')).toBe(false);

    const misalignedPlainClose = [
      '- item',
      '  ```ts',
      '  const a = 1;',
      '```',
      ...Array.from({ length: 80 }, (_, i) => `普通正文段落第 ${i} 行`),
    ].join('\n');
    const plainCloseChunks = chunkDiscordText(misalignedPlainClose, 800);
    expect(plainCloseChunks.length).toBeGreaterThan(1);
    for (const chunk of plainCloseChunks.slice(1)) {
      expect(chunk.startsWith('```')).toBe(false);
      expect(chunk.startsWith('  ```')).toBe(false);
    }
  });
});

function expectFencedChunks(
  chunks: string[],
  lang: string,
  codeMarker: string,
  proseMarker: string,
): void {
  expect(chunks.length).toBeGreaterThan(0);
  for (const chunk of chunks) {
    let inCode = false;
    for (const line of chunk.split('\n')) {
      if (line === `\`\`\`${lang}`) {
        expect(inCode, `fence opened while already open:\n${chunk}`).toBe(false);
        inCode = true;
      } else if (line === '```') {
        expect(inCode, `fence closed while not open:\n${chunk}`).toBe(true);
        inCode = false;
      } else if (line.includes(codeMarker)) {
        expect(inCode, `code rendered outside a fence:\n${chunk}`).toBe(true);
      } else if (line.includes(proseMarker)) {
        expect(inCode, `prose rendered inside a fence:\n${chunk}`).toBe(false);
      }
    }
    expect(inCode, `chunk ends with an unclosed fence:\n${chunk}`).toBe(false);
  }
}

const FENCE_LINE = /^```[^`\n]*$/;
const chunkWord = fc.constantFrom('word', 'longerword', '代码', '🙂', 'x', 'é', 'ab🚀cd');
const chunkLine = fc.array(chunkWord, { minLength: 0, maxLength: 12 }).map((ws) => ws.join(' '));
const chunkDoc = fc
  .array(
    fc.oneof(
      chunkLine,
      fc.array(chunkLine, { minLength: 1, maxLength: 6 }).map((ls) => ['```ts', ...ls, '```'].join('\n')),
      fc.array(chunkLine, { minLength: 1, maxLength: 6 }).map((ls) => ['```', ...ls].join('\n')),
    ),
    { minLength: 1, maxLength: 10 },
  )
  .map((parts) => parts.join('\n'));
const visible = (s: string) =>
  s
    .split('\n')
    .filter((l) => !FENCE_LINE.test(l))
    .join('');

describe('properties from fix history (chunkDiscordText)', () => {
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
