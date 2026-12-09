import { micromark } from 'micromark';
import { describe, expect, it } from 'vitest';

import { buildMarkdownCardV2, buildReplyCardV2 } from '../cards.js';

function markdownElements(card: unknown): string[] {
  const { elements } = (card as { body: { elements: { tag: string; content: string }[] } }).body;
  return elements.filter(element => element.tag === 'markdown').map(element => element.content);
}

function progress(source: string): string {
  return markdownElements(buildMarkdownCardV2(source))[0];
}

describe('飞书回复卡片的强调（unit；标准 CommonMark 解析实际发送的正文）', () => {
  it.each([
    ['- **任务名称：**MAIN1206', '- **任务名称：** MAIN1206', '<strong>任务名称：</strong> MAIN1206'],
    ['**执行时间：**北京时间', '**执行时间：** 北京时间', '<strong>执行时间：</strong> 北京时间'],
    ['这是**注意！**这里', '这是**注意！** 这里', '这是<strong>注意！</strong> 这里'],
    ['这是**「重点」**内容', '这是 **「重点」** 内容', '这是 <strong>「重点」</strong> 内容'],
    ['这是*「重点」*内容', '这是 *「重点」* 内容', '这是 <em>「重点」</em> 内容'],
    ['这是***「重点」***内容', '这是 ***「重点」*** 内容', '<em><strong>「重点」</strong></em>'],
    ['**甲：**乙**丙**尾', '**甲：** 乙**丙**尾', '<strong>甲：</strong> 乙<strong>丙</strong>尾'],
  ])('只在需要的位置补一个空格：%s', (source, expected, html) => {
    const body = progress(source);
    expect(micromark(body)).toContain(html);
    expect(body).toBe(expected);
    expect(progress(body)).toBe(body);
  });

  it('终稿和带图正文使用同一规则，保留图片和两侧正文', () => {
    const source = '**任务名称：**MAIN1206';
    const plain = buildReplyCardV2({ text: source, imageMap: null });
    const url = 'xdt-image://sample.png';
    const mixed = buildReplyCardV2({
      text: source + '\n![示例](' + url + ')\n**执行时间：**北京时间',
      imageMap: new Map([[url, 'sample-key']]),
    });
    expect(micromark(markdownElements(plain)[0])).toContain('<strong>任务名称：</strong> MAIN1206');
    expect(markdownElements(mixed).map(text => micromark(text).trim())).toEqual([
      '<p><strong>任务名称：</strong> MAIN1206</p>',
      '<p><strong>执行时间：</strong> 北京时间</p>',
    ]);
    expect(mixed).toMatchObject({ body: { elements: [{ tag: 'markdown' }, { tag: 'img', img_key: 'sample-key' }, { tag: 'markdown' }] } });
  });

  it.each([
    '前缀**_a_**后缀', '[**标签：**值]\n\n[**标签：**值]: https://example.test',
    '[**标签：**值][]\n\n[**标签：**值]: https://example.test',
    '这是**正常**内容', '**已有空格：** 内容', '**行尾：**', '**Name:**value',
    '正常 _重点_ 和 __重点__', 'a_b_c', '__注意！__这里',
    '**未完成：', '这是**「重点」', String.raw`\*\*标签：\*\*值`,
    '[标签](https://example.test/**注意：**x)', '![图](https://example.test/**注意：**x)',
    '<https://example.test/**注意：**x>', 'https://example.test/**注意：**x',
    '~~~md\n**注意：**原样\n~~~', '```md\n**注意：**原样\n```',
  ])('保留原文：%s', source => {
    expect(progress(source)).toBe(source);
  });

  it.each(['\n', '\r\n'])('进度与终稿保留列表续行的原始换行 %#', newline => {
    const source = ['- **字段：**项', '这是**「重点」**内容', '**注意！**这里', '**Name:** value'].join(newline);
    const expected = ['- **字段：** 项', '这是 **「重点」** 内容', '**注意！** 这里', '**Name:** value'].join(newline);
    expect(progress(source)).toBe(expected);
    expect(markdownElements(buildReplyCardV2({ text: source, imageMap: null }))).toEqual([expected]);
  });

  it('行内代码沿用现有去反引号展示，只修复旁边的正文', () => {
    expect(progress('`**代码：**x` 和 **正文：**x')).toBe('**代码：**x 和 **正文：** x');
  });
});
