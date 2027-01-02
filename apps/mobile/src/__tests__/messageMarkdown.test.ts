import { beforeAll, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { sliceRenderedSelection } from '@/session/selectionQuote';
import { PR_WATCH_EXPANDED_BLANK_FIXTURE } from '@/__tests__/fixtures/prWatchExpandedBlank';
import {
  collectMobileMarkdownImages,
  mobileMarkdownListMarkerText,
  mobileMarkdownTableToTsv,
  isMobileMarkdownImageDirectUrl,
  mobileMarkdownImageTitle,
  mobileMarkdownImageUrlForWorkdir,
  mobileMarkdownManagedImagePreviewUrl,
  mobileMarkdownImageAltChipText,
  MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH,
  mobileMarkdownInlineImageSize,
  parseMobileMarkdown,
  svgFenceBlocksAsCode,
  parseMobileMarkdownDocument,
  parseMobileMarkdownIncremental,
  parseMobileMarkdownInlines,
  groupMobileMarkdownSelectableBlocks,
  cachedMobileMarkdownDocument,
  clearMobileMarkdownDocumentCache,
  rememberMobileMarkdownDocument,
} from '@/session/messageMarkdown';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('literal emphasis delimiters', () => {
  it('keeps ordinary stars and underscores as text', () => {
    for (const input of [
      '删除所有 *.log 和 *.tmp 文件',
      '计算 2 * 3 * 4 = 24',
      '_layout.tsx 和 _app.tsx',
      '_layout.tsx、_app.tsx',
      '_README.md、_API', '_focus_suffix', '这是_重点_abc',
      '_ 两侧带空格 _',
    ]) {
      expect(parseMobileMarkdownInlines(input)).toEqual([{ type: 'text', text: input }]);
    }
  });

  it('retains emphasis adjacent to Chinese and literal stars', () => {
    for (const [input, type, text] of [
      ['这是*重点*内容', 'emphasis', '重点'],
      ['这是**重点**内容', 'strong', '重点'],
      ['**注意：**后面的字', 'strong', '注意：'],
      ['这是_重点_内容', 'emphasis', '重点'],
      ['**重点 **后面，**另一处**', 'strong', '另一处'],
      ['*.log 和 *真的重要*', 'emphasis', '真的重要'],
    ]) {
      expect(parseMobileMarkdownInlines(input)).toContainEqual({ type, text });
    }
  });
});

describe('settled Markdown parse cache', () => {
  it('evicts least recently read bodies beyond the source budget', () => {
    clearMobileMarkdownDocumentCache();
    const body = (label: string) => label.padEnd(100_000, '.');
    const parsed = parseMobileMarkdownDocument('cached');
    for (const label of ['a', 'b', 'c', 'd', 'e', 'f']) rememberMobileMarkdownDocument(body(label), parsed);
    expect(cachedMobileMarkdownDocument(body('a'))).toBe(parsed);
    rememberMobileMarkdownDocument(body('g'), parsed);
    expect(cachedMobileMarkdownDocument(body('a'))).toBe(parsed);
    expect(cachedMobileMarkdownDocument(body('b'))).toBeUndefined();
    rememberMobileMarkdownDocument('x'.repeat(130_000), parsed);
    expect(cachedMobileMarkdownDocument('x'.repeat(130_000))).toBeUndefined();
    clearMobileMarkdownDocumentCache();
    expect(cachedMobileMarkdownDocument(body('a'))).toBeUndefined();
  });
});

describe('incremental mobile Markdown parsing', () => {
  it('reuses a completed formatted paragraph prefix without freezing an unfinished tail', () => {
    const prefix = '**字段** 和 `value` '.repeat(80);
    let previous = parseMobileMarkdownIncremental(prefix + '**未完成');
    const next = parseMobileMarkdownIncremental(prefix + '**未完成内容** tail', previous);
    expect(next.blocks).toEqual(parseMobileMarkdownDocument(next.source).blocks);
    expect(next.blocks[0]).toMatchObject({ inlines: parseMobileMarkdownInlines(next.source) });
    expect(next.reusedInlineUtf16Length).toBeGreaterThan(1000);
    const first = previous.blocks[0];
    const last = next.blocks[0];
    if (first.type !== 'paragraph' || last.type !== 'paragraph') throw new Error('paragraph expected');
    expect(last.inlines[0]).toBe(first.inlines[0]);
    for (const tail of [' [link](https://example.com)', ' ![图](https://example.com/a.png)', ' <div>x</div>', ' $x$', '\\(x\\)']) {
      previous = parseMobileMarkdownIncremental(prefix);
      for (let n = 1; n <= tail.length; n++) {
        const value = prefix + tail.slice(0, n);
        previous = parseMobileMarkdownIncremental(value, previous);
        expect(previous.blocks).toEqual(parseMobileMarkdownDocument(value).blocks);
      }
    }
  });
  it('keeps paragraph cache boundaries equivalent to the unsplit inline parser', () => {
    const prefix = '**字段** 和 `value` '.repeat(80);
    for (const tail of ['**pending', '**done** more', '`pending', '`done` more',
      'src/a.ts ', 'https://example.com ', '<!-- hidden --> visible ',
      '**https://example.com** ', '😀文字 ', 'a_b_c ', '\\*escaped* ',
      '[file](src/a.ts:17) ', '$x$ ', '~~strike~~ ']) {
      let result = parseMobileMarkdownIncremental(prefix + tail);
      const snapshot = JSON.stringify(result.blocks);
      const initial = result;
      for (const part of ['x', ' **y** ', '`z`']) {
        result = parseMobileMarkdownIncremental(result.source + part, result);
        expect(result.blocks[0]).toMatchObject({ inlines: parseMobileMarkdownInlines(result.source.trim()) });
      }
      expect(JSON.stringify(initial.blocks)).toBe(snapshot);
      const edited = parseMobileMarkdownIncremental('changed ' + result.source.slice(8), result);
      expect(edited.reusedInlineUtf16Length).toBe(0);
      expect(edited.blocks[0]).toMatchObject({ inlines: parseMobileMarkdownInlines(edited.source.trim()) });
    }
    let result = parseMobileMarkdownIncremental('first\n\n' + prefix);
    for (const tail of [' **tail**', '\n\nnext', '\n---', '\n\n<!-- hidden\n\nmore', '\n--> end']) {
      result = parseMobileMarkdownIncremental(result.source + tail, result);
      expect(result.blocks).toEqual(parseMobileMarkdownDocument(result.source).blocks);
    }
  });

  it('reuses completed blocks after a safe blank-line checkpoint', () => {
    const first = parseMobileMarkdownDocument('# title\n\nfirst paragraph');
    const next = parseMobileMarkdownIncremental(
      '# title\n\nfirst paragraph\n\nsecond paragraph',
      first,
    );
    const full = parseMobileMarkdownDocument(next.source);

    expect(next.incremental).toBe(true);
    expect(next.reusedBlockCount).toBe(1);
    expect(next.blocks).toEqual(full.blocks);
    expect(next.blocks[0]).toBe(first.blocks[0]);
    expect(next.parsedSourceUtf16Length).toBe('first paragraph\n\nsecond paragraph'.length);
  });

  it('falls back to a full parse for an edit in the existing prefix', () => {
    const first = parseMobileMarkdownDocument('# title\n\nfirst paragraph');
    const next = parseMobileMarkdownIncremental(
      '# changed\n\nfirst paragraph\n\nsecond paragraph',
      first,
    );

    expect(next.incremental).toBe(false);
    expect(next.reusedBlockCount).toBe(0);
    expect(next.blocks).toEqual(parseMobileMarkdownDocument(next.source).blocks);
  });

  it('keeps fenced code and display math semantics when appending', () => {
    const codeFirst = parseMobileMarkdownDocument('intro\n\n```ts\nconst x = 1;\n```');
    const codeNext = parseMobileMarkdownIncremental(
      `${codeFirst.source}\n\nend`,
      codeFirst,
    );
    expect(codeNext.blocks).toEqual(parseMobileMarkdownDocument(codeNext.source).blocks);

    const mathFirst = parseMobileMarkdownDocument('intro\n\n$$\nx = 1\n$$');
    const mathNext = parseMobileMarkdownIncremental(
      `${mathFirst.source}\n\nend`,
      mathFirst,
    );
    expect(mathNext.blocks).toEqual(parseMobileMarkdownDocument(mathNext.source).blocks);
  });

  it('falls back when an escaped inline math opener is closed by a later flush', () => {
    const first = parseMobileMarkdownDocument('intro\n\nvalue \\(');
    const next = parseMobileMarkdownIncremental(`${first.source}x\\)`, first);
    const full = parseMobileMarkdownDocument(next.source);

    expect(next.incremental).toBe(false);
    expect(next.reusedBlockCount).toBe(0);
    expect(next.blocks).toEqual(full.blocks);
  });

  it('keeps line offsets when appending after a closed fence without a trailing newline', () => {
    const first = parseMobileMarkdownDocument('intro\n\n```ts\nconst x = 1;\n```');
    const next = parseMobileMarkdownIncremental(`${first.source}\n\nend`, first);
    const full = parseMobileMarkdownDocument(next.source);

    expect(next.blocks).toEqual(full.blocks);
    expect(next.blocks.at(-1)?.key).toBe(full.blocks.at(-1)?.key);
  });

  it('does not reuse an EOF checkpoint when an append mutates its last line', () => {
    const first = parseMobileMarkdownDocument('```ts\nconst x = 1;\n```');
    const next = parseMobileMarkdownIncremental(`${first.source}continued`, first);

    expect(next.incremental).toBe(false);
    expect(next.blocks).toEqual(parseMobileMarkdownDocument(next.source).blocks);
  });

  it('preserves full-parser semantics across character-by-character streaming flushes', () => {
    const fixtures = [
      '# heading\n\nplain text\n\n- item\n\nend',
      'intro\n\n```ts\nconst x = 1;\n```\n\nresult',
      'intro\n\n$$\nx = 1\n$$\n\nresult',
      'prefix \\(x + 1\\) suffix\n\nnext',
      '<!-- hidden\n\ntext -->\n\nvisible',
    ];
    for (const fixture of fixtures) {
      let previous: ReturnType<typeof parseMobileMarkdownDocument> | null = null;
      for (let end = 1; end <= fixture.length; end += 1) {
        const source = fixture.slice(0, end);
        const result = parseMobileMarkdownIncremental(source, previous);
        expect(result.blocks, `prefix length ${end}`).toEqual(
          parseMobileMarkdownDocument(source).blocks,
        );
        expect(result.ranges, `ranges at prefix length ${end}`).toEqual(
          parseMobileMarkdownDocument(source).ranges,
        );
        previous = result;
      }
    }
  });

  it('skips reused prefix paragraph snapshots and indexes lazily only when a long paragraph flushes', () => {
    const countPreviousSnapshotLookups = (
      previous: ReturnType<typeof parseMobileMarkdownDocument>,
      run: () => ReturnType<typeof parseMobileMarkdownDocument>,
    ) => {
      const tracked = new Set<object>(previous.blocks);
      const originalGet = WeakMap.prototype.get;
      let lookups = 0;
      const spy = vi.spyOn(WeakMap.prototype, 'get').mockImplementation(function (
        this: ThisParameterType<typeof originalGet>,
        key: Parameters<typeof originalGet>[0],
      ) {
        if (typeof key === 'object' && key !== null && tracked.has(key)) lookups += 1;
        return Reflect.apply(originalGet, this, [key]);
      });
      try {
        return { result: run(), lookups };
      } finally {
        spy.mockRestore();
      }
    };

    const shortPrefix = Array.from({ length: 1000 }, (_, i) => `short ${i}`).join('\n\n') + '\n\n';
    let shortDoc = parseMobileMarkdownIncremental(shortPrefix + 'tail');
    let totalShortLookups = 0;
    for (let step = 0; step < 40; step += 1) {
      const nextText = `${shortDoc.source} x${step}`;
      const { result, lookups } = countPreviousSnapshotLookups(
        shortDoc,
        () => parseMobileMarkdownIncremental(nextText, shortDoc),
      );
      expect(result.incremental).toBe(true);
      expect(result.reusedBlockCount).toBe(1000);
      totalShortLookups += lookups;
      shortDoc = result;
    }
    expect(totalShortLookups).toBe(0);
    expect(shortDoc.blocks).toEqual(parseMobileMarkdownDocument(shortDoc.source).blocks);
    expect(shortDoc.ranges).toEqual(parseMobileMarkdownDocument(shortDoc.source).ranges);

    const longBody = '**字段** 和 `value` '.repeat(80);
    const mixedPrefix = [
      longBody,
      '- parent\n  - child',
      '$$\nx = 1\n$$',
      '```ts\nconst a = 1;\n```',
      '',
    ].join('\n\n');
    const mixedShortStart = parseMobileMarkdownIncremental(mixedPrefix + 'tail');
    const mixedShort = countPreviousSnapshotLookups(
      mixedShortStart,
      () => parseMobileMarkdownIncremental(mixedShortStart.source + ' more', mixedShortStart),
    );
    expect(mixedShort.result.incremental).toBe(true);
    expect(mixedShort.result.reusedBlockCount).toBe(5);
    expect(mixedShort.lookups).toBe(0);
    expect(mixedShort.result.blocks).toEqual(parseMobileMarkdownDocument(mixedShort.result.source).blocks);
    expect(mixedShort.result.ranges).toEqual(parseMobileMarkdownDocument(mixedShort.result.source).ranges);
    expect(mixedShort.result.blocks.at(-1)?.key).toBe(parseMobileMarkdownDocument(mixedShort.result.source).blocks.at(-1)?.key);

    const mixedLongStart = parseMobileMarkdownIncremental(mixedPrefix + longBody);
    const mixedLong = countPreviousSnapshotLookups(
      mixedLongStart,
      () => parseMobileMarkdownIncremental(mixedLongStart.source + ' **end**', mixedLongStart),
    );
    expect(mixedLong.result.incremental).toBe(true);
    expect(mixedLong.result.reusedBlockCount).toBe(5);
    expect(mixedLong.lookups).toBe(1);
    expect(mixedLong.result.reusedInlineUtf16Length).toBeGreaterThan(1000);
    expect(mixedLong.result.blocks).toEqual(parseMobileMarkdownDocument(mixedLong.result.source).blocks);
    expect(mixedLong.result.ranges).toEqual(parseMobileMarkdownDocument(mixedLong.result.source).ranges);
    const prevTail = mixedLongStart.blocks.at(-1);
    const nextTail = mixedLong.result.blocks.at(-1);
    if (!prevTail || prevTail.type !== 'paragraph' || !nextTail || nextTail.type !== 'paragraph') {
      throw new Error('paragraph expected');
    }
    expect(nextTail.inlines[0]).toBe(prevTail.inlines[0]);

    const boundaryPrefix = `${longBody}\n\n`;
    const below1024 = 'a'.repeat(1020) + ' ';
    const at1022 = parseMobileMarkdownIncremental(boundaryPrefix + below1024 + 'b');
    const growTo1023 = countPreviousSnapshotLookups(
      at1022,
      () => parseMobileMarkdownIncremental(at1022.source + 'c', at1022),
    );
    expect(growTo1023.lookups).toBe(0);
    expect(growTo1023.result.source.length - boundaryPrefix.length).toBe(1023);
    expect(growTo1023.result.reusedInlineUtf16Length).toBe(0);
    const growTo1024 = countPreviousSnapshotLookups(
      growTo1023.result,
      () => parseMobileMarkdownIncremental(growTo1023.result.source + 'd', growTo1023.result),
    );
    expect(growTo1024.lookups).toBe(1);
    expect(growTo1024.result.source.length - boundaryPrefix.length).toBe(1024);
    expect(growTo1024.result.reusedInlineUtf16Length).toBe(0);
    const growPast1024 = countPreviousSnapshotLookups(
      growTo1024.result,
      () => parseMobileMarkdownIncremental(growTo1024.result.source + ' tail', growTo1024.result),
    );
    expect(growPast1024.lookups).toBe(1);
    expect(growPast1024.result.reusedInlineUtf16Length).toBe(1021);
    expect(growPast1024.result.blocks).toEqual(parseMobileMarkdownDocument(growPast1024.result.source).blocks);
    expect(growPast1024.result.ranges).toEqual(parseMobileMarkdownDocument(growPast1024.result.source).ranges);

    const fenceNoNewline = parseMobileMarkdownIncremental('```ts\nconst a = 1;\n```');
    const afterFenceNoNewline = countPreviousSnapshotLookups(
      fenceNoNewline,
      () => parseMobileMarkdownIncremental(fenceNoNewline.source + '\n\ntail', fenceNoNewline),
    );
    expect(afterFenceNoNewline.result.incremental).toBe(true);
    expect(afterFenceNoNewline.lookups).toBe(0);
    expect(afterFenceNoNewline.result.blocks).toEqual(parseMobileMarkdownDocument(afterFenceNoNewline.result.source).blocks);
    expect(afterFenceNoNewline.result.ranges).toEqual(parseMobileMarkdownDocument(afterFenceNoNewline.result.source).ranges);

    const edited = parseMobileMarkdownIncremental(
      'edited ' + mixedLong.result.source.slice(6),
      mixedLong.result,
    );
    expect(edited.incremental).toBe(false);
    expect(edited.reusedBlockCount).toBe(0);
    expect(edited.reusedInlineUtf16Length).toBe(0);
    expect(edited.blocks).toEqual(parseMobileMarkdownDocument(edited.source).blocks);
    expect(edited.ranges).toEqual(parseMobileMarkdownDocument(edited.source).ranges);
  });
});

describe('messageMarkdown', () => {
  it('parses the reported PR-watch long message without creating an oversized inline image', () => {
    const blocks = parseMobileMarkdown(PR_WATCH_EXPANDED_BLANK_FIXTURE);

    expect(blocks.length).toBeGreaterThan(1);
    expect(collectMobileMarkdownImages(PR_WATCH_EXPANDED_BLANK_FIXTURE)).toEqual([]);
    expect(blocks.some((block) => block.type === 'code')).toBe(true);
  });

  it('parses paragraphs, list items and fenced code blocks', () => {
    expect(parseMobileMarkdown([
      'Intro line',
      'continues',
      '',
      '- first item',
      '2. second item',
      '',
      '```ts',
      'const value = 1;',
      '```',
      'Done',
    ].join('\n'))).toEqual([
      {
        type: 'paragraph',
        key: 'p:2:0',
        inlines: [{ type: 'text', text: 'Intro line\ncontinues' }],
      },
      {
        type: 'list_item',
        key: 'li:3:1',
        ordered: false,
        marker: '-',
        inlines: [{ type: 'text', text: 'first item' }],
      },
      {
        type: 'list_item',
        key: 'li:4:2',
        ordered: true,
        marker: '2.',
        inlines: [{ type: 'text', text: 'second item' }],
      },
      {
        type: 'code',
        key: 'code:6:3',
        language: 'ts',
        text: 'const value = 1;',
      },
      {
        type: 'paragraph',
        key: 'p:10:4',
        inlines: [{ type: 'text', text: 'Done' }],
      },
    ]);
  });

  it('无语言标注的围栏仍是 code 块(language 缺席),不降级成 inline code', () => {
    const blocks = parseMobileMarkdown([
      '```',
      '任务(Session)',
      '└─ 对话(Chat)',
      '```',
    ].join('\n'));
    expect(blocks).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: undefined,
        text: '任务(Session)\n└─ 对话(Chat)',
      },
    ]);
    expect(JSON.stringify(blocks)).not.toContain('"inlines"');
  });

  it('顶格围栏只接受合法缩进的关闭行,四空格和制表符仍留在代码中', () => {
    expect(parseMobileMarkdown('```text\nbefore\n    ```\nafter\n```')).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: 'text',
        text: 'before\n    ```\nafter',
      },
    ]);
    expect(parseMobileMarkdown('~~~text\nbefore\n\t~~~\nafter\n~~~')).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: 'text',
        text: 'before\n\t~~~\nafter',
      },
    ]);
  });

  it.each(['', ' ', '  ', '   '])('顶格围栏允许 %j 缩进关闭,并允许尾随空白', indent => {
    expect(parseMobileMarkdown(`~~~text\nbefore\n${indent}~~~~ \t`)).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: 'text',
        text: 'before',
      },
    ]);
  });

  it('顶格关闭行要求相同围栏字符且长度不少于开头', () => {
    expect(parseMobileMarkdown('```text\nbefore\n~~\n``\nafter\n````')).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: 'text',
        text: 'before\n~~\n``\nafter',
      },
    ]);
  });

  it('keeps unclosed fenced code as a code block', () => {
    expect(parseMobileMarkdown('```bash\npnpm test')).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: 'bash',
        text: 'pnpm test',
      },
    ]);
  });

  it('parses indented fenced terminal blocks after list items', () => {
    expect(parseMobileMarkdown([
      '1. Windows 更新缓存（620MB）- 管理员 PowerShell 跑这条:',
      '   ```powershell',
      '   Stop-Service wuauserv -Force; Remove-Item',
      '   "C:\\Windows\\SoftwareDistribution\\Download\\*"',
      '   -Recurse -Force; Start-Service wuauserv',
      '   ```',
      'Done',
    ].join('\n'))).toEqual([
      {
        type: 'list_item',
        key: 'li:0:0',
        ordered: true,
        marker: '1.',
        inlines: [{ type: 'text', text: 'Windows 更新缓存（620MB）- 管理员 PowerShell 跑这条:' }],
      },
      {
        type: 'code',
        key: 'code:1:1',
        language: 'powershell',
        text: [
          'Stop-Service wuauserv -Force; Remove-Item',
          '"C:\\Windows\\SoftwareDistribution\\Download\\*"',
          '-Recurse -Force; Start-Service wuauserv',
        ].join('\n'),
      },
      {
        type: 'paragraph',
        key: 'p:7:2',
        inlines: [{ type: 'text', text: 'Done' }],
      },
    ]);
  });

  it('treats malformed two-backtick terminal fences as code without leaking the language line', () => {
    expect(parseMobileMarkdown([
      '管理员 PowerShell 跑这条:',
      '``',
      'powershell',
      'Stop-Service wuauserv -Force',
      '``',
      'Done',
    ].join('\n'))).toEqual([
      {
        type: 'paragraph',
        key: 'p:1:0',
        inlines: [{ type: 'text', text: '管理员 PowerShell 跑这条:' }],
      },
      {
        type: 'code',
        key: 'code:1:1',
        language: 'powershell',
        text: 'Stop-Service wuauserv -Force',
      },
      {
        type: 'paragraph',
        key: 'p:6:2',
        inlines: [{ type: 'text', text: 'Done' }],
      },
    ]);
  });

  it('parses tilde fenced code blocks with info strings', () => {
    expect(parseMobileMarkdown([
      '~~~bash title="cleanup"',
      'rm -rf /tmp/cache',
      '~~~',
    ].join('\n'))).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: 'bash',
        text: 'rm -rf /tmp/cache',
      },
    ]);
  });

  it('parses mermaid fenced code as a diagram block', () => {
    expect(parseMobileMarkdown([
      '```mermaid',
      'graph TD',
      'A --> B',
      '```',
    ].join('\n'))).toEqual([
      {
        type: 'mermaid',
        key: 'mermaid:0:0',
        text: 'graph TD\nA --> B',
      },
    ]);
  });

  it('upgrades a closed svg fence to an svg block and keeps an open one as code', () => {
    const body = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
    expect(parseMobileMarkdown(['```svg', body, '```'].join('\n'))).toEqual([
      { type: 'svg', key: 'svg:0:0', language: 'svg', text: body },
    ]);
    const open = parseMobileMarkdown(['```svg', body].join('\n'));
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ type: 'code', language: 'svg', text: body });
    expect(parseMobileMarkdown(['```xml', body, '```'].join('\n'))[0]).toMatchObject({ type: 'code' });
    expect(parseMobileMarkdown(body).some((block) => block.type === 'svg')).toBe(false);
  });

  it('turns svg blocks back into the code blocks they were before, including inside carousels', () => {
    const body = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
    const blocks = parseMobileMarkdown(['Intro', '', '```SVG', body, '```', '', '```js', 'x', '```'].join('\n'));
    expect(svgFenceBlocksAsCode(blocks)).toEqual([
      blocks[0],
      { type: 'code', key: 'code:2:1', language: 'SVG', text: body },
      blocks[2],
    ]);
    const plain = parseMobileMarkdown('just text');
    expect(svgFenceBlocksAsCode(plain)).toBe(plain);
    const [carousel] = parseMobileMarkdown(['```carousel', '```svg', body, '```', '---', 'two', '```'].join('\n'));
    expect(carousel.type).toBe('carousel');
    const [mapped] = svgFenceBlocksAsCode([carousel]);
    expect(mapped.type === 'carousel' && mapped.slides[0][0]).toMatchObject({ type: 'code', language: 'svg', text: body });
  });

  it('parses headings, blockquotes and task list items', () => {
    expect(parseMobileMarkdown([
      '## Plan',
      '',
      '> Keep desktop state authoritative.',
      '> Mirror it on mobile.',
      '',
      '- [x] Preserve message order',
      '- [ ] Verify native screenshots',
    ].join('\n'))).toEqual([
      {
        type: 'heading',
        key: 'h:0:0',
        level: 2,
        inlines: [{ type: 'text', text: 'Plan' }],
      },
      {
        type: 'blockquote',
        key: 'quote:2:1',
        inlines: [{ type: 'text', text: 'Keep desktop state authoritative.\nMirror it on mobile.' }],
      },
      {
        type: 'list_item',
        key: 'li:5:2',
        ordered: false,
        marker: '-',
        checked: true,
        inlines: [{ type: 'text', text: 'Preserve message order' }],
      },
      {
        type: 'list_item',
        key: 'li:6:3',
        ordered: false,
        marker: '-',
        checked: false,
        inlines: [{ type: 'text', text: 'Verify native screenshots' }],
      },
    ]);
  });

  it('splits http links into inline tokens', () => {
    expect(parseMobileMarkdownInlines('Open https://example.com/path, then continue')).toEqual([
      { type: 'text', text: 'Open ' },
      { type: 'link', text: 'https://example.com/path', url: 'https://example.com/path' },
      { type: 'text', text: ', then continue' },
    ]);
  });

  it('classifies managed video Markdown links for the mobile media viewer', () => {
    const hash = 'a'.repeat(64);
    expect(parseMobileMarkdownInlines(
      `播放 [海洋视频](cindy-media://blobs/${hash}.mp4) 继续`,
    )).toEqual([
      { type: 'text', text: '播放 ' },
      {
        type: 'link',
        text: '海洋视频',
        url: `cindy-media://blobs/${hash}.mp4`,
        managedMediaKind: 'video',
      },
      { type: 'text', text: ' 继续' },
    ]);

    for (const extension of ['webm', 'mov']) {
      expect(parseMobileMarkdownInlines(
        `[video](cindy-media://blobs/${hash}.${extension})`,
      )).toEqual([{
        type: 'link',
        text: 'video',
        url: `cindy-media://blobs/${hash}.${extension}`,
        managedMediaKind: 'video',
      }]);
    }
  });

  it('keeps unsupported or malformed cindy-media links as literal text', () => {
    const hash = 'a'.repeat(64);
    for (const input of [
      `[image](cindy-media://blobs/${hash}.png)`,
      '[video](cindy-media://blobs/not-a-sha.mp4)',
      `[video](cindy-media://other/${hash}.mp4)`,
    ]) {
      expect(parseMobileMarkdownInlines(input)).toEqual([{ type: 'text', text: input }]);
    }
  });

  it('does not swallow fullwidth parentheses or CJK punctuation after a bare URL', () => {
    expect(parseMobileMarkdownInlines(
      '诊断已写在 https://github.com/example/app/issues/3561#issuecomment-5391602790（无 @）。',
    )).toEqual([
      { type: 'text', text: '诊断已写在 ' },
      {
        type: 'link',
        text: 'https://github.com/example/app/issues/3561#issuecomment-5391602790',
        url: 'https://github.com/example/app/issues/3561#issuecomment-5391602790',
      },
      { type: 'text', text: '（无 @）。' },
    ]);
    expect(parseMobileMarkdownInlines('看 https://example.com/path（说明）然后')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'https://example.com/path', url: 'https://example.com/path' },
      { type: 'text', text: '（说明）然后' },
    ]);
    expect(parseMobileMarkdownInlines('看 https://example.com/path。然后')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'https://example.com/path', url: 'https://example.com/path' },
      { type: 'text', text: '。然后' },
    ]);
    expect(parseMobileMarkdownInlines('见 https://en.wikipedia.org/wiki/Foo_(bar) 词条')).toEqual([
      { type: 'text', text: '见 ' },
      {
        type: 'link',
        text: 'https://en.wikipedia.org/wiki/Foo_(bar)',
        url: 'https://en.wikipedia.org/wiki/Foo_(bar)',
      },
      { type: 'text', text: ' 词条' },
    ]);
    expect(parseMobileMarkdownInlines('见 (https://example.com/path) 收尾')).toEqual([
      { type: 'text', text: '见 (' },
      { type: 'link', text: 'https://example.com/path', url: 'https://example.com/path' },
      { type: 'text', text: ') 收尾' },
    ]);
    expect(parseMobileMarkdownInlines('~https://example.com/~alice')).toEqual([
      { type: 'text', text: '~' },
      {
        type: 'link',
        text: 'https://example.com/~alice',
        url: 'https://example.com/~alice',
      },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://example.com/api/[id] 看')).toEqual([
      { type: 'text', text: '打开 ' },
      {
        type: 'link',
        text: 'https://example.com/api/[id]',
        url: 'https://example.com/api/[id]',
      },
      { type: 'text', text: ' 看' },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://子域。例子。测试 看')).toEqual([
      { type: 'text', text: '打开 ' },
      { type: 'link', text: 'https://子域。例子。测试', url: 'https://子域。例子。测试' },
      { type: 'text', text: ' 看' },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://пример。онлайн/path 看')).toEqual([
      { type: 'text', text: '打开 ' },
      {
        type: 'link',
        text: 'https://пример。онлайн/path',
        url: 'https://пример。онлайн/path',
      },
      { type: 'text', text: ' 看' },
    ]);
    expect(parseMobileMarkdownInlines('看 https://例子。测试。这是说明')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'https://例子。测试', url: 'https://例子。测试' },
      { type: 'text', text: '。这是说明' },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://例子。ファッション/path 看')).toEqual([
      { type: 'text', text: '打开 ' },
      {
        type: 'link',
        text: 'https://例子。ファッション/path',
        url: 'https://例子。ファッション/path',
      },
      { type: 'text', text: ' 看' },
    ]);
    expect(parseMobileMarkdownInlines('看 https://example.com。这是说明')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'https://example.com', url: 'https://example.com' },
      { type: 'text', text: '。这是说明' },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://子域。四字域名。测试 看')).toEqual([
      { type: 'text', text: '打开 ' },
      {
        type: 'link',
        text: 'https://子域。四字域名。测试',
        url: 'https://子域。四字域名。测试',
      },
      { type: 'text', text: ' 看' },
    ]);
    expect(parseMobileMarkdownInlines('看 https://例子。测试。')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'https://例子。测试', url: 'https://例子。测试' },
      { type: 'text', text: '。' },
    ]);
    expect(parseMobileMarkdownInlines('看 https://example.com/path・说明')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'https://example.com/path', url: 'https://example.com/path' },
      { type: 'text', text: '・说明' },
    ]);
    expect(parseMobileMarkdownInlines('看 http://localhost:3000。然后')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'http://localhost:3000', url: 'http://localhost:3000' },
      { type: 'text', text: '。然后' },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://例子。测试/path 看')).toEqual([
      { type: 'text', text: '打开 ' },
      { type: 'link', text: 'https://例子。测试/path', url: 'https://例子。测试/path' },
      { type: 'text', text: ' 看' },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://example.com/路径 与 https://例子.测试/path')).toEqual([
      { type: 'text', text: '打开 ' },
      { type: 'link', text: 'https://example.com/路径', url: 'https://example.com/路径' },
      { type: 'text', text: ' 与 ' },
      { type: 'link', text: 'https://例子.测试/path', url: 'https://例子.测试/path' },
    ]);
    expect(parseMobileMarkdownInlines('打开 https://example.com/ＡＢＣ 与 https://example.com/abc々def')).toEqual([
      { type: 'text', text: '打开 ' },
      { type: 'link', text: 'https://example.com/ＡＢＣ', url: 'https://example.com/ＡＢＣ' },
      { type: 'text', text: ' 与 ' },
      { type: 'link', text: 'https://example.com/abc々def', url: 'https://example.com/abc々def' },
    ]);
    expect(parseMobileMarkdownInlines('看 https://example.com/path\u00A0然后')).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: 'https://example.com/path', url: 'https://example.com/path' },
      { type: 'text', text: '\u00A0然后' },
    ]);
  });

  it('preserves balanced parentheses in markdown link destinations', () => {
    expect(parseMobileMarkdownInlines(
      '见 [Python](https://en.wikipedia.org/wiki/Python_(programming_language)) 词条，另见 [Foo](https://example.com/a_(b)/c_(d)).',
    )).toEqual([
      { type: 'text', text: '见 ' },
      {
        type: 'link',
        text: 'Python',
        url: 'https://en.wikipedia.org/wiki/Python_(programming_language)',
      },
      { type: 'text', text: ' 词条，另见 ' },
      {
        type: 'link',
        text: 'Foo',
        url: 'https://example.com/a_(b)/c_(d)',
      },
      { type: 'text', text: '.' },
    ]);
  });

  it('trims only terminal punctuation and keeps balanced URL parentheses', () => {
    const segment = 'v1.2;'.repeat(1024);
    for (const path of [segment + 'readme', segment + 'notes(en)']) {
      const url = 'https://example.com/' + path;
      expect(parseMobileMarkdownInlines(`[docs](${url}.,;:!?)`)).toEqual([
        { type: 'link', text: 'docs', url },
      ]);
    }
  });

  it('parses common inline formatting tokens', () => {
    expect(parseMobileMarkdownInlines(
      'Use **bold**, *em*, `code`, ~~gone~~, [docs](https://example.com/docs).',
    )).toEqual([
      { type: 'text', text: 'Use ' },
      { type: 'strong', text: 'bold' },
      { type: 'text', text: ', ' },
      { type: 'emphasis', text: 'em' },
      { type: 'text', text: ', ' },
      { type: 'code', text: 'code' },
      { type: 'text', text: ', ' },
      { type: 'strikethrough', text: 'gone' },
      { type: 'text', text: ', ' },
      { type: 'link', text: 'docs', url: 'https://example.com/docs' },
      { type: 'text', text: '.' },
    ]);
  });

  it('keeps links and other inline tokens inside emphasis, flattened with marks', () => {
    expect(parseMobileMarkdownInlines('打开 **https://example.com/abc/** 安装')).toEqual([
      { type: 'text', text: '打开 ' },
      { type: 'link', text: 'https://example.com/abc/', url: 'https://example.com/abc/', marks: ['strong'] },
      { type: 'text', text: ' 安装' },
    ]);
    expect(parseMobileMarkdownInlines('**看 [文档](https://example.com/docs) 和 `a.ts`**')).toEqual([
      { type: 'strong', text: '看 ' },
      { type: 'link', text: '文档', url: 'https://example.com/docs', marks: ['strong'] },
      { type: 'strong', text: ' 和 ' },
      { type: 'code', text: 'a.ts', marks: ['strong'] },
    ]);
    expect(parseMobileMarkdownInlines('*见 https://example.com/x*')).toEqual([
      { type: 'emphasis', text: '见 ' },
      { type: 'link', text: 'https://example.com/x', url: 'https://example.com/x', marks: ['emphasis'] },
    ]);
    expect(parseMobileMarkdownInlines('**~~https://example.com/old~~**')).toEqual([
      { type: 'link', text: 'https://example.com/old', url: 'https://example.com/old', marks: ['strong', 'strikethrough'] },
    ]);
  });

  it('keeps images inside emphasis as literal text and does not linkify their [alt](url)', () => {
    expect(parseMobileMarkdownInlines(
      '**<sub>![P2 Badge](https://img.shields.io/badge/P2-yellow)</sub> 标题 https://example.com/y**',
    )).toEqual([
      { type: 'strong', text: '<sub>![P2 Badge](https://img.shields.io/badge/P2-yellow)</sub> 标题 ' },
      { type: 'link', text: 'https://example.com/y', url: 'https://example.com/y', marks: ['strong'] },
    ]);
  });

  it('keeps bare paths inside emphasis within an HTML comment as plain text', () => {
    expect(parseMobileMarkdownInlines('<!-- **src/a.ts** --> **src/b.ts**')).toEqual([
      { type: 'text', text: '<!-- ' },
      { type: 'strong', text: 'src/a.ts' },
      { type: 'text', text: ' --> ' },
      { type: 'link', text: 'src/b.ts', url: 'src/b.ts', bare: true, marks: ['strong'] },
    ]);
  });

  it('parses emphasis at the beginning of a line', () => {
    expect(parseMobileMarkdownInlines('*em* first')).toEqual([
      { type: 'emphasis', text: 'em' },
      { type: 'text', text: ' first' },
    ]);
  });

  it('parses markdown tables with inline formatting', () => {
    expect(parseMobileMarkdown([
      '| Name | Status |',
      '| --- | --- |',
      '| **Build** | `pass` |',
      '| Result | https://example.com/result |',
    ].join('\n'))).toEqual([
      {
        type: 'table',
        key: 'table:0:0',
        header: [
          [{ type: 'text', text: 'Name' }],
          [{ type: 'text', text: 'Status' }],
        ],
        rows: [
          {
            key: 'tr:2:0',
            cells: [
              [{ type: 'strong', text: 'Build' }],
              [{ type: 'code', text: 'pass' }],
            ],
          },
          {
            key: 'tr:3:1',
            cells: [
              [{ type: 'text', text: 'Result' }],
              [{
                type: 'link',
                text: 'https://example.com/result',
                url: 'https://example.com/result',
              }],
            ],
          },
        ],
      },
    ]);
  });

  it('uses matching compact delimiter cells without consuming placeholder data', () => {
    const [table] = parseMobileMarkdown([
      '| Item | Count | Flag |',
      '| :- | --: | :-: |',
      '| apples | 5 | fresh |',
      '| - | - | - |',
    ].join('\n'));
    expect(table.type).toBe('table');
    if (table.type !== 'table') throw new Error('Expected a table');
    expect(table.header).toHaveLength(3);
    expect(table.rows.map(row => row.cells)).toEqual([
      [[{ type: 'text', text: 'apples' }], [{ type: 'text', text: '5' }], [{ type: 'text', text: 'fresh' }]],
      [[{ type: 'text', text: '-' }], [{ type: 'text', text: '-' }], [{ type: 'text', text: '-' }]],
    ]);
  });

  it('accepts compact header-only tables without a phantom body row', () => {
    expect(parseMobileMarkdown('Item | Count\n- | -')).toMatchObject([
      { type: 'table', rows: [] },
    ]);
  });

  it('preserves ordinary loose tables without accepting unequal short delimiter widths', () => {
    const loose = parseMobileMarkdown(['Item | Count', 'apples | 5', 'pears | 3'].join('\n'));
    expect(loose).toMatchObject([{
      type: 'table',
      rows: [
        { cells: [[{ text: 'apples' }], [{ text: '5' }]] },
        { cells: [[{ text: 'pears' }], [{ text: '3' }]] },
      ],
    }]);
    const tooFew = parseMobileMarkdown(['| Item | Count | Flag |', '|-|-|', '| apples | 5 | fresh |'].join('\n'));
    const tooMany = parseMobileMarkdown(['| Item | Count |', '|-|-|-|', '| apples | 5 |'].join('\n'));
    expect(tooFew.map(block => block.type)).toEqual(['paragraph']);
    expect(tooMany.map(block => block.type)).toEqual(['paragraph']);
  });

  it('keeps compact delimiters literal in fenced examples', () => {
    const compact = ['| Item | Count |', '|-|-|', '| apples | 5 |'].join('\n');
    const fenced = parseMobileMarkdown(['```md', compact, '```'].join('\n'));
    expect(fenced).toMatchObject([{ type: 'code', text: compact }]);
  });

  it('parses compact pipe tables without a markdown separator row', () => {
    expect(parseMobileMarkdown([
      '找到了:',
      '',
      '项目 | 大小 | 处理',
      '用户临时文件 Temp | ~529MB | 现在直接清',
      'Windows 更新缓存 | ~621MB | 现在直接清',
      'Downloads\\RJ406835.zip | 8.42GB | 删除前再确认',
      '',
      '先清前两项。',
    ].join('\n'))).toEqual([
      {
        type: 'paragraph',
        key: 'p:1:0',
        inlines: [{ type: 'text', text: '找到了:' }],
      },
      {
        type: 'table',
        key: 'table:2:1',
        header: [
          [{ type: 'text', text: '项目' }],
          [{ type: 'text', text: '大小' }],
          [{ type: 'text', text: '处理' }],
        ],
        rows: [
          {
            key: 'tr:3:0',
            cells: [
              [{ type: 'text', text: '用户临时文件 Temp' }],
              [{ type: 'text', text: '~529MB' }],
              [{ type: 'text', text: '现在直接清' }],
            ],
          },
          {
            key: 'tr:4:1',
            cells: [
              [{ type: 'text', text: 'Windows 更新缓存' }],
              [{ type: 'text', text: '~621MB' }],
              [{ type: 'text', text: '现在直接清' }],
            ],
          },
          {
            key: 'tr:5:2',
            cells: [
              [{ type: 'link', text: 'Downloads\\RJ406835.zip', url: 'Downloads\\RJ406835.zip', bare: true }],
              [{ type: 'text', text: '8.42GB' }],
              [{ type: 'text', text: '删除前再确认' }],
            ],
          },
        ],
      },
      {
        type: 'paragraph',
        key: 'p:8:2',
        inlines: [{ type: 'text', text: '先清前两项。' }],
      },
    ]);
  });

  it('keeps one-off pipe text as a paragraph', () => {
    expect(parseMobileMarkdown('项目 A | 项目 B')).toEqual([
      {
        type: 'paragraph',
        key: 'p:1:0',
        inlines: [{ type: 'text', text: '项目 A | 项目 B' }],
      },
    ]);
  });

  it('keeps escaped pipes inside compact table cells', () => {
    const blocks = parseMobileMarkdown([
      'Name | Detail',
      'Item | literal \\| pipe',
    ].join('\n'));
    expect(blocks).toEqual([
      {
        type: 'table',
        key: 'table:0:0',
        header: [
          [{ type: 'text', text: 'Name' }],
          [{ type: 'text', text: 'Detail' }],
        ],
        rows: [
          {
            key: 'tr:1:0',
            cells: [
              [{ type: 'text', text: 'Item' }],
              [{ type: 'text', text: 'literal | pipe' }],
            ],
          },
        ],
      },
    ]);
  });

  it.each([0, 1, 2, 3, 4])('splits table pipes after %i consecutive backslashes with GFM escaping rules', slashCount => {
    const table = parseMobileMarkdown([
      '| First | Second | Third | Fourth |',
      '| --- | --- | --- | --- |',
      `| one | two${'\\'.repeat(slashCount)}|three | four |`,
    ].join('\n'))[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe(slashCount % 2 === 0
      ? `First\tSecond\tThird\tFourth\none\ttwo${'\\'.repeat(slashCount / 2)}\tthree\tfour`
      : `First\tSecond\tThird\tFourth\none\ttwo${'\\'.repeat(Math.floor(slashCount / 2))}|three\tfour\t`);
  });

  it('applies escaped-pipe parity inside code spans and retains n minus one backslashes', () => {
    const source = '| First | Second | Third | Fourth |\n| --- | --- | --- | --- |\n| one | `two\\|inside` | three | four |';
    const table = parseMobileMarkdown(source)[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe('First\tSecond\tThird\tFourth\none\ttwo|inside\tthree\tfour');
  });

  it.each([1, 3, 5])('keeps %i minus one backslashes before escaped pipes inside code spans', slashCount => {
    const source = `| First | Second | Third | Fourth |\n| --- | --- | --- | --- |\n| one | \`two${'\\'.repeat(slashCount)}|inside\` | three | four |`;
    const table = parseMobileMarkdown(source)[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe(`First\tSecond\tThird\tFourth\none\ttwo${'\\'.repeat(slashCount - 1)}|inside\tthree\tfour`);
  });

  it('splits unescaped pipes inside code spans', () => {
    const source = '| First | Second | Third | Fourth |\n| --- | --- | --- | --- |\n| one | `two|inside` | three | four |';
    const table = parseMobileMarkdown(source)[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe('First\tSecond\tThird\tFourth\t\none\t`two\tinside`\tthree\tfour');
  });

  it.each([2, 4])('splits code span pipes preceded by %i backslashes', slashCount => {
    const source = `| First | Second | Third | Fourth |\n| --- | --- | --- | --- |\n| one | \`two${'\\'.repeat(slashCount)}|inside\` | three | four |`;
    const table = parseMobileMarkdown(source)[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe(`First\tSecond\tThird\tFourth\t\none\t\`two${'\\'.repeat(slashCount / 2)}\tinside\`\tthree\tfour`);
  });

  it('keeps code span slash handling within the current cell after an unmatched backtick in the prior cell', () => {
    const slashRun = '\\'.repeat(3);
    const source = [
      '| A | B | C | D |',
      '| --- | --- | --- | --- |',
      `| \`one | \`two${slashRun}|mid\` | three | four |`,
    ].join('\n');
    const table = parseMobileMarkdown(source)[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe('A\tB\tC\tD\n`one\ttwo\\\\|mid\tthree\tfour');
  });

  it('does not pair unmatched backticks across cells when folding escaped pipes', () => {
    const slashRun = '\\'.repeat(3);
    const source = [
      '| A | B | C | D |',
      '| --- | --- | --- | --- |',
      `| one\` | two${slashRun}|mid | three\` | four |`,
    ].join('\n');
    const table = parseMobileMarkdown(source)[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe('A\tB\tC\tD\none`\ttwo\\|mid\tthree`\tfour');
  });

  it('uses backslash parity to recognize a trailing table boundary', () => {
    const source = '| First | Second | Third | Fourth |\n| --- | --- | --- | --- |\n| one | two | three | four\\\\|';
    const table = parseMobileMarkdown(source)[0];
    if (table.type !== 'table') throw new Error('expected table');

    expect(mobileMarkdownTableToTsv(table)).toBe('First\tSecond\tThird\tFourth\none\ttwo\tthree\tfour\\');
  });



  it('parses markdown images into image inlines', () => {
    expect(parseMobileMarkdownInlines('看这张 ![部署截图](https://example.com/shot.png) 收尾')).toEqual([
      { type: 'text', text: '看这张 ' },
      { type: 'image', alt: '部署截图', url: 'https://example.com/shot.png' },
      { type: 'text', text: ' 收尾' },
    ]);
    expect(parseMobileMarkdownInlines('![](https://example.com/a.png)')).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/a.png' },
    ]);
  });

  it('parses desktop-local markdown image paths and resolves them through xdt-file once', () => {
    expect(parseMobileMarkdownInlines('![相对图](docs/screen shot.png)')).toEqual([
      { type: 'image', alt: '相对图', url: 'docs/screen shot.png' },
    ]);
    expect(parseMobileMarkdownInlines('![绝对图](</Users/me/My Files/a%20b.png>)')).toEqual([
      { type: 'image', alt: '绝对图', url: '/Users/me/My Files/a%20b.png' },
    ]);
    expect(mobileMarkdownImageUrlForWorkdir('docs/screen shot.png', '/repo')).toBe(
      'xdt-file://open?path=%2Frepo%2Fdocs%2Fscreen%20shot.png',
    );
    expect(mobileMarkdownImageUrlForWorkdir('file:///repo/a%2520b.png', '/ignored')).toBe(
      'xdt-file://open?path=%2Frepo%2Fa%2520b.png',
    );
    expect(mobileMarkdownImageUrlForWorkdir('docs/a.png')).toBeNull();
    expect(mobileMarkdownImageUrlForWorkdir('docs/a.png', '/repo', 'message:2')).toBe(
      'xdt-file://open?path=%2Frepo%2Fdocs%2Fa.png&v=message%3A2',
    );
    expect(mobileMarkdownImageUrlForWorkdir(
      'artifacts/plot.png',
      '/home/u/proj',
      'message:2',
      'ssh-host-1',
      'session-ssh',
    )).toBe(
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fartifacts%2Fplot.png'
      + '&sessionId=session-ssh&remoteHostId=ssh-host-1&workdir=%2Fhome%2Fu%2Fproj&v=message%3A2',
    );
    expect(mobileMarkdownImageUrlForWorkdir(
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fartifacts%2Fplot.png'
        + '&remoteHostId=forged-host&workdir=%2Ftmp&v=stale',
      '/home/u/proj',
      'message:3',
      'ssh-host-1',
      'session-ssh',
    )).toBe(
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fartifacts%2Fplot.png'
      + '&sessionId=session-ssh&remoteHostId=ssh-host-1&workdir=%2Fhome%2Fu%2Fproj&v=message%3A3',
    );
    expect(mobileMarkdownImageUrlForWorkdir(
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fa.png',
      undefined,
      'message:3',
      'ssh-host-1',
      'session-ssh',
    )).toBeNull();
    expect(mobileMarkdownImageUrlForWorkdir(
      'artifacts/plot.png',
      '/home/u/proj',
      'message:3',
      'ssh-host-1',
    )).toBeNull();
    expect(mobileMarkdownImageUrlForWorkdir(
      'xdt-file://open?path=%2Frepo%2Fa.png&sessionId=forged-session&remoteHostId=forged-host&workdir=%2F&v=stale',
      '/repo',
      'message:4',
    )).toBe('xdt-file://open?path=%2Frepo%2Fa.png&v=message%3A4');
    expect(mobileMarkdownImageUrlForWorkdir('https://example.com/a.png', '/repo', 'message:2')).toBe(
      'https://example.com/a.png',
    );
    expect(parseMobileMarkdownInlines('![危险](javascript:alert.png)')).toEqual([
      { type: 'text', text: '![危险](javascript:alert.png)' },
    ]);
  });

  it('keeps balanced parentheses in desktop-local markdown image paths', () => {
    expect(parseMobileMarkdownInlines('结果 ![截图](artifacts/build(1).png) 收尾')).toEqual([
      { type: 'text', text: '结果 ' },
      { type: 'image', alt: '截图', url: 'artifacts/build(1).png' },
      { type: 'text', text: ' 收尾' },
    ]);
  });

  it('strips standard optional titles from local markdown image destinations', () => {
    expect(parseMobileMarkdownInlines('![图](artifacts/plot.png "Plot")')).toEqual([
      { type: 'image', alt: '图', url: 'artifacts/plot.png' },
    ]);
    expect(parseMobileMarkdownInlines("![图](artifacts/plot.png 'Plot')")).toEqual([
      { type: 'image', alt: '图', url: 'artifacts/plot.png' },
    ]);
    expect(parseMobileMarkdownInlines('![图](artifacts/plot.png (Plot))')).toEqual([
      { type: 'image', alt: '图', url: 'artifacts/plot.png' },
    ]);
    expect(parseMobileMarkdownInlines('![空格](docs/a b.png) ![括号](artifacts/build(1).png)')).toEqual([
      { type: 'image', alt: '空格', url: 'docs/a b.png' },
      { type: 'text', text: ' ' },
      { type: 'image', alt: '括号', url: 'artifacts/build(1).png' },
    ]);
  });

  it('continues scanning after commented or escaped image examples', () => {
    expect(parseMobileMarkdownInlines(
      '\\![示例](https://example.com/old.png) 实图 ![结果](https://example.com/new.png)',
    ).filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: '结果', url: 'https://example.com/new.png' },
    ]);
    expect(parseMobileMarkdownInlines(
      '<!-- ![示例](docs/old.png) --> 实图 ![结果](docs/new.png)',
    ).filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: '结果', url: 'docs/new.png' },
    ]);
  });

  it('converts safe raw HTML img tags and keeps only whitelisted attributes', () => {
    expect(parseMobileMarkdownInlines('<img src="https://example.com/b.png" width="150" onerror="alert(1)">')).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/b.png', width: 150 },
    ]);
    expect(parseMobileMarkdownInlines("<img src='https://example.com/c.png' alt='房源图' width='120' height='90'/>")).toEqual([
      { type: 'image', alt: '房源图', url: 'https://example.com/c.png', width: 120, height: 90 },
    ]);
    expect(parseMobileMarkdownInlines('<img src="https://example.com/d.png?a=1&amp;b=2" width="abc">')).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/d.png?a=1&b=2' },
    ]);
  });

  it('keeps unsafe img tags and arbitrary HTML as plain text', () => {
    expect(parseMobileMarkdownInlines('<img src="javascript:alert(1)">')).toEqual([
      { type: 'text', text: '<img src="javascript:alert(1)">' },
    ]);
    expect(parseMobileMarkdownInlines('<img src="file:///etc/passwd">')).toEqual([
      { type: 'text', text: '<img src="file:///etc/passwd">' },
    ]);
    expect(parseMobileMarkdownInlines('<script>alert(1)</script>')).toEqual([
      { type: 'text', text: '<script>alert(1)</script>' },
    ]);
  });

  it('rejects img tags nested inside other HTML tags (standalone-only policy)', () => {
    const nested = parseMobileMarkdownInlines('<div><img src="https://example.com/a.png"></div>');
    expect(nested.some((inline) => inline.type === 'image')).toBe(false);
    const linked = parseMobileMarkdownInlines('<a href="https://example.com"><img src="https://example.com/a.png"></a>');
    expect(linked.some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<img src="https://example.com/a.png"> <img src="https://example.com/b.png">')).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/a.png' },
      { type: 'text', text: ' ' },
      { type: 'image', alt: '', url: 'https://example.com/b.png' },
    ]);
    expect(parseMobileMarkdownInlines('前 <img src="https://example.com/c.png"> 后')).toEqual([
      { type: 'text', text: '前 ' },
      { type: 'image', alt: '', url: 'https://example.com/c.png' },
      { type: 'text', text: ' 后' },
    ]);
    const underscored = parseMobileMarkdownInlines('<foo_bar><img src="https://example.com/a.png"></foo_bar>');
    expect(underscored.some((inline) => inline.type === 'image')).toBe(false);
    const namespaced = parseMobileMarkdownInlines('<svg:svg><img src="https://example.com/a.png"></svg:svg>');
    expect(namespaced.some((inline) => inline.type === 'image')).toBe(false);
  });

  it('ignores markdown images inside HTML comments but keeps siblings outside', () => {
    expect(parseMobileMarkdownInlines('<!-- ![隐藏](https://example.com/a.png) -->')
      .some((inline) => inline.type === 'image')).toBe(false);
    const mixed = parseMobileMarkdownInlines('![可见](https://example.com/b.png) <!-- ![隐藏](https://example.com/a.png) -->');
    const images = mixed.filter((inline) => inline.type === 'image');
    expect(images).toEqual([{ type: 'image', alt: '可见', url: 'https://example.com/b.png' }]);
    expect(parseMobileMarkdownInlines('<!-- ![隐藏](https://example.com/a.png)')
      .some((inline) => inline.type === 'image')).toBe(false);
  });

  it('keeps cindy-remote-media urls as literal text (no mobile resolver support)', () => {
    expect(parseMobileMarkdownInlines('![图](cindy-remote-media://host/a.png)')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<img src="cindy-remote-media://host/a.png">')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('![图](xdt-file://workspace/a.png)')).toEqual([
      { type: 'image', alt: '图', url: 'xdt-file://workspace/a.png' },
    ]);
  });

  it('rejects markdown images wrapped by raw HTML blocks (same policy as raw img)', () => {
    const wrapped = parseMobileMarkdownInlines('<div>\n![hidden](https://example.com/a.png)\n</div>');
    expect(wrapped.some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<!DOCTYPE html> ![x](https://example.com/a.png)')
      .some((inline) => inline.type === 'image')).toBe(false);
  });

  it('does not let comment contents trigger segment-level rejection', () => {
    expect(parseMobileMarkdownInlines('<!-- <div>note</div> --> ![visible](https://example.com/a.png)')
      .filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: 'visible', url: 'https://example.com/a.png' },
    ]);
    expect(parseMobileMarkdownInlines('<div>note</div> ![hidden](https://example.com/a.png)')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<!-- <div>note</div> --> <img src="https://example.com/b.png">')
      .filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/b.png' },
    ]);
    expect(parseMobileMarkdownInlines('<!-- <img src="https://example.com/a.png"> --> 后文')
      .some((inline) => inline.type === 'image')).toBe(false);
  });

  it('carries HTML comment state across blank-line separated blocks', () => {
    const commented = ['<!--', '', '![hidden](https://example.com/a.png)', '', '-->'].join('\n');
    expect(collectMobileMarkdownImages(commented)).toEqual([]);
    const afterClose = ['<!--', '', '-->', '', '![visible](https://example.com/b.png)'].join('\n');
    expect(collectMobileMarkdownImages(afterClose)).toEqual([
      { type: 'image', alt: 'visible', url: 'https://example.com/b.png' },
    ]);
    const closesMidBlock = ['<!--', '', '尾注 --> ![visible](https://example.com/c.png)'].join('\n');
    expect(collectMobileMarkdownImages(closesMidBlock)).toEqual([
      { type: 'image', alt: 'visible', url: 'https://example.com/c.png' },
    ]);
    const htmlInComment = ['<!--', '', '<img src="https://example.com/d.png">', '', '-->'].join('\n');
    expect(collectMobileMarkdownImages(htmlInComment)).toEqual([]);
  });

  it('tracks comment state per table row, not per table', () => {
    const rows = [
      '| 图 | 备注 |',
      '| --- | --- |',
      '| ![可见一](https://example.com/1.png) | 正常 |',
      '| 开始 <!-- | 注释开启 |',
      '| ![隐藏](https://example.com/2.png) | 注释中 |',
      '| --> 结束 | 注释闭合 |',
      '| ![可见二](https://example.com/3.png) | 恢复 |',
    ].join('\n');
    expect(collectMobileMarkdownImages(rows).map((image) => image.url)).toEqual([
      'https://example.com/1.png',
      'https://example.com/3.png',
    ]);
  });


  it('does not reject images because of escaped literal HTML markers', () => {
    expect(parseMobileMarkdownInlines('\\<div> example \\</div> ![visible](https://example.com/a.png)')
      .filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: 'visible', url: 'https://example.com/a.png' },
    ]);
    expect(parseMobileMarkdownInlines('\\<div> 示例 <img src="https://example.com/b.png">')
      .some((inline) => inline.type === 'image')).toBe(true);
    expect(parseMobileMarkdownInlines('<div> example </div> ![hidden](https://example.com/a.png)')
      .some((inline) => inline.type === 'image')).toBe(false);
  });

  it('does not let literal comment markers inside code spans poison image matching', () => {
    expect(parseMobileMarkdownInlines('用法 `<!--` 之后 ![可见](https://example.com/b.png)')).toEqual([
      { type: 'text', text: '用法 ' },
      { type: 'code', text: '<!--' },
      { type: 'text', text: ' 之后 ' },
      { type: 'image', alt: '可见', url: 'https://example.com/b.png' },
    ]);
    const blocks = parseMobileMarkdown('用法 `<!--` 说明\n\n![可见](https://example.com/c.png)');
    const inlines = blocks.flatMap((block) => (
      block.type === 'paragraph' || block.type === 'heading' || block.type === 'blockquote' || block.type === 'list_item'
        ? block.inlines
        : []
    ));
    expect(inlines.filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: '可见', url: 'https://example.com/c.png' },
    ]);
    expect(collectMobileMarkdownImages('<!--\n\n![隐藏](https://example.com/a.png)\n\n-->')).toEqual([]);
  });

  it('parses xdt scheme markdown images as non-direct images (MCP contract)', () => {
    expect(parseMobileMarkdownInlines('![附件图](xdt-image://cache/jira-1.png)')).toEqual([
      { type: 'image', alt: '附件图', url: 'xdt-image://cache/jira-1.png' },
    ]);
    expect(parseMobileMarkdownInlines('<img src="XDT-IMAGE://cache/a.png">')).toEqual([
      { type: 'image', alt: '', url: 'xdt-image://cache/a.png' },
    ]);
    expect(isMobileMarkdownImageDirectUrl('https://example.com/a.png')).toBe(true);
    expect(isMobileMarkdownImageDirectUrl('xdt-image://cache/a.png')).toBe(false);
  });

  it('parses cindy-media blob markdown images as non-direct images (媒体总仓新地址)', () => {
    expect(parseMobileMarkdownInlines('![生成图](cindy-media://blobs/aa11bb22cc33.png)')).toEqual([
      { type: 'image', alt: '生成图', url: 'cindy-media://blobs/aa11bb22cc33.png' },
    ]);
    expect(parseMobileMarkdownInlines('<img src="CINDY-MEDIA://blobs/a.png">')).toEqual([
      { type: 'image', alt: '', url: 'cindy-media://blobs/a.png' },
    ]);
    expect(isMobileMarkdownImageDirectUrl('cindy-media://blobs/a.png')).toBe(false);
  });

  it('parses remote images with standard optional titles without exposing Markdown source', () => {
    for (const url of ['cindy-media://blobs/a.png', 'xdt-image://cache/a.png', 'https://example.com/shot(1).png']) {
      for (const destination of [`${url} "真实截图"`, `${url} '截图'`, `${url} (截图)`, `<${url}> "截图"`]) {
        expect(parseMobileMarkdownInlines(`![验收](${destination})`)).toEqual([
          { type: 'image', alt: '验收', url },
        ]);
      }
    }
    expect(parseMobileMarkdownInlines('![x](javascript:alert(1) "title")').some((inline) => inline.type === 'image')).toBe(false);
  });

  it('rejects img-prefixed non-img tags exactly (img must be followed by whitespace, / or >)', () => {
    expect(parseMobileMarkdownInlines('<img-wrapper src="https://example.com/a.png">')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<img-wrapper><img src="https://example.com/a.png"></img-wrapper>')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<img src="https://example.com/a.png"/>')).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/a.png' },
    ]);
  });

  it('keeps sibling markdown images when benign inline tags appear in the segment', () => {
    expect(parseMobileMarkdownInlines('对比结果 <br> ![图](https://example.com/a.png)')
      .filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: '图', url: 'https://example.com/a.png' },
    ]);
    expect(parseMobileMarkdownInlines('<b>加粗</b> <sub>注</sub> ![图](https://example.com/b.png)')
      .some((inline) => inline.type === 'image')).toBe(true);
    expect(parseMobileMarkdownInlines('<br/> <img src="https://example.com/c.png">')
      .some((inline) => inline.type === 'image')).toBe(true);
    expect(parseMobileMarkdownInlines('<a href="https://example.com">x</a> ![图](https://example.com/d.png)')
      .some((inline) => inline.type === 'image')).toBe(false);
  });

  it('does not treat custom tags with benign prefixes as benign', () => {
    expect(parseMobileMarkdownInlines('<b-card><img src="https://example.com/a.png"></b-card>')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<br-wrapper>![x](https://example.com/a.png)</br-wrapper>')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<br/> <b class="x">粗</b> ![图](https://example.com/b.png)')
      .some((inline) => inline.type === 'image')).toBe(true);
  });

  it('carries comment state across table cells within one row', () => {
    const blocks = parseMobileMarkdown([
      '| a | b | c | d |',
      '| --- | --- | --- | --- |',
      '| start <!-- | ![hidden](https://example.com/a.png) | --> 尾 | ![visible](https://example.com/b.png) |',
    ].join('\n'));
    const table = blocks[0];
    if (table.type !== 'table') throw new Error('expected table');
    const images = table.rows[0].cells.flat().filter((inline) => inline.type === 'image');
    expect(images).toEqual([
      { type: 'image', alt: 'visible', url: 'https://example.com/b.png' },
    ]);
  });

  it('honors backslash-escaped markdown image markers', () => {
    expect(parseMobileMarkdownInlines('示例:\\![alt](https://example.com/a.png)')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('反斜杠字面:\\\\![图](https://example.com/b.png)')
      .filter((inline) => inline.type === 'image')).toEqual([
      { type: 'image', alt: '图', url: 'https://example.com/b.png' },
    ]);
    expect(parseMobileMarkdownInlines('示范:\\<img src="https://example.com/c.png">')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('反斜杠字面:\\\\<img src="https://example.com/d.png">')
      .some((inline) => inline.type === 'image')).toBe(true);
  });

  it('parses markdown images with uppercase scheme and normalizes it (greptile P1)', () => {
    expect(parseMobileMarkdownInlines('![图](HTTPS://example.com/a.png)')).toEqual([
      { type: 'image', alt: '图', url: 'https://example.com/a.png' },
    ]);
  });

  it('rejects img conversion when the segment contains wrapping non-img HTML with text between', () => {
    const wrapped = parseMobileMarkdownInlines('<div>caption <img src="https://example.com/a.png"> more</div>');
    expect(wrapped.some((inline) => inline.type === 'image')).toBe(false);
    const linkWrapped = parseMobileMarkdownInlines('<a href="https://example.com">看 <img src="https://example.com/a.png"> 图</a>');
    expect(linkWrapped.some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<https://example.com> <img src="https://example.com/a.png">')
      .some((inline) => inline.type === 'image')).toBe(true);
    expect(parseMobileMarkdownInlines('用 `<div>` 布局,示例 <img src="https://example.com/a.png">')
      .some((inline) => inline.type === 'image')).toBe(true);
    expect(parseMobileMarkdownInlines('<!-- <img src="https://example.com/a.png"> -->')
      .some((inline) => inline.type === 'image')).toBe(false);
    expect(parseMobileMarkdownInlines('<!DOCTYPE html> <img src="https://example.com/a.png">')
      .some((inline) => inline.type === 'image')).toBe(false);
  });

  it('normalizes uppercase url scheme in html img src', () => {
    expect(parseMobileMarkdownInlines('<img src="HTTPS://example.com/A.png">')).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/A.png' },
    ]);
  });

  it('does not convert img markup inside code spans and code blocks', () => {
    expect(parseMobileMarkdownInlines('`<img src="https://example.com/x.png">`')).toEqual([
      { type: 'code', text: '<img src="https://example.com/x.png">' },
    ]);
    expect(parseMobileMarkdown([
      '```html',
      '<img src="https://example.com/y.png">',
      '```',
    ].join('\n'))).toEqual([
      {
        type: 'code',
        key: 'code:0:0',
        language: 'html',
        text: '<img src="https://example.com/y.png">',
      },
    ]);
  });

  it('parses images inside table cells (desktop PR #410 scenario)', () => {
    const blocks = parseMobileMarkdown([
      '| 图片 | 名称 |',
      '| --- | --- |',
      '| <img src="https://example.com/h1.jpg" width="150"> | 房源一 |',
    ].join('\n'));
    expect(blocks).toHaveLength(1);
    const table = blocks[0];
    if (table.type !== 'table') throw new Error('expected table block');
    expect(table.rows[0].cells[0]).toEqual([
      { type: 'image', alt: '', url: 'https://example.com/h1.jpg', width: 150 },
    ]);
  });

  it('collects body images from paragraphs and table cells, skipping code blocks', () => {
    expect(collectMobileMarkdownImages([
      '开头 ![一](https://example.com/1.png)',
      '',
      '| 图 | 名 |',
      '| --- | --- |',
      '| <img src="https://example.com/2.jpg" width="150"> | 二 |',
      '',
      '```html',
      '<img src="https://example.com/code.png">',
      '```',
    ].join('\n'))).toEqual([
      { type: 'image', alt: '一', url: 'https://example.com/1.png' },
      { type: 'image', alt: '', url: 'https://example.com/2.jpg', width: 150 },
    ]);
    expect(collectMobileMarkdownImages('纯文本消息')).toEqual([]);
  });

  it('clamps streaming thumbnail size including extreme declared aspect ratios', () => {
    expect(mobileMarkdownInlineImageSize({ type: 'image', alt: '', url: 'https://e.com/a.png' }))
      .toEqual({ width: 150, height: 113 });
    expect(mobileMarkdownInlineImageSize({ type: 'image', alt: '', url: 'https://e.com/a.png', width: 120, height: 90 }))
      .toEqual({ width: 120, height: 90 });
    expect(mobileMarkdownInlineImageSize({ type: 'image', alt: '', url: 'https://e.com/a.png', width: 150, height: 9999 }))
      .toEqual({ width: 150, height: 220 });
    expect(mobileMarkdownInlineImageSize({ type: 'image', alt: '', url: 'https://e.com/a.png', width: 9999, height: 10 }))
      .toEqual({ width: 220, height: 1 });
    expect(mobileMarkdownInlineImageSize({ type: 'image', alt: '', url: 'https://e.com/a.png', height: 9999 }))
      .toEqual({ width: 150, height: 220 });
  });

  it('derives image titles from alt or url filename', () => {
    expect(mobileMarkdownImageTitle('https://example.com/a.png', '部署截图')).toBe('部署截图');
    expect(mobileMarkdownImageTitle('https://example.com/pics/b%20c.png?x=1')).toBe('b c.png');
    expect(mobileMarkdownImageTitle('https://example.com/')).toBe('图片');
  });









  it('tokenizes bare and explicit session deep links as inline links', () => {
    const url = 'xdt-maker://session/03e0c22d-19db-4ac5-814f-1ea04040b471?message=m1';
    expect(parseMobileMarkdownInlines(`看 ${url}。收尾`)).toEqual([
      { type: 'text', text: '看 ' },
      { type: 'link', text: url, url },
      { type: 'text', text: '。收尾' },
    ]);
    expect(parseMobileMarkdownInlines(`[会话](${url}) 后文`)).toEqual([
      { type: 'link', text: '会话', url },
      { type: 'text', text: ' 后文' },
    ]);
    expect(parseMobileMarkdownInlines(`see ${url}.`)).toEqual([
      { type: 'text', text: 'see ' },
      { type: 'link', text: url, url },
      { type: 'text', text: '.' },
    ]);
  });

  it('keeps session deep links literal inside inline and fenced code', () => {
    const url = 'cindy://session/session-a?message=message-a';
    expect(parseMobileMarkdownInlines(`\`${url}\` then ${url}`)).toEqual([
      { type: 'code', text: url },
      { type: 'text', text: ' then ' },
      { type: 'link', text: url, url },
    ]);
    expect(parseMobileMarkdown(['```text', url, '```'].join('\n'))).toEqual([
      { type: 'code', key: 'code:0:0', language: 'text', text: url },
    ]);
  });

  it('tokenizes bare and explicit project deep links as inline links (review P1)', () => {
    const url = 'xdt-maker://project/%2FUsers%2Fdash%2FCode%2FTools%2Fxdt-maker';
    expect(parseMobileMarkdownInlines(`[主仓](${url}) 后文`)).toEqual([
      { type: 'link', text: '主仓', url },
      { type: 'text', text: ' 后文' },
    ]);
    expect(parseMobileMarkdownInlines(`项目在 ${url} 这里`)).toEqual([
      { type: 'text', text: '项目在 ' },
      { type: 'link', text: url, url },
      { type: 'text', text: ' 这里' },
    ]);
    expect(parseMobileMarkdownInlines('xdt-maker://other/foo')).toEqual([
      { type: 'text', text: 'xdt-maker://other/foo' },
    ]);
  });

  it('keeps sentence punctuation after a bare project link as text (review P2)', () => {
    const url = 'xdt-maker://project/%2FUsers%2Fdash%2FCode%2FTools%2Fxdt-maker';
    expect(parseMobileMarkdownInlines(`see ${url}.`)).toEqual([
      { type: 'text', text: 'see ' },
      { type: 'link', text: url, url },
      { type: 'text', text: '.' },
    ]);
    expect(parseMobileMarkdownInlines(`${url}. 后文`)).toEqual([
      { type: 'link', text: url, url },
      { type: 'text', text: '. 后文' },
    ]);
  });

  it('leaves legacy project links with raw delimiters as plain text (review P2)', () => {
    expect(parseMobileMarkdownInlines('xdt-maker://project/%2Ftmp%2Ffoo(copy)')).toEqual([
      { type: 'text', text: 'xdt-maker://project/%2Ftmp%2Ffoo(copy)' },
    ]);
    expect(parseMobileMarkdownInlines("xdt-maker://project/%2FJohn's%20Repo")).toEqual([
      { type: 'text', text: "xdt-maker://project/%2FJohn's%20Repo" },
    ]);
  });







  it('preserves balanced parentheses in markdown image urls', () => {
    expect(parseMobileMarkdownInlines('![截图](https://example.com/screenshot(1).png)')).toEqual([
      { type: 'image', alt: '截图', url: 'https://example.com/screenshot(1).png' },
    ]);
    expect(parseMobileMarkdownInlines('![v2](https://example.com/dir_(v2)/a.png)')).toEqual([
      { type: 'image', alt: 'v2', url: 'https://example.com/dir_(v2)/a.png' },
    ]);
  });







});

