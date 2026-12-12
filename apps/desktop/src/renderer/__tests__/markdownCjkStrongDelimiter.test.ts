import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkMath from 'remark-math';

function renderMarkdown(markdown: string): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, {
      remarkPlugins: [[remarkGfm, { singleTilde: false }], remarkCjkFriendly, remarkMath],
      children: markdown,
    }),
  );
}

describe('CJK 加粗定界(remarkCjkFriendly)', () => {
  it.each([
    ['全角冒号收尾', '这是**重点：**内容', '重点：'],
    ['全角句号收尾', '这是**重点。**内容', '重点。'],
    ['全角括号包裹', '这是**（重点）**内容', '（重点）'],
    ['中文引号包裹', '这是**“重点”**内容', '“重点”'],
    ['全角逗号开头', '这是**，重点**内容', '，重点'],
    ['引号包词嵌句中', '称**“双循环”**为', '“双循环”'],
    ['行首小标题', '**注意：**内容', '注意：'],
    ['混合长句', '先看：**“后续不能再卖”——这就是终点站。**从第一轮', '“后续不能再卖”——这就是终点站。'],
  ])('历史失败样例可解析为 <strong>:%s', (_name, input, strongText) => {
    const html = renderMarkdown(input);
    expect(html).toContain(`<strong>${strongText}</strong>`);
  });

  it.each([
    ['纯中文', '这是**重点**内容'],
    ['英文', 'this is **bold** text'],
    ['英文加粗后跟半角逗号', 'this is **bold**, text'],
    ['全角括号在外侧', '（**重点**）内容'],
  ])('原本可解析的写法不回退:%s', (_name, input) => {
    expect(renderMarkdown(input)).toContain('<strong>');
  });

  it('两侧带空格的星号保持字面量(「2 ** 3 ** 4」不误判)', () => {
    const html = renderMarkdown('计算 2 ** 3 ** 4 的结果');
    expect(html).not.toContain('<strong>');
  });

  it('转义的星号保持字面量', () => {
    const html = renderMarkdown('\\*\\*转义\\*\\*');
    expect(html).not.toContain('<strong>');
  });

  it('行内代码里的星号保持字面量', () => {
    const html = renderMarkdown('`**code**`');
    expect(html).toContain('<code>**code**</code>');
    expect(html).not.toContain('<strong>');
  });

  it('链接地址里的星号不参与加粗判定', () => {
    const html = renderMarkdown('[glob](https://example.test/**index.**html)');
    expect(html).toContain('href="https://example.test/**index.**html"');
    expect(html).not.toContain('<strong>');
  });

  it('`~~` 删除线行为不受影响', () => {
    const html = renderMarkdown('这段 ~~已废弃~~ 的说法');
    expect(html).toContain('<del>已废弃</del>');
  });

  it('公式里的星号不参与加粗判定', () => {
    const html = renderMarkdown('公式 $a**b$ 结束');
    expect(html).not.toContain('<strong>');
  });
});

describe('MarkdownRenderer — remarkCjkFriendly source contract', () => {
  const source = readFileSync(
    resolve(__dirname, '..', 'components', 'chat', 'MarkdownRenderer.tsx'),
    'utf8',
  );

  it('两条 remark 插件链都在 remarkGfm 之后注册 remarkCjkFriendly', () => {
    const pluginArrays = source.match(/const REMARK_PLUGINS\b[^=]*= \[[\s\S]*?\];/)?.[0] ?? '';
    const privilegedArrays = source.match(/const REMARK_PLUGINS_PRIVILEGED\b[^=]*= \[[\s\S]*?\];/)?.[0] ?? '';
    for (const plugins of [pluginArrays, privilegedArrays]) {
      expect(plugins).toContain('remarkCjkFriendly');
      expect(plugins.indexOf('remarkGfm')).toBeLessThan(plugins.indexOf('remarkCjkFriendly'));
    }
  });
});
