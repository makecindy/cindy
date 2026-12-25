import { describe, expect, it, vi } from 'vitest';
import { markdownPreviewText } from '../../../shared/markdownPreviewText';

vi.mock('../../../shared/markdownPreviewText', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../shared/markdownPreviewText')>();
  return { ...actual, markdownPreviewText: vi.fn(actual.markdownPreviewText) };
});

import { extractMessagePreview, finalizePlainPreview, sessionToCamel } from '../mapper';
import type { SessionRowWithCount } from '../mapper';

describe('sidebar Markdown preview', () => {
  it('reuses an unchanged preview and recomputes changes and role-specific output', () => {
    const marker = '\uE200cite\uE202turn99search0\uE201';
    const text = `**Cache regression** ${marker}`;
    const row = { createdAt: 1, updatedAt: 1, totalCostUsd: 0,
      listPreview: text, listPreviewRole: 'assistant' } as SessionRowWithCount;
    const before = vi.mocked(markdownPreviewText).mock.calls.length;
    expect(sessionToCamel(row).preview).toBe('Cache regression');
    expect(sessionToCamel(row).preview).toBe('Cache regression');
    expect(vi.mocked(markdownPreviewText).mock.calls.length - before).toBe(1);
    expect(sessionToCamel({ ...row, listPreview: '**Changed preview**' }).preview).toBe('Changed preview');
    expect(sessionToCamel({ ...row, listPreviewRole: 'user' }).preview).toBe(`Cache regression ${marker}`);
    expect(sessionToCamel(row).preview).toBe('Cache regression');
  });

  it('keeps both 1000-row active and archived preview buckets warm across alternating list refreshes', () => {
    const makeBucket = (prefix: string) =>
      Array.from({ length: 1000 }, (_, index) => ({
        createdAt: 1,
        updatedAt: 1,
        totalCostUsd: 0,
        listPreview: `**${prefix}** item ${index}`,
        listPreviewRole: 'assistant',
      }) as SessionRowWithCount);
    const active = makeBucket('ActiveBucketThrash');
    const archived = makeBucket('ArchivedBucketThrash');

    const firstStart = vi.mocked(markdownPreviewText).mock.calls.length;
    for (const row of active) expect(sessionToCamel(row).preview).toBeTruthy();
    for (const row of archived) expect(sessionToCamel(row).preview).toBeTruthy();
    expect(vi.mocked(markdownPreviewText).mock.calls.length - firstStart).toBe(2000);

    const secondStart = vi.mocked(markdownPreviewText).mock.calls.length;
    for (const row of active) expect(sessionToCamel(row).preview).toBeTruthy();
    for (const row of archived) expect(sessionToCamel(row).preview).toBeTruthy();
    expect(vi.mocked(markdownPreviewText).mock.calls.length - secondStart).toBe(0);
  });

  const markdown =
    '[PR #3943](https://github.com/makecindy/cindy/pull/3943) 已合并，CI 无失败、review 已通过。';
  const plain = 'PR #3943 已合并，CI 无失败、review 已通过。';

  it('keeps link labels and the conclusion in live and serialized previews', () => {
    expect(finalizePlainPreview(markdown, 'assistant')).toBe(plain);
    expect(extractMessagePreview(JSON.stringify(markdown), 'assistant')).toBe(plain);
    expect(extractMessagePreview(JSON.stringify({ text: markdown }), 'user')).toBe(plain);
  });

  it.each(['code', 'markdown'])('keeps a cindy-ui example literal inside a rich %s block', kind => {
    const example = JSON.stringify({
      version: 1, seq: 1, op: 'create', id: 'inner', kind: 'text', props: { text: '示例文字' },
    });
    const text = kind === 'code' ? example : ['```cindy-ui', example, '```'].join('\n');
    const source = ['```cindy-ui', JSON.stringify({
      version: 1, seq: 1, op: 'create', id: 'outer', kind, props: { language: 'cindy-ui', text },
    }), '```'].join('\n');
    expect(extractMessagePreview(JSON.stringify(source), 'assistant')).toBe(example);
    expect(sessionToCamel({
      createdAt: 1, updatedAt: 1, totalCostUsd: 0, listPreview: source, listPreviewRole: 'assistant',
    } as SessionRowWithCount).preview).toBe(example);
  });

  it('handles bracketed code spans that made the old link lexer backtrack', () => {
    const markdown = '[' + '`````a`````'.repeat(15) + ']';
    const expected = ('[' + ('a' + '`'.repeat(10)).repeat(14) + 'a]').slice(0, 140);
    expect(finalizePlainPreview(markdown, 'user')).toBe(expected);
    expect(extractMessagePreview(JSON.stringify({ text: markdown }), 'user')).toBe(expected);
  });

  it('normalizes existing raw cached previews on read', () => {
    const session = sessionToCamel({
      createdAt: 1,
      updatedAt: 1,
      totalCostUsd: 0,
      listPreview: markdown,
      listPreviewRole: 'assistant',
    } as SessionRowWithCount);
    expect(session.preview).toBe(plain);
  });

  it('counts readable characters rather than a long link destination', () => {
    const text = `看过了，[PR #4069](https://example.com/${'a'.repeat(250)}) 已修复。`;
    expect(finalizePlainPreview(text, 'assistant')).toBe('看过了，PR #4069 已修复。');
    expect(finalizePlainPreview(`**${'字'.repeat(160)}**`, 'assistant')).toBe('字'.repeat(140));
  });

  it.each([
    [
      '## 结果\n\n> **已完成**，`APPROVED / CLEAN`。\n- [x] 检查通过',
      '结果 已完成，APPROVED / CLEAN。 检查通过',
    ],
    [
      '[**PR**](https://example.com/a_(b)) 和 [文档][doc]\n\n[doc]: https://example.com',
      'PR 和 文档',
    ],
    [
      '![效果图](https://example.com/image.png)\n\n```ts\nconst ok = true;\n```',
      '效果图 const ok = true;',
    ],
    ['| 项目 | 状态 |\n| --- | --- |\n| CI | **通过** |', '项目 状态 CI 通过'],
    [
      'src/my_file.ts、foo_bar_baz、2 * 3、[普通括号]',
      'src/my_file.ts、foo_bar_baz、2 * 3、[普通括号]',
    ],
    ['尚未写完 **结果', '尚未写完 **结果'],
    ['<script>alert(1)</script>\n\n正文', '正文'],
    ['<img src="https://example.com/image.png" alt="效果图">', '效果图'],
    [
      '完成 <img src="cindy-media://blobs/image" alt="Light &amp; Dark"> 通过',
      '完成 Light & Dark 通过',
    ],
    ['<img src="javascript:alert(1)" alt="不支持的图片">', null],
    ['<img src="https://example.com/image.png">', null],
    ['<script><img src="https://example.com/image.png" alt="隐藏内容"></script>', null],
    ['![reference alt][image]\n\n[image]: https://example.com/image.png', 'reference alt'],
    ['&amp; &#x1f600; &lt;tag&gt;', '& 😀 <tag>'],
    ['---', null],
  ])('extracts readable content from %s', (text, expected) => {
    expect(finalizePlainPreview(text, 'assistant')).toBe(expected);
  });
});
it('uses component prose instead of internal operation JSON in answer previews', () => {
  const source = '```cindy-ui\n' + JSON.stringify({ seq: 1, op: 'create', id: 'heading', kind: 'heading', props: { text: '费用比较' } }) + '\n' + JSON.stringify({ seq: 2, op: 'create', id: 'stat', kind: 'stat', props: { label: '按年', value: 180, prefix: '¥' } }) + '\n' + JSON.stringify({ seq: 3, op: 'create', id: 'extra', kind: 'check', props: { label: '附加服务', default: false } }) + '\n```';
  const result = extractMessagePreview(JSON.stringify(source), 'assistant');
  expect(result).toContain('费用比较');
  expect(result).toContain('¥180');
  expect(result).not.toContain('"seq"');
  expect(result).toContain('☐ 附加服务');
  expect(result).not.toContain('false');
});

it('extracts a 140-character preview from an oversized single-paragraph log without stalling', () => {
  const line = '2026-12-18 10:34:08,541 | INFO | func=createPlan | https://example.com/a_b | ok';
  const oversized = Array.from({ length: 6_000 }, (_, index) => `${line}_${index}`).join('\n');
  const expected = `${line}_0 ${line}_1`.slice(0, 140);
  expect(finalizePlainPreview(oversized, 'user')).toBe(expected);
  expect(extractMessagePreview(JSON.stringify({ text: oversized }), 'user')).toBe(expected);
});

it('keeps the readable preview of an oversized rich component answer', () => {
  const code = Array.from({ length: 1_600 }, (_, index) => `const line_${index} = 'value_${index}';`).join('\n');
  const source = '```cindy-ui\n' + JSON.stringify({
    version: 1, seq: 1, op: 'create', id: 'answer', kind: 'code', props: { language: 'ts', text: code },
  }) + '\n```';
  expect(source.length).toBeGreaterThan(32_768);
  const expected = code.replace(/\s+/g, ' ').trim().slice(0, 140);
  expect(finalizePlainPreview(source, 'assistant')).toBe(expected);
  expect(extractMessagePreview(JSON.stringify(source), 'assistant')).toBe(expected);
});