describe('parseMobileMarkdown srcLines 选项', () => {
  it('开启时每块带源码起始行(段落取首行,不是 flush 行)', () => {
    const blocks = parseMobileMarkdown([
      '# 标题',
      '',
      '第一段',
      '跨两行',
      '',
      '- 列表项',
      '',
      '> 引用',
      '',
      '```ts',
      'const a = 1;',
      '```',
    ].join('\n'), { srcLines: true });
    expect(blocks.map((b) => [b.type, b.srcLine])).toEqual([
      ['heading', 0],
      ['paragraph', 2],
      ['list_item', 5],
      ['blockquote', 7],
      ['code', 9],
    ]);
  });

  it('默认关闭:输出形状与既有消费方一致(无 srcLine 字段)', () => {
    const blocks = parseMobileMarkdown('段落');
    expect('srcLine' in blocks[0]).toBe(false);
  });
});

describe('local path links(文件 chip 链路的链接形态)', () => {
  it('[label](/abs/path) 解析为 link inline(URL 保留行号后缀)', () => {
    expect(parseMobileMarkdownInlines('见 [README.md](/Users/me/proj/README.md:17) 补充')).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'link', text: 'README.md', url: '/Users/me/proj/README.md:17' },
      { type: 'text', text: ' 补充' },
    ]);
  });

  it('相对路径 / Windows 路径 / file:// 同样解析', () => {
    expect(parseMobileMarkdownInlines('[入口](src/App.tsx)')).toEqual([
      { type: 'link', text: '入口', url: 'src/App.tsx' },
    ]);
    expect(parseMobileMarkdownInlines('[配置](C:\\proj\\a.json)')).toEqual([
      { type: 'link', text: '配置', url: 'C:\\proj\\a.json' },
    ]);
    expect(parseMobileMarkdownInlines('[本地](file:///Users/me/a.md)')).toEqual([
      { type: 'link', text: '本地', url: 'file:///Users/me/a.md' },
    ]);
  });

  it('http / 会话深链不受影响,mailto 等 scheme 仍保持字面', () => {
    expect(parseMobileMarkdownInlines('[站点](https://x.com/a.ts)')).toEqual([
      { type: 'link', text: '站点', url: 'https://x.com/a.ts' },
    ]);
    expect(parseMobileMarkdownInlines('[联系](mailto:a@b.com)')).toEqual([
      { type: 'text', text: '[联系](mailto:a@b.com)' },
    ]);
  });

  it('带可选 title 的本地链接完整成链,不被裸路径 matcher 拆成三段', () => {
    expect(parseMobileMarkdownInlines('见 [源码](src/App.ts "实现") 的实现')).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'link', text: '源码', url: 'src/App.ts' },
      { type: 'text', text: ' 的实现' },
    ]);
    expect(parseMobileMarkdownInlines("[配置](src/a.json '说明')")).toEqual([
      { type: 'link', text: '配置', url: 'src/a.json' },
    ]);
    expect(parseMobileMarkdownInlines('[配置](src/a.json (说明))')).toEqual([
      { type: 'link', text: '配置', url: 'src/a.json' },
    ]);
    expect(parseMobileMarkdownInlines('[图](<docs/a b.png>)')).toEqual([
      { type: 'link', text: '图', url: 'docs/a b.png' },
    ]);
  });

  it('keeps local destinations with unmatched parentheses inside angle brackets', () => {
    expect(parseMobileMarkdownInlines('[a](<docs/a)b.md>) [b](docs/a(b).md) [c](<docs/c(d.md>)')).toEqual([
      { type: 'link', text: 'a', url: 'docs/a)b.md' },
      { type: 'text', text: ' ' },
      { type: 'link', text: 'b', url: 'docs/a(b).md' },
      { type: 'text', text: ' ' },
      { type: 'link', text: 'c', url: 'docs/c(d.md' },
    ]);
  });

  it('recovers after incomplete destinations and falls back to plain paths before a newline', () => {
    const unfinished = '[draft](<notes'.repeat(4096) + '\n';
    expect(parseMobileMarkdownInlines(unfinished + '[file](<docs/a.md)\n[next](<docs/b.md>)')).toEqual([
      { type: 'text', text: unfinished },
      { type: 'link', text: 'file', url: '<docs/a.md' },
      { type: 'text', text: '\n' },
      { type: 'link', text: 'next', url: 'docs/b.md' },
    ]);
  });

  it('uses the last matching title opener and preserves an escaped closing quote', () => {
    const path = 'docs/' + 'draft "part '.repeat(1024) + 'a.md';
    expect(parseMobileMarkdownInlines(`[file](${path}\t"chapter \\"one\\"")`)).toEqual([
      { type: 'link', text: 'file', url: path },
    ]);
    const incomplete = path + ' "notes\\"';
    expect(parseMobileMarkdownInlines(`[file](${incomplete})`)).toEqual([
      { type: 'link', text: 'file', url: incomplete },
    ]);
    expect(parseMobileMarkdownInlines("![photo](docs/a.png 'a \\'caption\\'')")).toEqual([
      { type: 'image', alt: 'photo', url: 'docs/a.png' },
    ]);
  });

  it('非路径形状的 [x](y) 保持字面文本', () => {
    expect(parseMobileMarkdownInlines('数组 [1](2) 形态')).toEqual([
      { type: 'text', text: '数组 [1](2) 形态' },
    ]);
  });

  it('![alt](/abs.png) 图片语法由本地图片能力接管,不被链接规则吞掉', () => {
    expect(parseMobileMarkdownInlines('![图](/Users/me/a.png)')).toEqual([
      { type: 'image', alt: '图', url: '/Users/me/a.png' },
    ]);
  });
});

