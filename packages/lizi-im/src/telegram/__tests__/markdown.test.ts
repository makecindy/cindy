import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { chunkTelegramSource } from '../chunk.js';
import { escapeHtml, markdownToTelegramHtml, stripTelegramHtmlTags } from '../markdown.js';

describe('markdownToTelegramHtml', () => {
  it('HTML 实体转义(防注入)', () => {
    const { html } = markdownToTelegramHtml('a < b & <script>alert(1)</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
  });

  it('400 回退纯文本时解码实体但不误删转义标签', () => {
    const { html } = markdownToTelegramHtml('A & B < C');
    expect(stripTelegramHtmlTags(html)).toBe('A & B < C');
    expect(stripTelegramHtmlTags('&lt;b&gt;')).toBe('<b>');
    // 只解码渲染新增的一层,保留用户原文中的实体拼写。
    expect(stripTelegramHtmlTags('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
  });

  it('粗体/斜体/删除线/行内 code', () => {
    const { html } = markdownToTelegramHtml('**bold** *it* ~~gone~~ `x<y`');
    expect(html).toContain('<b>bold</b>');
    expect(html).toContain('<i>it</i>');
    expect(html).toContain('<s>gone</s>');
    expect(html).toContain('<code>x&lt;y</code>');
  });

  it('code fence → pre/code, 内部不解析行内标记', () => {
    const { html } = markdownToTelegramHtml('```ts\nconst a = "**not bold**";\n```');
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain('**not bold**');
    expect(html).not.toContain('<b>');
  });

  it('未闭合 fence 不炸', () => {
    const { html } = markdownToTelegramHtml('```\nabc');
    expect(html).toContain('<pre><code>abc</code></pre>');
  });

  it('http(s) 链接转 <a>, 其它 scheme 保留原文', () => {
    const { html } = markdownToTelegramHtml('[x](https://a.b/c) [y](javascript:alert(1))');
    expect(html).toContain('<a href="https://a.b/c">x</a>');
    expect(html).not.toContain('href="javascript');
  });

  it('标题渲染为粗体行, 引用渲染 blockquote', () => {
    const { html } = markdownToTelegramHtml('## Title\n> quoted');
    expect(html).toContain('<b>Title</b>');
    expect(html).toContain('<blockquote>quoted</blockquote>');
  });

  it('受管图片行被抽出且整行移除', () => {
    const { html, imageUrls } = markdownToTelegramHtml(
      'before\n![img](cindy-media://blobs/abc.png)\nafter ![i2](xdt-image://s1/f.png) tail',
    );
    expect(imageUrls).toEqual(['cindy-media://blobs/abc.png', 'xdt-image://s1/f.png']);
    expect(html).toContain('before\nafter tail');
    expect(html).not.toContain('cindy-media://');
  });

  it('普通网络图片语法不进受管抽取, 降级为可点链接', () => {
    const { html, imageUrls } = markdownToTelegramHtml('![x](https://a.b/i.png)');
    expect(imageUrls).toEqual([]);
    expect(html).toBe('<a href="https://a.b/i.png">x</a>');
  });

  // 测试价值：cindy-ui 图片节点降级输出 `![alt](<...>)`；既有用例只盖裸 URL，
  // 漏掉尖括号会导致 Telegram 泄露字面 `![alt](&lt;...&gt;)` 且不抽受管图。
  // 最小失败输入：`![img](<cindy-media://blobs/a.png>)` 与 `![x](<https://a.b/i.png?a=1&b=2>)`；tier：unit。
  it('supports CommonMark angle-bracketed destinations for managed images and web links', () => {
    const managed = markdownToTelegramHtml('before\n![img](<cindy-media://blobs/abc(1).png>)\nafter');
    expect(managed.imageUrls).toEqual(['cindy-media://blobs/abc(1).png']);
    expect(managed.html).toBe('before\nafter');

    const web = markdownToTelegramHtml('![chart](<https://a.b/i(1).png?a=1&b=2>) ![](<https://a.b/2.png>) [doc](<https://a.b/d(1)>)');
    expect(web.imageUrls).toEqual([]);
    expect(web.html).toBe(
      '<a href="https://a.b/i(1).png?a=1&amp;b=2">chart</a> <a href="https://a.b/2.png">https://a.b/2.png</a> <a href="https://a.b/d(1)">doc</a>',
    );
  });

  // unit: GFM tables must render as CJK-aligned monospace <pre> blocks in Telegram HTML fallback (and preserve managed images).
  it('renders GFM tables as aligned monospace pre blocks in HTML fallback', () => {
    const md = [
      '| 指标 | 数值 | 状态 |',
      '| :--- | ---: | :---: |',
      '| **DAU** | 1200 | ✅ |',
      '| 留存 | `42%` | [详情](https://example.com) |',
    ].join('\n');
    const { html } = markdownToTelegramHtml(md);
    expect(html).toContain('<pre>');
    expect(html).toContain('</pre>');
    expect(html).toContain('-+-');
    expect(html).toContain('DAU');
    expect(html).toContain('1200');
    expect(html).not.toContain('**DAU**');
    expect(html).not.toContain('`42%`');
  });

  // unit: chunkTelegramSource must keep whole GFM tables together and repeat [header, separator] when splitting oversized tables.
  it('preserves whole GFM tables and repeats headers when splitting oversized tables', () => {
    const intro = `${'a'.repeat(2970)}\n\n`;
    const smallTable = ['| Col A | Col B |', '| --- | --- |', '| r1 | v1 |', '| r2 | v2 |'].join('\n');
    const chunks = chunkTelegramSource(`${intro}${smallTable}`);
    expect(chunks.length).toBe(2);
    expect(chunks[1]).toContain('| Col A | Col B |\n| --- | --- |\n| r1 | v1 |\n| r2 | v2 |');

    const bigRows = Array.from({ length: 120 }, (_, i) => `| Row-${i} | ${'x'.repeat(30)} |`);
    const bigTable = ['| Name | Payload |', '| --- | --- |', ...bigRows].join('\n');
    const split = chunkTelegramSource(bigTable);
    expect(split.length).toBeGreaterThan(1);
    for (const part of split) {
      expect(part.startsWith('| Name | Payload |\n| --- | --- |\n')).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Properties from fix history
//
// 测试价值
// - 生产入口与可观察结果：markdownToTelegramHtml + stripTelegramHtmlTags——Telegram 400 拒收 HTML 时
//   回退成纯文本，用户看到的就是 strip 的结果。
// - Bug／规则依据：39db8554ab7（回退纯文本里露出 &lt; &amp; 等实体）。
// - 现有覆盖缺口：上面只钉了 'A & B < C' 一个样例；这里对任意含 & < > " ; 及实体片段的文本断言
//   「转义后再回退」逐字还原原文（含 &amp;lt; 这类不得二次解码的串）。
// - 最小失败输入：revert 后 fast-check 收缩到 "&"（回退文本显示为 "&amp;"）。
// - tier：unit；纯函数，固定 seed。
// - 实测耗时：整文件定向运行 < 1s。
// ---------------------------------------------------------------------------

describe('properties from fix history (telegram plaintext fallback)', () => {
  it('stripping the HTML of escaped plain text gives the original text back', () => {
    const tricky = fc.string({
      unit: fc.constantFrom('&', '<', '>', '"', ';', 'a', 'b', 'l', 't', 'g', 'q', 'u', 'o', 'm', 'p', ' ', '中'),
      maxLength: 40,
    });
    fc.assert(
      fc.property(tricky, (text) => {
        expect(stripTelegramHtmlTags(escapeHtml(text))).toBe(text);
      }),
      { seed: 0x39db, numRuns: 500 },
    );
    // Through the real renderer for text without Markdown syntax.
    const plain = fc.string({ unit: fc.constantFrom('&', '<', '>', '"', 'a', 'b', ' ', '中', ';'), maxLength: 40 }).map((s) => `x${s}`);
    fc.assert(
      fc.property(plain, (text) => {
        expect(stripTelegramHtmlTags(markdownToTelegramHtml(text).html)).toBe(text);
      }),
      { seed: 0x39dc, numRuns: 300 },
    );
  });
});
