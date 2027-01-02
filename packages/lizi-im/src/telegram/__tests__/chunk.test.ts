import { describe, expect, it } from 'vitest';

import { chunkTelegramSource } from '../chunk.js';
import { markdownToTelegramHtml } from '../markdown.js';

describe('chunkTelegramSource', () => {
  it('keeps a top-level fence intact when its code contains paired indented fences', () => {
    const markdown = [
      '```python',
      'def demo():',
      '    """',
      '    ```bash',
      '    echo "**hi**"',
      '    ```',
      '    """',
      ...Array.from({ length: 200 }, (_, i) => `    value_${i} = "text"`),
      '```',
      '',
      '尾段正文。',
    ].join('\n');
    const chunks = chunkTelegramSource(markdown);
    expectFencedChunks(chunks, 'python', 'value_', '尾段正文。');
    expect(chunks[0]!.startsWith('```python\n')).toBe(true);
  });

  it('keeps a top-level fence intact when its code contains a single indented fence line', () => {
    const markdown = [
      '```ts',
      'const sample = `',
      '    ```json',
      ...Array.from({ length: 200 }, (_, i) => `const v${i} = "**v${i}**";`),
      '```',
      '',
      '尾段正文。',
    ].join('\n');
    const chunks = chunkTelegramSource(markdown);
    expectFencedChunks(chunks, 'ts', 'const v', '尾段正文。');
    expect(chunks[0]!.startsWith('```ts\n')).toBe(true);
  });

  it('reopens a fence indented four spaces at the top level in continuation chunks', () => {
    const markdown = [
      '10. 运行下面的脚本：',
      '',
      '    ```ts',
      ...Array.from({ length: 130 }, (_, i) => `    const **value${i}** = "text";`),
      '    ```',
      '',
      '11. 完成后查看输出。',
    ].join('\n');
    const chunks = chunkTelegramSource(markdown);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]!.startsWith('10. 运行下面的脚本：\n\n    ```ts\n')).toBe(true);
    expectFencedChunks(chunks.slice(1), 'ts', 'const **value', '11. 完成后查看输出。');
    for (const chunk of chunks.slice(1)) {
      expect(chunk.startsWith('```ts\n')).toBe(true);
      const { html } = markdownToTelegramHtml(chunk);
      expect(html).toContain('<pre><code class="language-ts">');
      expect(html).not.toContain('```');
    }
  });

  it('closes fences when opening and closing indentation differ within CommonMark limits', () => {
    for (const [openIndent, closeIndent] of [['', '  '], ['  ', '   '], ['\t', '  ']] as const) {
      const markdown = [
        `${openIndent}\`\`\`ts`,
        'const x = 1;',
        `${closeIndent}\`\`\``,
        '',
        ...Array.from({ length: 400 }, (_, i) => `普通正文段落第 ${i} 行`),
      ].join('\n');
      const chunks = chunkTelegramSource(markdown);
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
      ...Array.from({ length: 120 }, (_, i) => `    const line${i} = "still inside fence with enough length";`),
      '    ```',
    ].join('\n');
    const chunks = chunkTelegramSource(markdown);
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
      ...Array.from({ length: 400 }, (_, i) => `普通正文段落第 ${i} 行`),
    ].join('\n');
    const chunks = chunkTelegramSource(markdown);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(1)) {
      expect(chunk.startsWith('```')).toBe(false);
    }
  });

  it('follows CommonMark container rules across thematic breaks and tables after lists', () => {
    const afterTable = [
      '1. 列表项',
      '',
      '| A | B |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '  ```ts',
      '    ```',
      ...Array.from({ length: 120 }, (_, i) => `  const line${i} = "still inside fence with enough length";`),
      '  ```',
    ].join('\n');
    const tableChunks = chunkTelegramSource(afterTable);
    expect(tableChunks.length).toBeGreaterThan(1);
    for (const chunk of tableChunks.slice(1)) {
      expect(chunk.startsWith('  ```ts\n')).toBe(true);
    }

    const afterThematicBreak = [
      '- - -',
      '  ```ts',
      '    ```',
      ...Array.from({ length: 120 }, (_, i) => `  const item${i} = "still inside fence with enough length";`),
      '  ```',
    ].join('\n');
    const breakChunks = chunkTelegramSource(afterThematicBreak);
    expect(breakChunks.length).toBeGreaterThan(1);
    for (const chunk of breakChunks.slice(1)) {
      expect(chunk.startsWith('  ```ts\n')).toBe(true);
    }
  });

  it('keeps four-space root and unclosed list fences aligned with Telegram rendering', () => {
    const fourSpaceAtRoot = [
      '    ```ts',
      ...Array.from({ length: 130 }, (_, i) => `    const **value${i}** = "root-indented-code";`),
      '    ```',
      '',
      '尾段正文。',
    ].join('\n');
    const rootChunks = chunkTelegramSource(fourSpaceAtRoot);
    expect(rootChunks.length).toBeGreaterThan(1);
    expectFencedChunks(rootChunks.slice(1), 'ts', 'const **value', '尾段正文。');
    for (const chunk of rootChunks.slice(1)) {
      const { html } = markdownToTelegramHtml(chunk);
      expect(html).toContain('<pre><code class="language-ts">');
      expect(html).not.toContain('<b>value');
    }

    const unclosedListWithUnindentedCode = [
      '- example',
      '  ```ts',
      ...Array.from({ length: 130 }, (_, i) => `const **value${i}** = "unindented-code-line";`),
    ].join('\n');
    const unclosedChunks = chunkTelegramSource(unclosedListWithUnindentedCode);
    expect(unclosedChunks.length).toBeGreaterThan(1);
    for (const chunk of unclosedChunks.slice(1)) {
      expect(chunk.startsWith('  ```ts\n')).toBe(true);
      const { html } = markdownToTelegramHtml(chunk);
      expect(html).toContain('<pre><code class="language-ts">');
      expect(html).not.toContain('<b>value');
    }

    const misalignedPlainClose = [
      '- item',
      '  ```ts',
      '  const a = 1;',
      '```',
      ...Array.from({ length: 300 }, (_, i) => `普通正文段落第 ${i} 行`),
    ].join('\n');
    const plainCloseChunks = chunkTelegramSource(misalignedPlainClose);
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