describe('bare file paths(正文纯文本形态)', () => {

  it('句中裸路径切成 link,前后纯文本保留', () => {
    expect(parseMobileMarkdownInlines('见 src/App.tsx 第 20 行')).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'link', text: 'src/App.tsx', url: 'src/App.tsx', bare: true },
      { type: 'text', text: ' 第 20 行' },
    ]);
  });

  it('绝对路径 / 行号后缀 / 一段多条', () => {
    expect(parseMobileMarkdownInlines('图在 /Users/me/out/hero.png')).toEqual([
      { type: 'text', text: '图在 ' },
      { type: 'link', text: '/Users/me/out/hero.png', url: '/Users/me/out/hero.png', bare: true },
    ]);
    expect(parseMobileMarkdownInlines('见 src/App.tsx:42 那行')).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'link', text: 'src/App.tsx:42', url: 'src/App.tsx:42', bare: true },
      { type: 'text', text: ' 那行' },
    ]);
    expect(parseMobileMarkdownInlines('对比 a/b.ts 和 c/d.ts')).toEqual([
      { type: 'text', text: '对比 ' },
      { type: 'link', text: 'a/b.ts', url: 'a/b.ts', bare: true },
      { type: 'text', text: ' 和 ' },
      { type: 'link', text: 'c/d.ts', url: 'c/d.ts', bare: true },
    ]);
  });

  it('裸文件名不识别(严于 inline code:反引号是作者的显式格式信号)', () => {
    expect(parseMobileMarkdownInlines('改一下 package.json 配置')).toEqual([
      { type: 'text', text: '改一下 package.json 配置' },
    ]);
    expect(parseMobileMarkdownInlines('改一下 `package.json` 配置')).toEqual([
      { type: 'text', text: '改一下 ' },
      { type: 'code', text: 'package.json' },
      { type: 'text', text: ' 配置' },
    ]);
  });

  it('inline code 里的路径仍归 code,不被裸路径抢走', () => {
    expect(parseMobileMarkdownInlines('见 `src/App.tsx` 那个')).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'code', text: 'src/App.tsx' },
      { type: 'text', text: ' 那个' },
    ]);
  });

  it('markdown 链接 / 图片形态不被裸路径抢走(标签里含路径也不拆)', () => {
    expect(parseMobileMarkdownInlines('[src/App.tsx](/abs/src/App.tsx)')).toEqual([
      { type: 'link', text: 'src/App.tsx', url: '/abs/src/App.tsx' },
    ]);
    expect(parseMobileMarkdownInlines('![图](/Users/me/a.png)')).toEqual([
      { type: 'image', alt: '图', url: '/Users/me/a.png' },
    ]);
  });

  it('裸 URL 不被切出内部路径段', () => {
    expect(parseMobileMarkdownInlines('图在 https://x.com/a/b.png 这里')).toEqual([
      { type: 'text', text: '图在 ' },
      { type: 'link', text: 'https://x.com/a/b.png', url: 'https://x.com/a/b.png' },
      { type: 'text', text: ' 这里' },
    ]);
  });

  it('未闭合反引号不构成 code span,裸路径照常识别(与桌面 remark 同口径)', () => {
    expect(parseMobileMarkdownInlines('见 `src/App.tsx 还没闭合')).toEqual([
      { type: 'text', text: '见 `' },
      { type: 'link', text: 'src/App.tsx', url: 'src/App.tsx', bare: true },
      { type: 'text', text: ' 还没闭合' },
    ]);
  });

  it('HTML 注释里的裸路径不识别(桌面侧注释是 html 节点、插件看不到)', () => {
    expect(parseMobileMarkdownInlines('<!-- 见 src/App.tsx -->')).toEqual([
      { type: 'text', text: '<!-- 见 src/App.tsx -->' },
    ]);
    expect(parseMobileMarkdownInlines('<!-- a/b.ts --> 但 c/d.ts 要改')).toEqual([
      { type: 'text', text: '<!-- a/b.ts --> 但 ' },
      { type: 'link', text: 'c/d.ts', url: 'c/d.ts', bare: true },
      { type: 'text', text: ' 要改' },
    ]);
  });

  it('跨块注释状态同样压制(段起点仍在上一块开启的注释里)', () => {
    expect(parseMobileMarkdownInlines('见 src/App.tsx --> 之后 c/d.ts', true)).toEqual([
      { type: 'text', text: '见 src/App.tsx --> 之后 ' },
      { type: 'link', text: 'c/d.ts', url: 'c/d.ts', bare: true },
    ]);
  });

  it('标签标记内部的路径不识别(属性值命中会拆坏标签结构)', () => {
    expect(parseMobileMarkdownInlines('<span title="src/App.tsx">x</span>')).toEqual([
      { type: 'text', text: '<span title="src/App.tsx">x</span>' },
    ]);
    expect(parseMobileMarkdownInlines('<img src="docs/a.png" alt="x">')).toEqual([
      { type: 'text', text: '<img src="docs/a.png" alt="x">' },
    ]);
  });

  it('属性值里合法的 `>` 不截断标签区间(守卫的覆盖面要等于它声称的范围)', () => {
    expect(parseMobileMarkdownInlines('<span title="a > src/App.tsx">x</span>')).toEqual([
      { type: 'text', text: '<span title="a > src/App.tsx">x</span>' },
    ]);
    expect(parseMobileMarkdownInlines("<img src=\"a.png\" alt='b > docs/c.png'>")).toEqual([
      { type: 'text', text: "<img src=\"a.png\" alt='b > docs/c.png'>" },
    ]);
    expect(parseMobileMarkdownInlines('<span title="x > src/App.tsx')).toEqual([
      { type: 'text', text: '<span title="x > ' },
      { type: 'link', text: 'src/App.tsx', url: 'src/App.tsx', bare: true },
    ]);
  });

  it('元素内容里的路径照常识别(与既有 strong / code / 裸 URL matcher 同口径)', () => {
    expect(parseMobileMarkdownInlines('<div>src/App.tsx</div>')).toEqual([
      { type: 'text', text: '<div>' },
      { type: 'link', text: 'src/App.tsx', url: 'src/App.tsx', bare: true },
      { type: 'text', text: '</div>' },
    ]);
    expect(parseMobileMarkdownInlines('<div>**加粗**</div>')).toEqual([
      { type: 'text', text: '<div>' },
      { type: 'strong', text: '加粗' },
      { type: 'text', text: '</div>' },
    ]);
  });

  it('散文里的 `<` 不构成标签区间,不影响路径识别', () => {
    expect(parseMobileMarkdownInlines('若 a < b 则看 src/App.tsx')).toEqual([
      { type: 'text', text: '若 a < b 则看 ' },
      { type: 'link', text: 'src/App.tsx', url: 'src/App.tsx', bare: true },
    ]);
  });

  it('被强调包裹的路径同样识别,带外层强调标记(与桌面 remark 在 strong 子节点里 linkify 同口径)', () => {
    expect(parseMobileMarkdownInlines('**src/App.tsx**')).toEqual([
      { type: 'link', text: 'src/App.tsx', url: 'src/App.tsx', bare: true, marks: ['strong'] },
    ]);
  });

  it('标题 / 列表项 / 引用 / 表格单元格都走同一条分词', () => {
    expect(parseMobileMarkdown('## 见 src/a.ts')[0]).toMatchObject({
      type: 'heading',
      inlines: [
        { type: 'text', text: '见 ' },
        { type: 'link', text: 'src/a.ts', url: 'src/a.ts', bare: true },
      ],
    });
    expect(parseMobileMarkdown('- 改 src/a.ts')[0]).toMatchObject({
      type: 'list_item',
      inlines: [
        { type: 'text', text: '改 ' },
        { type: 'link', text: 'src/a.ts', url: 'src/a.ts', bare: true },
      ],
    });
    expect(parseMobileMarkdown('> 见 src/a.ts')[0]).toMatchObject({
      type: 'blockquote',
      inlines: [
        { type: 'text', text: '见 ' },
        { type: 'link', text: 'src/a.ts', url: 'src/a.ts', bare: true },
      ],
    });
  });

  it('代码围栏内是字面代码,不进 inline 分词', () => {
    expect(parseMobileMarkdown(['```', '见 src/App.tsx', '```'].join('\n'))).toEqual([
      { type: 'code', key: 'code:0:0', language: undefined, text: '见 src/App.tsx' },
    ]);
  });
});

