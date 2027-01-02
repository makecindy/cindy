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
    expect(stripTelegramHtmlTags('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
  });

  it('粗体/斜体/删除线/行内 code', () => {
    const { html } = markdownToTelegramHtml('**bold** *it* ~~gone~~ `x<y`');
    expect(html).toContain('<b>bold</b>');
    expect(html).toContain('<i>it</i>');
    expect(html).toContain('<s>gone</s>');
    expect(html).toContain('<code>x&lt;y</code>');
  });

  it('多反引号代码跨度保留其中的单反引号且不解析 Markdown', () => {
    const { html } = markdownToTelegramHtml('例子：``a ` b **c**``');
    expect(html).toBe('例子：<code>a ` b **c**</code>');
  });

  it('代码跨度只匹配长度相同的最大反引号段，未闭合段保留原文', () => {
    expect(markdownToTelegramHtml('`a``b`').html).toBe('<code>a``b</code>');
    expect(markdownToTelegramHtml('`abc `` def`').html).toBe('<code>abc `` def</code>');
    expect(markdownToTelegramHtml('``').html).toBe('``');
    expect(markdownToTelegramHtml('abc ``x').html).toBe('abc ``x');
    expect(markdownToTelegramHtml('``one`').html).toBe('``one`');
  });

  it('code fence → pre/code, 内部不解析行内标记', () => {
    const { html } = markdownToTelegramHtml('```ts\nconst a = "**not bold**";\n```');
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain('**not bold**');
    expect(html).not.toContain('<b>');
  });

  it('保留转义反引号并独立识别后续代码', () => {
    const slash = '\\';
    const marker = '`';
    const actual = (source: string) => markdownToTelegramHtml(source).html;
    expect(actual(slash + marker + 'example' + slash + marker + ' and `ok`'))
      .toBe(slash + marker + 'example' + slash + marker + ' and <code>ok</code>');
    expect(actual(slash + marker + 'first then `ok`')).toBe(slash + marker + 'first then <code>ok</code>');
    expect(actual(slash.repeat(2) + '`ok`')).toBe(slash.repeat(2) + '<code>ok</code>');
    expect(actual('``a' + slash + '`b``')).toBe('<code>a' + slash + marker + 'b</code>');
  });

  it('同一行三反引号代码保留正文', () => {
    const { html } = markdownToTelegramHtml('```abc```');
    expect(html).toBe('<code>abc</code>');
    expect(stripTelegramHtmlTags(html)).toBe('abc');
  });

  it('同一行三反引号后换行时保留后文和后续围栏', () => {
    expect(markdownToTelegramHtml('```abc```\ntext').html).toBe('<code>abc</code>\ntext');
    expect(markdownToTelegramHtml('```abc```\n```js\nlet a = 2;\n```').html).toBe(
      '<code>abc</code>\n<pre><code class="language-js">let a = 2;</code></pre>',
    );
  });

  it('行内三反引号不吞掉后续普通格式', () => {
    expect(markdownToTelegramHtml('example ```demo``` end\n**later**').html).toBe(
      'example <code>demo</code> end\n<b>later</b>',
    );
  });

  it('未闭合 fence 不炸', () => {
    const { html } = markdownToTelegramHtml('```\nabc');
    expect(html).toContain('<pre><code>abc</code></pre>');
    expect(markdownToTelegramHtml('```python').html).toBe(
      '<pre><code class="language-python"></code></pre>',
    );
  });

  it('http(s) 链接转 <a>, 其它 scheme 保留原文', () => {
    const { html } = markdownToTelegramHtml('[x](https://a.b/c) [y](javascript:alert(1))');
    expect(html).toContain('<a href="https://a.b/c">x</a>');
    expect(html).not.toContain('href="javascript');
  });

  it('keeps balanced parentheses in link destinations and leaves surrounding punctuation outside', () => {
    const url = 'https://en.wikipedia.org/wiki/Python_(programming_language)';
    expect(markdownToTelegramHtml('([Python](' + url + ')).').html).toBe(
      '(<a href="' + url + '">Python</a>).',
    );
  });

  it('does not count backslash-escaped parentheses as delimiters', () => {
    const md = '[x](https://a.b/a\\(b) [y](https://a.b/c\\)d)';
    expect(markdownToTelegramHtml(md).html).toBe(
      '<a href="https://a.b/a(b">x</a> <a href="https://a.b/c)d">y</a>',
    );
  });

  it('keeps nested parentheses and escaped HTML in adjacent web links and images', () => {
    const md = '[a](https://a.b/x(y(z))?a=1&b=2)![b](http://a.b/i(1).png)[c](https://c.d)';
    expect(markdownToTelegramHtml(md).html).toBe(
      '<a href="https://a.b/x(y(z))?a=1&amp;b=2">a</a><a href="http://a.b/i(1).png">b</a><a href="https://c.d">c</a>',
    );
  });

  it('leaves incomplete and oversized destinations as text without losing the next link', () => {
    const invalid = '[x](https://a.b/a(b) [y](https://' + 'a'.repeat(2046) + '(b))';
    expect(markdownToTelegramHtml(invalid + ' [z](https://a.b)').html).toBe(
      invalid + ' <a href="https://a.b">z</a>',
    );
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

  it('does not apply inline emphasis inside link URLs or across rendered anchor tags', () => {
    expect(
      markdownToTelegramHtml('[tests](https://github.com/org/repo/blob/main/src/__tests__/a.ts)').html,
    ).toBe('<a href="https://github.com/org/repo/blob/main/src/__tests__/a.ts">tests</a>');

    expect(
      markdownToTelegramHtml('[a](https://example.com/foo__1) and [b](https://example.com/bar__2)').html,
    ).toBe(
      '<a href="https://example.com/foo__1">a</a> and <a href="https://example.com/bar__2">b</a>',
    );

    expect(markdownToTelegramHtml('![](https://example.com/__tests__/a.png)').html).toBe(
      '<a href="https://example.com/__tests__/a.png">https://example.com/__tests__/a.png</a>',
    );

    expect(markdownToTelegramHtml('[a](https://example.com/**foo**/~~bar~~)').html).toBe(
      '<a href="https://example.com/**foo**/~~bar~~">a</a>',
    );

    expect(
      markdownToTelegramHtml('**see [__tests__](https://example.com/__tests__/a.ts) now**').html,
    ).toBe('<b>see <a href="https://example.com/__tests__/a.ts"><b>tests</b></a> now</b>');
  });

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

  it('long fenced code, tables, and boundary newlines survive synthetic chunk rendering', () => {
    const fenced = `\n\`\`\`ts\n${'const value = `x`;\n'.repeat(240)}\`\`\`\n`;
    const fenceChunks = chunkTelegramSource(fenced);
    expect(fenceChunks.length).toBeGreaterThan(1);
    expect(
      fenceChunks.every((chunk) =>
        markdownToTelegramHtml(chunk).html.includes('<pre><code class="language-ts">'),
      ),
    ).toBe(true);

    const table = '| Name | Value |\n| --- | ---: |\n| alpha | 42 |';
    expect(markdownToTelegramHtml(table).html).toBe(
      '<pre>Name  | Value\n------+------\nalpha |    42</pre>',
    );

    const boundaryText = `\n${'x'.repeat(3200)}\n`;
    expect(chunkTelegramSource(boundaryText).join('')).toBe(boundaryText);
  });
});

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
    const plain = fc.string({ unit: fc.constantFrom('&', '<', '>', '"', 'a', 'b', ' ', '中', ';'), maxLength: 40 }).map((s) => `x${s}`);
    fc.assert(
      fc.property(plain, (text) => {
        expect(stripTelegramHtmlTags(markdownToTelegramHtml(text).html)).toBe(text);
      }),
      { seed: 0x39dc, numRuns: 300 },
    );
  });
});