describe('automatic Markdown image fetch scope', () => {
  const pathUrl = (file: string, extra = '') => `xdt-file://open?path=${encodeURIComponent(file)}${extra}`;

  it.each(['/private/photo.png', '/repo-other/photo.png', '/repo/../private/photo.png'])(
    'does not automatically fetch outside or escaping path %s', (file) => {
      expect(mobileMarkdownManagedImagePreviewUrl(file, '/repo')).toBeNull();
      expect(mobileMarkdownManagedImagePreviewUrl(pathUrl(file), '/repo')).toBeNull();
      expect(mobileMarkdownImageUrlForWorkdir(file, '/repo')).not.toBeNull();
    },
  );

  it('requires workdir for file previews but not for already managed media', () => {
    expect(mobileMarkdownManagedImagePreviewUrl(pathUrl('/repo/a.png'))).toBeNull();
    expect(mobileMarkdownManagedImagePreviewUrl('shot.png')).toBeNull();
    expect(mobileMarkdownManagedImagePreviewUrl('cindy-media://blobs/a.png')).toBe('cindy-media://blobs/a.png');
    expect(mobileMarkdownManagedImagePreviewUrl('xdt-image://session/a.png')).toBe('xdt-image://session/a.png');
  });

  it('overwrites supplied baseDir with the task root for Host realpath checks', () => {
    const result = mobileMarkdownManagedImagePreviewUrl(pathUrl('/repo/link/a.png', '&baseDir=%2F&baseDir=%2Fprivate'), '/repo', 'message:2');
    const parsed = new URL(result!);
    expect(parsed.searchParams.getAll('baseDir')).toEqual(['/repo']);
    expect(parsed.searchParams.get('path')).toBe('/repo/link/a.png');
    expect(parsed.searchParams.get('v')).toBe('message:2');
    expect(new URL(mobileMarkdownManagedImagePreviewUrl('out/a.png', '/repo')!).searchParams.get('baseDir')).toBe('/repo');
  });

  it('handles Windows separators and roots without treating neighboring directories as children', () => {
    const root = 'C:\\Repo';
    const preview = mobileMarkdownManagedImagePreviewUrl(pathUrl('c:\\repo\\out\\a.png'), root);
    expect(new URL(preview!).searchParams.get('baseDir')).toBe(root);
    expect(mobileMarkdownManagedImagePreviewUrl(pathUrl('C:\\Repo-other\\a.png'), root)).toBeNull();
    expect(mobileMarkdownManagedImagePreviewUrl(pathUrl('D:\\Repo\\a.png'), root)).toBeNull();
    expect(mobileMarkdownManagedImagePreviewUrl(pathUrl('C:\\Repo\\..\\private\\a.png'), root)).toBeNull();
  });

  it('keeps SSH task provenance and supplies the same remote root constraint', () => {
    const result = mobileMarkdownManagedImagePreviewUrl(pathUrl('/srv/work/out/a.png', '&remoteHostId=other&baseDir=%2F'), '/srv/work', 'm', 'host', 'task');
    const parsed = new URL(result!);
    expect(parsed.searchParams.get('remoteHostId')).toBe('host');
    expect(parsed.searchParams.get('sessionId')).toBe('task');
    expect(parsed.searchParams.get('baseDir')).toBe('/srv/work');
    expect(mobileMarkdownManagedImagePreviewUrl('a.png', '/srv/work', 'm', 'host')).toBeNull();
  });

  it('allows percent-encoded workspace paths while preserving the raw path for Host fallback', () => {
    const posixWorkdir = '/Users/demo/Library/Application Support/Cindy/workspace';
    const posixEncoded = '/Users/demo/Library/Application%20Support/Cindy/workspace/out/preview.png';
    for (const input of [posixEncoded, pathUrl(posixEncoded)]) {
      const result = mobileMarkdownManagedImagePreviewUrl(input, posixWorkdir, 'm1');
      expect(result).not.toBeNull();
      const parsed = new URL(result!);
      expect(parsed.searchParams.get('path')).toBe(posixEncoded);
      expect(parsed.searchParams.getAll('baseDir')).toEqual([posixWorkdir]);
      expect(parsed.searchParams.get('v')).toBe('m1');
    }

    const cjkWorkdir = '/Users/demo/图片 工作区';
    const cjkEncoded = '/Users/demo/%E5%9B%BE%E7%89%87%20%E5%B7%A5%E4%BD%9C%E5%8C%BA/out/shot.png';
    const cjkResult = mobileMarkdownManagedImagePreviewUrl(cjkEncoded, cjkWorkdir, 'm2', 'ssh-1', 'sess-1');
    expect(cjkResult).not.toBeNull();
    const cjkParsed = new URL(cjkResult!);
    expect(cjkParsed.searchParams.get('path')).toBe(cjkEncoded);
    expect(cjkParsed.searchParams.get('baseDir')).toBe(cjkWorkdir);
    expect(cjkParsed.searchParams.get('remoteHostId')).toBe('ssh-1');
    expect(cjkParsed.searchParams.get('sessionId')).toBe('sess-1');

    const winWorkdir = 'C:\\Users\\demo\\Application Support\\workspace';
    const winEncoded = 'C:\\Users\\demo\\Application%20Support\\workspace\\out\\preview.png';
    const winResult = mobileMarkdownManagedImagePreviewUrl(winEncoded, winWorkdir);
    expect(winResult).not.toBeNull();
    const winParsed = new URL(winResult!);
    expect(winParsed.searchParams.get('path')).toBe(winEncoded);
    expect(winParsed.searchParams.get('baseDir')).toBe(winWorkdir);
  });

  it('keeps literal percent filenames first and refuses double-decoded workspace prefixes', () => {
    const posixWorkdir = '/Users/demo/Library/Application Support/Cindy/workspace';
    const literalFile = `${posixWorkdir}/report%20final.png`;
    const literalResult = mobileMarkdownManagedImagePreviewUrl(literalFile, posixWorkdir);
    expect(literalResult).not.toBeNull();
    expect(new URL(literalResult!).searchParams.get('path')).toBe(literalFile);

    const percentWorkdir = '/tmp/100%20real/workspace';
    const percentFile = `${percentWorkdir}/shot.png`;
    const percentResult = mobileMarkdownManagedImagePreviewUrl(percentFile, percentWorkdir);
    expect(percentResult).not.toBeNull();
    expect(new URL(percentResult!).searchParams.get('path')).toBe(percentFile);

    const mixedLonePercent = '/Users/demo/Library/Application%20Support/Cindy/workspace/100%.png';
    const mixedResult = mobileMarkdownManagedImagePreviewUrl(mixedLonePercent, posixWorkdir);
    expect(mixedResult).not.toBeNull();
    expect(new URL(mixedResult!).searchParams.get('path')).toBe(mixedLonePercent);

    const doubleEncoded = '/Users/demo/Library/Application%2520Support/Cindy/workspace/preview.png';
    expect(mobileMarkdownManagedImagePreviewUrl(doubleEncoded, posixWorkdir)).toBeNull();
  });

  it.each([
    '/Users/demo/Library/Application%20Support/Cindy/workspace/%2e%2e/secret.png',
    '/Users/demo/Library/Application%20Support/Cindy/workspace/%2e/preview.png',
    '/Users/demo/Library/Application%20Support/Cindy/workspace/sub%2f..%2fsecret.png',
    '/Users/demo/Library/Application%20Support/Cindy/workspace/sub%5c..%5csecret.png',
    '/Users/demo/Library/Application%20Support/Cindy/workspace/a%00.png',
    '/Users/demo/Library/Application%20Support/Cindy/workspace/a%3ab.png',
    '/Users/demo/Library/Application%20Support/Cindy/workspace/%3f/a.png',
    '/Users/demo/Library/Application%20Support/Cindy/other/secret.png',
    '/Users/demo/Library/Application%20Support/Cindy/workspace-other/secret.png',
  ])('rejects unsafe or out-of-scope percent-encoded POSIX path %s', (candidate) => {
    const workdir = '/Users/demo/Library/Application Support/Cindy/workspace';
    expect(mobileMarkdownManagedImagePreviewUrl(candidate, workdir)).toBeNull();
    expect(mobileMarkdownManagedImagePreviewUrl(pathUrl(candidate), workdir)).toBeNull();
  });

  it.each([
    'C:\\Users\\demo\\Application%20Support\\workspace\\dir%20\\a.png',
    'C:\\Users\\demo\\Application%20Support\\workspace\\dir%2e\\a.png',
    'C:\\Users\\demo\\Application%20Support\\workspace\\a%3astream.png',
    'C:\\Users\\demo\\Application%20Support\\workspace\\%2e%2e\\secret.png',
    'C:\\Users\\demo\\Application%20Support\\workspace\\sub%5csecret.png',
    'C:\\Users\\demo\\Application%20Support\\workspace-other\\a.png',
  ])('rejects unsafe or out-of-scope percent-encoded Windows path %s', (candidate) => {
    const workdir = 'C:\\Users\\demo\\Application Support\\workspace';
    expect(mobileMarkdownManagedImagePreviewUrl(candidate, workdir)).toBeNull();
    expect(mobileMarkdownManagedImagePreviewUrl(pathUrl(candidate), workdir)).toBeNull();
  });

  it('handles malformed percent sequences without throwing', () => {
    const workdir = '/Users/demo/Library/Application Support/Cindy/workspace';
    const invalidDir = '/Users/demo/Library/Application%E0%A4%ASupport/Cindy/workspace/preview.png';
    const invalidHex = '/Users/demo/Library/Application%ZZSupport/Cindy/workspace/preview.png';
    const invalidLeaf = '/Users/demo/Library/Application%20Support/Cindy/workspace/%E0%A4%A.png';

    expect(() => mobileMarkdownManagedImagePreviewUrl(invalidDir, workdir)).not.toThrow();
    expect(mobileMarkdownManagedImagePreviewUrl(invalidDir, workdir)).toBeNull();
    expect(() => mobileMarkdownManagedImagePreviewUrl(invalidHex, workdir)).not.toThrow();
    expect(mobileMarkdownManagedImagePreviewUrl(invalidHex, workdir)).toBeNull();
    const leafResult = mobileMarkdownManagedImagePreviewUrl(invalidLeaf, workdir);
    expect(leafResult).not.toBeNull();
    expect(new URL(leafResult!).searchParams.get('path')).toBe(invalidLeaf);
  });
});

describe('groupMobileMarkdownSelectableBlocks', () => {

  const compactQuoteOptions = {
    includeBlockquotes: true,
    keepCompactQuotedTextTogether: true,
    maxTextRunBlocks: 12,
    maxTextRunInlineFragments: 20,
    maxTextRunUtf16Length: 1800,
  };
  const quoteWords = ['甲一', '甲二', '甲三', '甲四', '甲五', '甲六', '甲七', '甲八', '甲九', '甲十', '甲末'];
  const spacedQuote = '> ' + quoteWords.map(word => '**' + word + '**').join(' ');
  const numberedParagraphs = Array.from({ length: 12 }, (_, i) => '正文第' + (i + 1) + '段');
  const compactGroups = (text: string, options = compactQuoteOptions) =>
    groupMobileMarkdownSelectableBlocks(parseMobileMarkdown(text), options);

  it('keeps all eleven styled words inside a short Android quote in the same selectable container', () => {
    const groups = compactGroups(spacedQuote + '\n\n独立尾文');
    const first = groups[0];
    expect(first?.type).toBe('text_run');
    if (first.type !== 'text_run') throw new Error('expected selectable text');
    expect(first.blocks[0].inlines.map(inline => 'text' in inline ? inline.text : '').join('')).toBe(quoteWords.join(' '));
    expect(first.blocks[0].textRunContinuation).toBeUndefined();
  });

  it('keeps the last two short paragraphs after a leading quote in the same selectable container', () => {
    const groups = compactGroups(['> 引导引用', ...numberedParagraphs].join('\n\n'));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ type: 'text_run', blocks: [{type:'blockquote'}, ...numberedParagraphs.map(text => ({
      type: 'paragraph', inlines: [{text}],
    }))] });
  });

  it('keeps a short styled Android quote together when the message also contains complex blocks', () => {
    const groups = compactGroups(`${spacedQuote}\n\n独立尾文\n\n\`\`\`js\nconst a = 1;\n\`\`\``);
    expect(groups.map(group => group.type)).toEqual(['text_run', 'single']);
    const first = groups[0];
    if (first.type !== 'text_run') throw new Error('expected selectable text');
    expect(first.blocks).toHaveLength(2);
    expect(first.blocks[0]?.inlines.map(inline => 'text' in inline ? inline.text : '').join('')).toBe(quoteWords.join(' '));
  });

  it('keeps a short styled Android quote together when it directly borders a code block', () => {
    const groups = compactGroups(`${spacedQuote}\n\n\`\`\`js\nconst a = 1;\n\`\`\``);
    expect(groups.map(group => group.type)).toEqual(['text_run', 'single']);
    const first = groups[0];
    if (first.type !== 'text_run') throw new Error('expected selectable text');
    expect(first.blocks).toHaveLength(1);
    expect(first.blocks[0]?.type).toBe('blockquote');
    expect(first.blocks[0]?.inlines.map(inline => 'text' in inline ? inline.text : '').join('')).toBe(quoteWords.join(' '));
  });

  it('keeps a short multi-line styled Android quote in the same selectable container', () => {
    const quotedWords = quoteWords.map(word => `**${word}**`);
    const groups = compactGroups([
      `> ${quotedWords.slice(0, 6).join(' ')}`,
      `> ${quotedWords.slice(6).join(' ')}`,
      '',
      '独立尾文',
    ].join('\n'));
    expect(groups).toHaveLength(1);
    const first = groups[0];
    if (first.type !== 'text_run') throw new Error('expected selectable text');
    expect(first.blocks[0]?.inlines.map(inline => 'text' in inline ? inline.text : '').join('')).toBe(
      `${quoteWords.slice(0, 6).join(' ')}\n${quoteWords.slice(6).join(' ')}`,
    );
  });

  it('keeps a short styled Android quote with an adjacent heading and list in the same selectable container', () => {
    const groups = compactGroups(`## 标题\n\n- 列表项\n\n${spacedQuote}\n\n独立尾文`);
    expect(groups).toHaveLength(1);
    const first = groups[0];
    if (first.type !== 'text_run') throw new Error('expected selectable text');
    expect(first.blocks.map(block => block.type)).toEqual(['heading', 'list_item', 'blockquote', 'paragraph']);
  });

  it('keeps a short styled Android quote together when it borders a fallback image chip', () => {
    const groups = compactGroups(`${spacedQuote}\n\n图 ![图](shot.png) 说明`);
    expect(groups).toHaveLength(1);
    const first = groups[0];
    if (first.type !== 'text_run') throw new Error('expected selectable text');
    expect(first.blocks.map(block => block.type)).toEqual(['blockquote', 'paragraph']);
    expect(first.blocks[0]?.inlines.map(inline => 'text' in inline ? inline.text : '').join('')).toBe(quoteWords.join(' '));
  });

  it('keeps a short styled Android quote in one selectable block when the adjacent reply text is long', () => {
    const groups = compactGroups(`${spacedQuote}\n\n${'长'.repeat(260)}`);
    expect(groups.length).toBeGreaterThan(1);
    const quoteGroups = groups.filter(group => group.type === 'text_run'
      && group.blocks.some(block => block.type === 'blockquote'));
    expect(quoteGroups).toHaveLength(1);
    const quoteGroup = quoteGroups[0];
    if (quoteGroup.type !== 'text_run') throw new Error('expected selectable text');
    const quoteBlocks = quoteGroup.blocks.filter(block => block.type === 'blockquote');
    expect(quoteBlocks).toHaveLength(1);
    expect(quoteBlocks[0]?.inlines.map(inline => 'text' in inline ? inline.text : '').join('')).toBe(quoteWords.join(' '));
  });

  it('keeps ordinary grouping and large or complex quoted replies bounded', () => {
    const body = ['> 引用', ...numberedParagraphs].join('\n\n');
    expect(compactGroups(body, { ...compactQuoteOptions, keepCompactQuotedTextTogether: false }).length).toBeGreaterThan(1);
    expect(compactGroups(numberedParagraphs.concat('尾段').join('\n\n')).length).toBeGreaterThan(1);
    expect(compactGroups(body + '长'.repeat(260)).length).toBeGreaterThan(1);
    expect(compactGroups('> ' + Array.from({length:35}, () => '**词**').join(' ') + '\n\n尾段').length).toBeGreaterThan(1);
    expect(compactGroups(['> 引用', ...Array.from({length:20}, () => '段')].join('\n\n')).length).toBeGreaterThan(1);
    expect(compactGroups('> 引用\n\n![图](https://example.com/a.png)\n\n正文').map(g => g.type)).toEqual(['text_run','single','text_run']);
  });

  it('joins text across quotes only when requested and keeps preview and table boundaries', () => {
    const blocks = parseMobileMarkdown('前段\n换行\n\n> 引用\n> **第二行**\n\n- 尾项');
    expect(groupMobileMarkdownSelectableBlocks(blocks).map(group => group.type))
      .toEqual(['text_run', 'single', 'text_run']);
    const options = { includeBlockquotes: true };
    expect(groupMobileMarkdownSelectableBlocks(blocks, options)).toMatchObject([
      { type: 'text_run', blocks: [{ type: 'paragraph' }, { type: 'blockquote' }, { type: 'list_item' }] },
    ]);
    const previews = parseMobileMarkdown('开头\n\n> ![图](https://example.com/a.png)\n\n结束\n\n| A | B |\n| --- | --- |\n| a | b |');
    expect(groupMobileMarkdownSelectableBlocks(previews, options).map(group => group.type))
      .toEqual(['text_run', 'single', 'text_run', 'single']);
  });

  it('counts a quote marker once when splitting a long selectable quote', () => {
    const groups = groupMobileMarkdownSelectableBlocks(parseMobileMarkdown('> 1234567890'), {
      includeBlockquotes: true, maxTextRunUtf16Length: 6,
    });
    expect(groups).toMatchObject([
      { type: 'text_run', blocks: [{ type: 'blockquote', inlines: [{ text: '1234' }] }] },
      { type: 'text_run', textRunContinuation: true, blocks: [{ type: 'blockquote', inlines: [{ text: '567890' }] }] },
    ]);
  });

  it('keeps fallback image chips and surrounding paragraphs in the selectable text run', () => {
    const blocks = parseMobileMarkdown('前段\n\n正文 ![图](shot.png) 结尾\n\n后段');
    for (const imageRendersPreview of [() => false, (image: { url: string }) => mobileMarkdownManagedImagePreviewUrl(image.url) !== null]) {
      const groups = groupMobileMarkdownSelectableBlocks(blocks, { imageRendersPreview });
      expect(groups).toHaveLength(1);
      expect(groups[0].type).toBe('text_run');
    }
  });

  it('separates actual managed previews while keeping outside-workdir chips selectable', () => {
    const imageRendersPreview = (image: { url: string }) => mobileMarkdownManagedImagePreviewUrl(image.url, '/repo') !== null;
    const groups = groupMobileMarkdownSelectableBlocks(
      parseMobileMarkdown('前段\n\n![图](shot.png)\n\n说明 ![外部图](/private/photo.png) 结尾'),
      { imageRendersPreview },
    );
    expect(groups.map((group) => group.type)).toEqual(['text_run', 'single', 'text_run']);
  });
  it('merges consecutive text blocks into one run so native selection can cross paragraphs', () => {
    const blocks = parseMobileMarkdown([
      '# 标题',
      '',
      '第一段',
      '',
      '- 列表项 A',
      '- 列表项 B',
      '',
      '```',
      'code',
      '```',
      '',
      '第二段',
    ].join('\n'));
    const groups = groupMobileMarkdownSelectableBlocks(blocks);
    expect(groups.map((group) => group.type)).toEqual(['text_run', 'single', 'text_run']);
    const firstRun = groups[0];
    if (firstRun.type !== 'text_run') throw new Error('expected text_run');
    expect(firstRun.blocks.map((block) => block.type)).toEqual([
      'heading', 'paragraph', 'list_item', 'list_item',
    ]);
  });

  it('keeps blocks with direct inline images out of text runs', () => {
    const blocks = parseMobileMarkdown('前一段\n\n![图](https://example.com/a.png)\n\n后一段');
    const groups = groupMobileMarkdownSelectableBlocks(blocks);
    const kinds = groups.map((group) => group.type);
    expect(kinds.filter((kind) => kind === 'single').length).toBeGreaterThanOrEqual(1);
    for (const group of groups) {
      if (group.type !== 'single') continue;
      const hasImage = 'inlines' in group.block
        && group.block.inlines.some((inline) => inline.type === 'image');
      const isComplex = group.block.type === 'code' || group.block.type === 'table' || group.block.type === 'mermaid';
      expect(hasImage || isComplex).toBe(true);
    }
  });

  it('can bound text runs by block count for tall native selectable text views', () => {
    const blocks = parseMobileMarkdown([
      '# 标题',
      '',
      '第一段',
      '',
      '- 列表项 A',
      '- 列表项 B',
      '',
      '第二段',
    ].join('\n'));
    const groups = groupMobileMarkdownSelectableBlocks(blocks, { maxTextRunBlocks: 2 });
    expect(groups.map((group) => group.type)).toEqual(['text_run', 'text_run', 'text_run']);
    expect(groups.map((group) => (group.type === 'text_run' ? group.blocks.length : 0))).toEqual([2, 2, 1]);
  });

  it('can bound text runs by rendered inline text length', () => {
    const blocks = parseMobileMarkdown([
      '短段',
      '',
      '这是一段超过阈值的正文',
      '',
      '尾段',
    ].join('\n'));
    const groups = groupMobileMarkdownSelectableBlocks(blocks, { maxTextRunUtf16Length: 8 });
    expect(groups.map((group) => group.type)).toEqual(['text_run', 'text_run', 'text_run']);
    expect(groups.map((group) => (group.type === 'text_run' ? group.blocks.length : 0))).toEqual([1, 1, 2]);
  });

  it('can bound one native text run by inline fragment count', () => {
    const blocks = [{
      type: 'paragraph' as const,
      key: 'paragraph:0',
      inlines: Array.from({ length: 7 }, (_, index) => ({
        type: 'strong' as const,
        text: String(index),
      })),
    }];
    const groups = groupMobileMarkdownSelectableBlocks(blocks, {
      maxTextRunInlineFragments: 3,
    });
    const chunks = groups.flatMap((group) => (group.type === 'text_run' ? group.blocks : []));

    expect(groups.map((group) => group.type)).toEqual(['text_run', 'text_run', 'text_run']);
    expect(chunks.map((block) => block.inlines.length)).toEqual([3, 3, 1]);
    expect(chunks.map((block) => block.textRunContinuation === true)).toEqual([false, true, true]);
    expect(chunks.flatMap((block) => block.inlines).map((inline) => (
      inline.type === 'image' ? inline.alt : inline.text
    )).join('')).toBe('0123456');
  });

  it('counts inline fragments across adjacent text blocks', () => {
    const blocks = Array.from({ length: 5 }, (_, index) => ({
      type: 'paragraph' as const,
      key: `paragraph:${index}`,
      inlines: [{ type: 'text' as const, text: String(index) }],
    }));
    const groups = groupMobileMarkdownSelectableBlocks(blocks, {
      maxTextRunInlineFragments: 2,
    });

    expect(groups.map((group) => (
      group.type === 'text_run' ? group.blocks.length : 0
    ))).toEqual([2, 2, 1]);
  });

  it('counts rendered block separators when bounding text runs by text length', () => {
    const blocks = parseMobileMarkdown(['aaaa', '', 'bbbb'].join('\n'));
    const groups = groupMobileMarkdownSelectableBlocks(blocks, { maxTextRunUtf16Length: 8 });

    expect(groups.map((group) => group.type)).toEqual(['text_run', 'text_run']);
    expect(groups.map((group) => (group.type === 'text_run' ? group.blocks.length : 0))).toEqual([1, 1]);
  });

  it('splits a single oversized text block by rendered inline text length', () => {
    const blocks = parseMobileMarkdown('a'.repeat(21));
    const groups = groupMobileMarkdownSelectableBlocks(blocks, { maxTextRunUtf16Length: 8 });
    expect(groups.map((group) => group.type)).toEqual(['text_run', 'text_run', 'text_run']);

    const chunks = groups.flatMap((group) => (group.type === 'text_run' ? group.blocks : []));
    expect(chunks.map((block) => (
      block.inlines.map((inline) => (inline.type === 'image' ? inline.alt : inline.text)).join('')
    ))).toEqual([
      'a'.repeat(8),
      'a'.repeat(8),
      'a'.repeat(5),
    ]);
    expect(chunks.map((block) => block.textRunContinuation === true)).toEqual([false, true, true]);
    expect(groups.map((group) => (
      group.type === 'text_run' && group.textRunContinuation === true
    ))).toEqual([false, true, true]);
  });

  it('does not split surrogate pairs when a limit falls before an emoji', () => {
    const text = `${'a'.repeat(7)}😀b`;
    const blocks = parseMobileMarkdown(text);
    const groups = groupMobileMarkdownSelectableBlocks(blocks, { maxTextRunUtf16Length: 8 });
    const chunks = groups.flatMap((group) => (group.type === 'text_run' ? group.blocks : []));

    const chunkText = chunks.map((block) => (
      block.inlines.map((inline) => (inline.type === 'image' ? inline.alt : inline.text)).join('')
    ));
    expect(chunkText).toEqual(['a'.repeat(7), '😀b']);
    expect(chunkText.join('')).toBe(text);
  });

  it('keeps managed image previews out of selectable text runs without splitting oversized alt text', () => {
    const alt = 'a'.repeat(MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH + 21);
    const blocks = parseMobileMarkdown(`![${alt}](docs/local-image.png)`);
    const groups = groupMobileMarkdownSelectableBlocks(blocks, {
      maxTextRunUtf16Length: 1800,
      imageRendersPreview: (image) => mobileMarkdownManagedImagePreviewUrl(image.url, '/repo') !== null,
    });
    const imageInlines = blocks.flatMap((block) => 'inlines' in block ? block.inlines.filter((inline) => inline.type === 'image') : []);

    expect(groups.map((group) => group.type)).toEqual(['single']);
    expect(imageInlines).toHaveLength(1);
    expect(imageInlines[0]).toMatchObject({ alt, url: 'docs/local-image.png' });
    expect(mobileMarkdownImageAltChipText(imageInlines[0].alt)).toHaveLength(
      MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH,
    );
    expect(mobileMarkdownImageAltChipText(imageInlines[0].alt).endsWith('…')).toBe(true);
  });

  it('does not split surrogate pairs when truncating oversized image alt chip text', () => {
    const alt = `${'a'.repeat(MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH - 1)}😀b`;
    const chipText = mobileMarkdownImageAltChipText(alt);

    expect(chipText).toHaveLength(MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH);
    expect(chipText).toBe(`${'a'.repeat(MOBILE_MARKDOWN_IMAGE_ALT_CHIP_MAX_UTF16_LENGTH - 1)}…`);
    expect(chipText).not.toContain('\uD83D');
    expect(chipText).not.toContain('\uDE00');
  });

  it('counts rendered list marker spaces when splitting long list items', () => {
    const blocks = parseMobileMarkdown('- abcdefghij');
    const groups = groupMobileMarkdownSelectableBlocks(blocks, { maxTextRunUtf16Length: 8 });
    const chunks = groups.flatMap((group) => (group.type === 'text_run' ? group.blocks : []));

    expect(chunks.map((block) => (
      block.inlines.map((inline) => (inline.type === 'image' ? inline.alt : inline.text)).join('')
    ))).toEqual(['abcdef', 'ghij']);
    expect(chunks.map((block) => block.textRunContinuation === true)).toEqual([false, true]);
  });

  it('treats fractional text run limits below one as disabled', () => {
    const blocks = parseMobileMarkdown(['first', '', 'second'].join('\n'));
    const groups = groupMobileMarkdownSelectableBlocks(blocks, {
      maxTextRunBlocks: 0.5,
      maxTextRunUtf16Length: 0.5,
      maxTextRunInlineFragments: 0.5,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0].type).toBe('text_run');
    if (groups[0].type !== 'text_run') throw new Error('expected text_run');
    expect(groups[0].blocks).toHaveLength(2);
  });
});

describe('LaTeX math(块级 $$ 围栏与 inline $ 定界符)', () => {
  it('多行 $$ 围栏 → math 块', () => {
    expect(parseMobileMarkdown('$$\nE = mc^2\n$$')).toEqual([
      { type: 'math', key: 'math:0:0', text: 'E = mc^2' },
    ]);
  });

  it('LaTeX 双反斜线后仍闭合 display math，保留公式和后续段落（含行号与增量入口）', () => {
    const source = String.raw`$$a \\
b\\$$

后续段落`;
    const expected = [
      { type: 'math', key: 'math:0:0', srcLine: 0, text: String.raw`a \\
b\\` },
      {
        type: 'paragraph',
        key: 'p:4:1',
        srcLine: 3,
        inlines: [{ type: 'text', text: '后续段落' }],
      },
    ];

    const parsed = parseMobileMarkdownDocument(source, { srcLines: true });
    expect(parsed.blocks).toEqual(expected);
    expect(parsed.ranges.map(({ startLine, endLineExclusive }) => [startLine, endLineExclusive]))
      .toEqual([[0, 2], [3, 4]]);
    const prefix = String.raw`开头

$$a \\
b\\$$`;
    const previous = parseMobileMarkdownDocument(prefix);
    const appended = parseMobileMarkdownIncremental(`${previous.source}\n\n后续段落`, previous);
    expect(appended.incremental).toBe(true);
    expect(appended.blocks).toEqual(parseMobileMarkdownDocument(appended.source).blocks);
    expect(parseMobileMarkdown(source)).toEqual([
      { type: 'math', key: 'math:0:0', text: String.raw`a \\
b\\` },
      { type: 'paragraph', key: 'p:4:1', inlines: [{ type: 'text', text: '后续段落' }] },
    ]);

    const oddEscape = String.raw`$$a
b\$$
still math
$$

仍在公式后`;
    const oddParsed = parseMobileMarkdown(oddEscape);
    expect(oddParsed.map((block) => block.type)).toEqual(['math', 'paragraph']);
    expect(oddParsed[0]).toMatchObject({ type: 'math', text: String.raw`a
b\$$
still math` });
    expect(oddParsed[1]).toMatchObject({ type: 'paragraph' });
  });

  it('单行 $$x$$ 独占一行 → math 块', () => {
    const blocks = parseMobileMarkdown('前文\n$$\\int_0^1 x dx$$\n后文');
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'math', 'paragraph']);
    expect(blocks[1]).toMatchObject({ type: 'math', text: '\\int_0^1 x dx' });
  });

  it('\\[...\\] 经归一化后成为 math 块(共用 normalizeMathDelimiters)', () => {
    const blocks = parseMobileMarkdown('推导:\n\\[\nx = 1\n\\]');
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'math']);
    expect(blocks[1]).toMatchObject({ type: 'math', text: 'x = 1' });
  });

  it('未闭合 $$ 围栏(streaming 中途)按原文段落展示,不升级 math 块', () => {
    const blocks = parseMobileMarkdown('$$\n\\frac{1}{2}');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: 'paragraph' });
    const closed = parseMobileMarkdown('$$\n\\frac{1}{2}\n$$');
    expect(closed).toEqual([{ type: 'math', key: 'math:0:0', text: '\\frac{1}{2}' }]);
  });

  it('空 $$ 围栏不产出 math 块,保持原文段落(规避空公式占位文案)', () => {
    const blocks = parseMobileMarkdown('$$\n\n$$');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: 'paragraph' });
  });

  it('code fence 内的 $$ 行不开 math 围栏', () => {
    const blocks = parseMobileMarkdown('```\n$$\nnot math\n$$\n```');
    expect(blocks.map((block) => block.type)).toEqual(['code']);
  });

  it('inline $x$ → math inline;\\(x\\) 归一化后同形态', () => {
    expect(parseMobileMarkdownInlines('质能方程 $E=mc^2$ 成立')).toEqual([
      { type: 'text', text: '质能方程 ' },
      { type: 'math', text: 'E=mc^2' },
      { type: 'text', text: ' 成立' },
    ]);
    const blocks = parseMobileMarkdown('圆面积 \\(A = \\pi r^2\\) 公式');
    expect(blocks[0]).toMatchObject({
      type: 'paragraph',
      inlines: [
        { type: 'text', text: '圆面积 ' },
        { type: 'math', text: 'A = \\pi r^2' },
        { type: 'text', text: ' 公式' },
      ],
    });
  });

  it('inline $$x$$ 双 dollar 行内形态 → math inline', () => {
    expect(parseMobileMarkdownInlines('说明 $$a+b$$ 结束')).toEqual([
      { type: 'text', text: '说明 ' },
      { type: 'math', text: 'a+b' },
      { type: 'text', text: ' 结束' },
    ]);
  });

  it('货币文本不误判:$5 和 $10(闭合 $ 前是空白 / 后是数字)', () => {
    expect(parseMobileMarkdownInlines('价格在 $5 和 $10 之间')).toEqual([
      { type: 'text', text: '价格在 $5 和 $10 之间' },
    ]);
  });

  it('公式体内的 * / _ 不被强调规则拆走', () => {
    expect(parseMobileMarkdownInlines('$a_1 * b_2$')).toEqual([
      { type: 'math', text: 'a_1 * b_2' },
    ]);
  });

  it('货币 + code span 混排不跨 code 边界配对:$10 …`$HOME`(模拟器实捉)', () => {
    expect(parseMobileMarkdownInlines('价格在 $5 和 $10 之间;环境变量 `$HOME`;结束')).toEqual([
      { type: 'text', text: '价格在 $5 和 $10 之间;环境变量 ' },
      { type: 'code', text: '$HOME' },
      { type: 'text', text: ';结束' },
    ]);
  });

  it('inline code 里的 $ 不进公式:`$HOME`', () => {
    expect(parseMobileMarkdownInlines('用 `$HOME` 变量')).toEqual([
      { type: 'text', text: '用 ' },
      { type: 'code', text: '$HOME' },
      { type: 'text', text: ' 变量' },
    ]);
  });

  it('math 块不进 text_run 合并组(独立渲染)', () => {
    const blocks = parseMobileMarkdown('段落一\n$$\nx=1\n$$\n段落二');
    const groups = groupMobileMarkdownSelectableBlocks(blocks);
    expect(groups.map((group) => group.type)).toEqual(['text_run', 'single', 'text_run']);
  });

  it('同行多个 $$a$$ + $$b$$ 不被贪婪吞成单个 math 块', () => {
    const blocks = parseMobileMarkdown('$$a = 1$$ + $$b = 2$$');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: 'paragraph',
      inlines: [
        { type: 'math', text: 'a = 1' },
        { type: 'text', text: ' + ' },
        { type: 'math', text: 'b = 2' },
      ],
    });
  });

  it('首尾行带内容的跨行 $$ 围栏正确识别为 math 块,未闭合流式仍保段落', () => {
    const streaming = parseMobileMarkdown('$$ \\Delta z = f(x, y) - f(0, 0)\n= 0 \\cdot x');
    expect(streaming).toHaveLength(1);
    expect(streaming[0]).toMatchObject({ type: 'paragraph' });

    const closed = parseMobileMarkdown('$$ \\Delta z = f(x, y) - f(0, 0)\n= 0 \\cdot x + 0 \\cdot y + o(\\rho) $$');
    expect(closed).toEqual([
      {
        type: 'math',
        key: 'math:0:0',
        text: '\\Delta z = f(x, y) - f(0, 0)\n= 0 \\cdot x + 0 \\cdot y + o(\\rho)',
      },
    ]);
  });

  it('转义方括号链接在表格、有序列表与货币混排中保持完整结构(双端一致)', () => {
    const md = [
      '| 类别 | 数量 | 说明与代表项 |',
      '| --- | ---: | --- |',
      '| 过期定时任务 | 10 | `torchlight2` 旧巡检，如 [\\[Schedule\\] PR 审查](cindy://session/s1?device=d1)、[\\[Schedule\\] 每日汇总](cindy://session/s2?device=d1) 等 |',
      '',
      '1. [NAS管理](cindy://session/s3)（11-20）',
      '2. [\\[飞书·Cindy·CRT鸣谢添加感谢zkyo创意\\] 805a77](cindy://session/s4)（10-21）',
      '3. [新西兰公司年报缴纳指南](cindy://session/s5)（10-11）— GST（$11,629.25）付款码 `GST31032027` 与 [码头泊位](cindy://session/s6) NZ$5M。',
    ].join('\n');

    const blocks = parseMobileMarkdown(md);
    expect(blocks.map((block) => block.type)).toEqual([
      'table',
      'list_item',
      'list_item',
      'list_item',
    ]);

    const table = blocks[0];
    if (table.type !== 'table') throw new Error('expected table');
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0].cells[2]).toEqual([
      { type: 'code', text: 'torchlight2' },
      { type: 'text', text: ' 旧巡检，如 ' },
      { type: 'link', text: '[Schedule] PR 审查', url: 'cindy://session/s1?device=d1' },
      { type: 'text', text: '、' },
      { type: 'link', text: '[Schedule] 每日汇总', url: 'cindy://session/s2?device=d1' },
      { type: 'text', text: ' 等' },
    ]);

    const item2 = blocks[2];
    if (item2.type !== 'list_item') throw new Error('expected list_item');
    expect(item2.inlines).toEqual([
      { type: 'link', text: '[飞书·Cindy·CRT鸣谢添加感谢zkyo创意] 805a77', url: 'cindy://session/s4' },
      { type: 'text', text: '（10-21）' },
    ]);

    const item3 = blocks[3];
    if (item3.type !== 'list_item') throw new Error('expected list_item');
    expect(item3.inlines).toEqual([
      { type: 'link', text: '新西兰公司年报缴纳指南', url: 'cindy://session/s5' },
      { type: 'text', text: '（10-11）— GST（$11,629.25）付款码 ' },
      { type: 'code', text: 'GST31032027' },
      { type: 'text', text: ' 与 ' },
      { type: 'link', text: '码头泊位', url: 'cindy://session/s6' },
      { type: 'text', text: ' NZ$5M。' },
    ]);
  });

  it('移动端链接 label 支持转义方括号、平衡嵌套方括号、行内代码方括号与本地路径链接, 异常大量括号保持线性', () => {
    expect(
      parseMobileMarkdownInlines(
        '见 [[WIP] 文档](https://example.com/a)、[`arr[0`](https://example.com/b)、[`arr]0`](https://example.com/c) 和 [\\[RFC\\] `arr[0` 源码](src/a.ts "标题")',
      ),
    ).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'link', text: '[WIP] 文档', url: 'https://example.com/a' },
      { type: 'text', text: '、' },
      { type: 'link', text: '`arr[0`', url: 'https://example.com/b' },
      { type: 'text', text: '、' },
      { type: 'link', text: '`arr]0`', url: 'https://example.com/c' },
      { type: 'text', text: ' 和 ' },
      { type: 'link', text: '[RFC] `arr[0` 源码', url: 'src/a.ts' },
    ]);

    const nestedNonLocal = '['.repeat(5000) + '](not-a-path)'.repeat(5000);
    const nestedHttp = '['.repeat(5000) + '](https://example.com/a)'.repeat(200);
    const started = Date.now();
    parseMobileMarkdownInlines(nestedNonLocal);
    parseMobileMarkdownInlines(nestedHttp);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('title 剥离不得灾难性回溯(ReDoS)', () => {
  it('未闭合引号 + 长反斜杠串:必须线性完成', () => {
    const payload = `[x](a "${'\\'.repeat(46)}`;
    const started = Date.now();
    parseMobileMarkdownInlines(payload);
    expect(Date.now() - started, 'title 剥离出现灾难性回溯').toBeLessThan(1000);
  });

  it('合法 title 仍被正确剥离(修法未改变功能)', () => {
    expect(parseMobileMarkdownInlines('见 [说明](/abs/a.md "标题") 补充')).toEqual([
      { type: 'text', text: '见 ' },
      { type: 'link', text: '说明', url: '/abs/a.md' },
      { type: 'text', text: ' 补充' },
    ]);
  });
});

it('prepares paragraph image guards once while preserving formatted text and images', () => {
  const source = '**one** `two` **three** `four` ![photo](https://example.invalid/a.png)';
  const replace = String.prototype.replace;
  let fullSourcePasses = 0;
  const spy = vi.spyOn(String.prototype, 'replace').mockImplementation(function (this: string, ...args: Parameters<typeof replace>) {
    if (String(this) === source) fullSourcePasses += 1;
    return Reflect.apply(replace, this, args);
  });
  try {
    const parsed = parseMobileMarkdownInlines(source);
    expect(parsed.filter(token => token.type !== 'text')).toEqual([
      { type: 'strong', text: 'one' }, { type: 'code', text: 'two' },
      { type: 'strong', text: 'three' }, { type: 'code', text: 'four' },
      { type: 'image', alt: 'photo', url: 'https://example.invalid/a.png' },
    ]);
    expect(fullSourcePasses).toBeLessThanOrEqual(4);
  } finally { spy.mockRestore(); }
});

it('normalizes a pending bare URL once and still discovers the following URL', () => {
  const source = '**one** `two` **three** `four` https://example.invalid/a。 https://example.invalid/b!';
  const urlIndex = source.indexOf('https:');
  const slice = String.prototype.slice;
  let prefixScans = 0;
  const spy = vi.spyOn(String.prototype, 'slice').mockImplementation(function (this: string, start?: number, end?: number) {
    if (String(this) === source && start === 0 && end === urlIndex) prefixScans += 1;
    return Reflect.apply(slice, this, [start, end]);
  });
  try {
    const parsed = parseMobileMarkdownInlines(source);
    expect(parsed.slice(-4)).toEqual([
      { type: 'link', text: 'https://example.invalid/a', url: 'https://example.invalid/a' },
      { type: 'text', text: '。 ' },
      { type: 'link', text: 'https://example.invalid/b', url: 'https://example.invalid/b' },
      { type: 'text', text: '!' },
    ]);
    expect(prefixScans).toBeLessThanOrEqual(2);
  } finally { spy.mockRestore(); }
});

it('bounds repeated suffix searches while keeping text, links and images', () => {
  const source = '**one** `two` '.repeat(30) + '![photo](https://example.invalid/a.png) after src/end.ts';
  const exec = RegExp.prototype.exec;
  let searchedCharacters = 0;
  const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, input: string) {
    const from = this.lastIndex;
    const match = Reflect.apply(exec, this, [input]);
    if (input === source && this.global) searchedCharacters += (match ? match.index + match[0].length : source.length) - from;
    return match;
  });
  try {
    const parsed = parseMobileMarkdownInlines(source);
    expect(parsed.filter(token => token.type === 'strong')).toHaveLength(30);
    expect(parsed.filter(token => token.type === 'code')).toHaveLength(30);
    expect(parsed.slice(-3)).toEqual([
      { type: 'image', alt: 'photo', url: 'https://example.invalid/a.png' },
      { type: 'text', text: ' after ' },
      { type: 'link', text: 'src/end.ts', url: 'src/end.ts', bare: true },
    ]);
    expect(searchedCharacters).toBeLessThan(source.length * 20);
  } finally { spy.mockRestore(); }
});

it.each([
  ['**a**_b_', [{ type: 'strong', text: 'a' }, { type: 'text', text: '_b_' }]],
  ['`a`$b$', [{ type: 'code', text: 'a' }, { type: 'text', text: '$b$' }]],
  ['![a `b`](bad) then ![ok](src/a.png)', [
    { type: 'text', text: '![a ' }, { type: 'code', text: 'b' },
    { type: 'text', text: '](bad) then ' }, { type: 'image', alt: 'ok', url: 'src/a.png' },
  ]],
])('keeps overlapping and consumed-prefix rendering for %s', (source, expected) => {
  expect(parseMobileMarkdownInlines(source as string)).toEqual(expected);
});

it('validates a distant image once per paragraph without losing following images', () => {
  const url = 'https://example.invalid/pending.png';
  const source = '**one** `two` '.repeat(30) + `![photo](${url}) ![next](src/next.png)`;
  const replace = String.prototype.replace;
  let normalizations = 0;
  const spy = vi.spyOn(String.prototype, 'replace').mockImplementation(function (this: string, ...args: Parameters<typeof replace>) {
    if (String(this) === url) normalizations += 1;
    return Reflect.apply(replace, this, args);
  });
  try {
    const parsed = parseMobileMarkdownInlines(source);
    expect(parsed.filter(token => token.type === 'strong')).toHaveLength(30);
    expect(parsed.filter(token => token.type === 'code')).toHaveLength(30);
    expect(parsed.slice(-3)).toEqual([
      { type: 'image', alt: 'photo', url },
      { type: 'text', text: ' ' },
      { type: 'image', alt: 'next', url: 'src/next.png' },
    ]);
    expect(normalizations).toBeLessThanOrEqual(2);
  } finally { spy.mockRestore(); }
});

describe('nested mobile lists (#8603)', () => {
  const depths = (source: string) => parseMobileMarkdown(source).filter(b => b.type === 'list_item')
    .map(b => ('depth' in b ? b.depth : 0));
  it.each(['  ', '    ', '\t'])('preserves sibling and parent levels with %j indentation', indent => {
    const nested = `- A\n${indent}- B\n${indent}${indent}- C\n${indent}${indent}- D\n${indent}- E\n- F`;
    expect(depths(nested)).toEqual([0, 1, 2, 2, 1, 0]);
    expect(depths(nested.replace(/^[ \t]+/gm, ''))).toEqual([0, 0, 0, 0, 0, 0]);
  });
  it('retains mixed ordered/task nesting across blank-line incremental checkpoints', () => {
    const source = 'intro\n\n1. A\n\n    - [x] B\n\n        2) C\n    - D\n2. E\n\nafter\n\n- F';
    let result = parseMobileMarkdownIncremental('');
    for (let n = 1; n <= source.length; n++) {
      result = parseMobileMarkdownIncremental(source.slice(0, n), result);
      expect(result.blocks).toEqual(parseMobileMarkdownDocument(source.slice(0, n)).blocks);
    }
    expect(depths(source)).toEqual([0, 1, 2, 1, 0, 0]);
    expect(result.blocks.filter(b => b.type === 'list_item')[1]).toMatchObject({ checked: true });
  });
  it.each([
    ['continuation', '- A\n  - B\n    explanation\n  - C', [0, 1, 1]],
    ['loose paragraph', '- A\n\n  explanation\n\n  - B', [0, 1]],
    ['fence', '- A\n\n  ```text\nnot indented inside fence\n  ```\n\n  - B', [0, 1]],
    ['mermaid fence', '- A\n\n  ```mermaid\nflowchart LR\nA-->B\n  ```\n\n  - B', [0, 1]],
    ['quote', '- A\n\n  > explanation\n\n  - B', [0, 1]],
    ['ancestor continuation', '- A\n  - B\n    - C\n  explanation for A\n  - D', [0, 1, 2, 1]],
    ['exit through paragraph', '- A\n  - B\n\noutside\n\n  - new list', [0, 1, 0]],
    ['paragraph dedent', '- A\n\n  explanation\noutside\n\n  - new list', [0, 0]],
  ] as const)('retains only enclosing list context through %s', (_name, source, expected) => {
    expect(depths(source)).toEqual(expected);
    let result = parseMobileMarkdownIncremental('');
    for (let n = 1; n <= source.length; n++) {
      result = parseMobileMarkdownIncremental(source.slice(0, n), result);
      expect(result.blocks).toEqual(parseMobileMarkdownDocument(source.slice(0, n)).blocks);
    }
  });
});

it('includes nested prefixes in bounded native text runs without duplicating continuation markers', () => {
  const blocks = parseMobileMarkdown('- parent\n  12. child😀text');
  const groups = groupMobileMarkdownSelectableBlocks(blocks, { maxTextRunUtf16Length: 9 });
  const chunks = groups.flatMap(g => g.type === 'text_run' ? g.blocks : []);
  const rendered = chunks.map(b => {
    const prefix = b.type === 'list_item' && !b.textRunContinuation ? mobileMarkdownListMarkerText(b) : '';
    return { prefix, text: prefix + b.inlines.map(i => i.type === 'image' ? i.alt : i.text).join('') };
  });
  expect(rendered.map(r => r.text).join('')).toBe('• parent\u200312. child😀text');
  expect(rendered.every(r => r.text.length <= 9)).toBe(true);
  expect(rendered.filter(r => r.prefix.startsWith('\u2003'))).toHaveLength(1);
});

it('uses rendered nested-prefix offsets when quoting text with an emoji', () => {
  const blocks = parseMobileMarkdown('- A\n  - B😀C');
  const item = blocks[1];
  if (item.type !== 'list_item') throw new Error('list item expected');
  const prefix = mobileMarkdownListMarkerText(item);
  const rendered = prefix + item.inlines.map(i => i.type === 'image' ? i.alt : i.text).join('');
  expect(sliceRenderedSelection([rendered], prefix.length, rendered.length)).toBe('B😀C');
  expect(sliceRenderedSelection([rendered], 0, rendered.length)).toBe('\u2003◦ B😀C');
});

describe('streaming past a table', () => {
  const table = '| A | B |\n|---|---|\n| 1 | 2 |\n';
  it('does not copy the next section into a streaming or reopened table', () => {
    const prefix = table + '## Cost';
    const source = prefix + ' | Risk\n- Compare A | B';
    const streamed = parseMobileMarkdownIncremental(source, parseMobileMarkdownIncremental(prefix));
    const reopened = parseMobileMarkdownDocument(source);
    expect(streamed.blocks).toEqual(reopened.blocks);
    expect(streamed.blocks.map(block => block.type)).toEqual(['table', 'heading', 'list_item']);
    const first = streamed.blocks[0];
    if (first.type !== 'table') throw Error('missing table');
    expect(mobileMarkdownTableToTsv(first)).toBe('A\tB\n1\t2');
  });

  it('reuses a completed table after an unambiguous line and preserves following list ranges', () => {
    const old = parseMobileMarkdownIncremental(table + 'Notes\n- first');
    const next = parseMobileMarkdownIncremental(old.source + '\n- second', old);
    const full = parseMobileMarkdownDocument(next.source);
    expect(next.blocks[0]).toBe(old.blocks[0]);
    expect(next.blocks).toEqual(full.blocks);
    expect(next.ranges).toEqual(full.ranges);
    expect(next.parsedSourceUtf16Length).toBe(next.source.length - table.length);
  });

  it.each(['', 'another', 'another | cell', 'another\r'])('lets a partial line %s extend a table', line => {
    const old = parseMobileMarkdownIncremental(table + line);
    const text = old.source + ' | more |\n';
    const next = parseMobileMarkdownIncremental(text, old);
    expect(next.reusedBlockCount).toBe(0);
    expect(next.blocks).toEqual(parseMobileMarkdownDocument(text).blocks);
  });

  it('keeps parsing the table while an HTML comment continues beyond it', () => {
    const old = parseMobileMarkdownIncremental(table + '| x | <!-- open |\ntext\nmore');
    const next = parseMobileMarkdownIncremental(old.source + ' --> after', old);
    expect(next.reusedBlockCount).toBe(0);
    expect(next.blocks).toEqual(parseMobileMarkdownDocument(next.source).blocks);
  });

  it.each(['<br>', '<br/>', '<br />', '<BR>', '<Br />'])('parses %s as a line break only inside table cells', (tag) => {
    const blocks = parseMobileMarkdown(`| 头${tag}换 | 代码 |\n| --- | --- |\n| 第一行${tag}第二行 | \`<br>\` |\n\n正文${tag}不变`);
    const tableBlock = blocks.find((block) => block.type === 'table');
    expect(tableBlock?.type).toBe('table');
    if (tableBlock?.type !== 'table') throw new Error('missing table');
    expect(tableBlock.header[0]).toEqual([
      { type: 'text', text: '头' },
      { type: 'break', text: '\n' },
      { type: 'text', text: '换' },
    ]);
    expect(tableBlock.rows[0].cells[0]).toEqual([
      { type: 'text', text: '第一行' },
      { type: 'break', text: '\n' },
      { type: 'text', text: '第二行' },
    ]);
    expect(tableBlock.rows[0].cells[1]).toEqual([{ type: 'code', text: '<br>' }]);
    expect(mobileMarkdownTableToTsv(tableBlock)).toBe('头 换\t代码\n第一行 第二行\t<br>');
    const paragraph = blocks.find((block) => block.type === 'paragraph');
    expect(paragraph?.type === 'paragraph' && paragraph.inlines).toEqual([{ type: 'text', text: `正文${tag}不变` }]);
  });

  it('parses <br> inside formatted table cell spans while keeping escaped, attributed, and other HTML literal', () => {
    const blocks = parseMobileMarkdown(
      '| **粗<br>体** | \\<br> |\n| --- | --- |\n| <br onclick="alert(1)"> | </br> |\n| <script>alert(1)</script><br>ok | <!-- <br> --> |',
    );
    const tableBlock = blocks[0];
    if (tableBlock?.type !== 'table') throw new Error('missing table');
    expect(tableBlock.header[0]).toEqual([
      { type: 'strong', text: '粗' },
      { type: 'break', text: '\n' },
      { type: 'strong', text: '体' },
    ]);
    expect(tableBlock.header[1].some((inline) => inline.type === 'break')).toBe(false);
    expect(tableBlock.rows[0].cells[0].some((inline) => inline.type === 'break')).toBe(false);
    expect(tableBlock.rows[0].cells[1].some((inline) => inline.type === 'break')).toBe(false);
    expect(tableBlock.rows[1].cells[0]).toEqual([
      { type: 'text', text: '<script>alert(1)</script>' },
      { type: 'break', text: '\n' },
      { type: 'text', text: 'ok' },
    ]);
    expect(tableBlock.rows[1].cells[1].some((inline) => inline.type === 'break')).toBe(false);
  });

  it('ignores <br> nested inside HTML tag attributes while still breaking standalone <br> in the same cell', () => {
    const blocks = parseMobileMarkdown(
      '| 单元格 A | 单元格 B |\n| --- | --- |\n| <span title="a<br>b">x</span> | <img alt="<br>"> |\n| <a title=\'a<br>b\'>前<br>后</a> | `<span title="` <br> `">` |',
    );
    const tableBlock = blocks[0];
    if (tableBlock?.type !== 'table') throw new Error('missing table');
    expect(tableBlock.rows[0].cells[0]).toEqual([{ type: 'text', text: '<span title="a<br>b">x</span>' }]);
    expect(tableBlock.rows[0].cells[1]).toEqual([{ type: 'text', text: '<img alt="<br>">' }]);
    expect(tableBlock.rows[1].cells[0]).toEqual([
      { type: 'text', text: "<a title='a<br>b'>前" },
      { type: 'break', text: '\n' },
      { type: 'text', text: '后</a>' },
    ]);
    expect(tableBlock.rows[1].cells[1]).toEqual([
      { type: 'code', text: '<span title="' },
      { type: 'text', text: ' ' },
      { type: 'break', text: '\n' },
      { type: 'text', text: ' ' },
      { type: 'code', text: '">' },
    ]);
  });

  it('preserves enclosing HTML tag context for marked spans inside attributes and scales linearly on many <br> tags', () => {
    const attrBlocks = parseMobileMarkdown(
      '| 属性 | 嵌套 |\n| --- | --- |\n| <span title="*a<br>b*">x</span> | <span title="**_a<br>b_**">y</span> |',
    );
    const attrTable = attrBlocks[0];
    if (attrTable?.type !== 'table') throw new Error('missing table');
    expect(attrTable.rows[0].cells[0].some((inline) => inline.type === 'break')).toBe(false);
    expect(attrTable.rows[0].cells[1].some((inline) => inline.type === 'break')).toBe(false);

    const repeatedCell = Array.from({ length: 4000 }, (_, i) => `r${i}`).join('<br>');
    const bigBlocks = parseMobileMarkdown(`| col | b |\n| --- | --- |\n| ${repeatedCell} | ok |`);
    const bigTable = bigBlocks[0];
    if (bigTable?.type !== 'table') throw new Error('missing table');
    expect(bigTable.rows[0].cells[0].filter((inline) => inline.type === 'break')).toHaveLength(3999);
  });
});
